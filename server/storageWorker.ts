import { Worker } from "node:worker_threads";
import { createRequire as storageCreateRequire } from "node:module";
const sqliteModulePath = storageCreateRequire(import.meta.url).resolve(
  "better-sqlite3",
);
import { STORAGE_HISTORY_TABLES } from "../shared/storage";

// SQLite's synchronous scans/deletes run off the HTTP/event-loop thread.
const source = String.raw`
const {parentPort,workerData:d}=require('node:worker_threads');
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const Database=require(d.sqliteModulePath);
const TABLES=${JSON.stringify(STORAGE_HISTORY_TABLES)};
const q=s=>'"'+s.replaceAll('"','""')+'"';
const size=p=>{try{return fs.statSync(p).size}catch{return 0}};
const disk=(root=d.projectRoot)=>{const s=fs.statfsSync(root);return {total:Number(s.blocks)*Number(s.bsize),available:Number(s.bavail)*Number(s.bsize)}};
let rowsDeleted=0;
const progress=(message,percent,detail='',estimated=true)=>parentPort.postMessage({progress:message,rowsDeleted,percent,detail,estimated});
function footprint(root){let bytes=0,visited=0,incomplete=false;const seen=new Set(),todo=[root];
 while(todo.length){const p=todo.pop();if(++visited>100000){incomplete=true;break;}let s;try{s=fs.lstatSync(p)}catch{incomplete=true;continue;}
 if(s.isSymbolicLink())continue;const id=s.dev+':'+s.ino;if(seen.has(id))continue;seen.add(id);
 if(s.isDirectory()){try{for(const f of fs.readdirSync(p))todo.push(path.join(p,f))}catch{incomplete=true}}
 else if(s.isFile())bytes+=s.blocks*512;
 }return {bytes,incomplete};}
function artifacts(){const result=[];let dirs=[];if(!d.tmpRoot)return result;try{dirs=fs.readdirSync(d.tmpRoot)}catch{return result}
 for(const name of dirs){if(!/^forwardx-panel-upgrade\.[A-Za-z0-9]+$/.test(name))continue;
 const dir=path.join(d.tmpRoot,name);try{
 const stat=fs.lstatSync(dir);if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||(stat.mode&0o077)!==0||stat.mtimeMs>d.now-7*86400000)continue;
 const marker=path.join(dir,'.forwardx-panel-upgrade.json'),ms=fs.lstatSync(marker);if(!ms.isFile()||ms.isSymbolicLink()||ms.size>4096)continue;
 const m=JSON.parse(fs.readFileSync(marker,'utf8'));if(path.resolve(m.appDir)!==d.projectRoot||!Number.isSafeInteger(m.pid)||m.pid<2||!Number.isFinite(m.createdAt)||m.createdAt*1000>d.now-7*86400000)continue;
 try{process.kill(m.pid,0);continue}catch(e){if(e.code!=='ESRCH')continue;}
 const files=fs.readdirSync(dir);if(files.some(f=>!['.forwardx-panel-upgrade.json','panel.tar.gz','panel.tar.gz.part'].includes(f)))continue;
 let bytes=0,valid=true;for(const file of files){const s=fs.lstatSync(path.join(dir,file));if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.mtimeMs>d.now-7*86400000){valid=false;break;}bytes+=s.size;}
 if(valid)result.push({dir,bytes});
 }catch{}}
 return result;}
async function logInfo(){const out={total:0,expired:0,unknown:0};try{
 const s=fs.lstatSync(d.logPath);if(!s.isFile()||s.isSymbolicLink())return out;out.total=s.size;
 const lines=readline.createInterface({input:fs.createReadStream(d.logPath),crlfDelay:Infinity});
 for await(const line of lines){const bytes=Buffer.byteLength(line)+1;try{const value=JSON.parse(line);const t=Date.parse(value.createdAt);if(!Number.isFinite(t))out.unknown+=bytes;else if(t<d.now-86400000)out.expired+=bytes;}catch{out.unknown+=bytes;}}
 }catch(e){if(e.code!=='ENOENT')throw e;}return out;}
async function reclaimHistory(db,budgetMs){
 const fileBytesBefore=size(d.dbPath),journalBytesBefore=size(d.dbPath+'-wal');
 let pagesReclaimed=0,deferredReason=null,checkpointBusy=false;
 const supported=Number(db.pragma('auto_vacuum',{simple:true}))===2;
 if(!supported)deferredReason='此历史库未启用增量回收；不会自动执行整库压缩';
 const deadline=Date.now()+budgetMs;
 const headroom=264*1024*1024,walBudget=32*1024*1024;
 if(disk(path.dirname(d.dbPath)).available<headroom)deferredReason='磁盘可用空间不足，等待后续清理周期';
 if(!deferredReason){
 while(Number(db.pragma('freelist_count',{simple:true}))>0){
 if(Date.now()>=deadline||pagesReclaimed>=32768){deferredReason='达到本轮时间或页数预算，后续周期继续';break;}
 if(disk(path.dirname(d.dbPath)).available<headroom){deferredReason='磁盘可用空间不足，后续周期继续';break;}
 if(size(d.dbPath+'-wal')>journalBytesBefore+walBudget-8*1024*1024){deferredReason='达到数据库预写日志增长预算，后续周期继续';break;}
 const before=Number(db.pragma('page_count',{simple:true}));
 try{db.exec('PRAGMA incremental_vacuum('+Math.min(256,32768-pagesReclaimed)+')');}catch(e){if(e.code==='SQLITE_BUSY'||e.code==='SQLITE_LOCKED'){deferredReason='数据库正忙，后续周期重试';break;}throw e;}
 const after=Number(db.pragma('page_count',{simple:true}));pagesReclaimed+=Math.max(0,before-after);
 if(after>=before){deferredReason='本轮未能继续回收，后续周期重试';break;}
 await new Promise(r=>setTimeout(r,5));
 }}
 // Use SQLite's own checkpoint; never unlink database sidecar files.
 // Avoid journal writes if disk headroom is already insufficient.
 if(disk(path.dirname(d.dbPath)).available>=headroom){try{const row=db.pragma('wal_checkpoint(TRUNCATE)')[0];checkpointBusy=!!row.busy;if(checkpointBusy)deferredReason=deferredReason||'仍有活跃读取，数据库预写日志稍后重试';}catch(e){if(e.code==='SQLITE_BUSY'||e.code==='SQLITE_LOCKED'){checkpointBusy=true;deferredReason=deferredReason||'数据库正忙，稍后重试';}else throw e;}}
 return {supported,pagesReclaimed,fileBytesBefore,fileBytesAfter:size(d.dbPath),journalBytesBefore,journalBytesAfter:size(d.dbPath+'-wal'),remainingFreeBytes:Number(db.pragma('freelist_count',{simple:true}))*Number(db.pragma('page_size',{simple:true})),checkpointBusy,deferredReason};
}
(async()=>{let db;
 try{
 if(d.mode==='scan'){
 progress('正在统计面板目录和日志',1,'目录与日志大小未知，完成后继续',true);const project=footprint(d.projectRoot),logs=await logInfo(),temp=artifacts();
 const out={scannedAt:d.now,cutoff:d.cutoff,projectBytes:project.bytes,footprintIncomplete:project.incomplete,disk:disk(),database:{kind:d.kind,bytes:d.dbPath?size(d.dbPath):0,walBytes:d.dbPath?size(d.dbPath+'-wal'):0,freeBytes:0,tables:[],duplicateBytes:null},logs,temporary:{bytes:temp.reduce((s,f)=>s+f.bytes,0),count:temp.length},geoCache:{rows:0,estimatedBytes:null},warnings:[]};
 if(d.kind==='sqlite'&&d.dbPath){
 db=new Database(d.dbPath,{readonly:true,fileMustExist:true,timeout:1000});db.pragma('query_only=ON');
 out.database.freeBytes=db.pragma('freelist_count',{simple:true})*db.pragma('page_size',{simple:true});
 for(const [index,table] of TABLES.entries()){progress('统计七天前的历史：'+table,10+Math.floor(index*30/TABLES.length),'已完成 '+index+' / '+TABLES.length+' 张表',true);const rows=db.prepare('SELECT COUNT(*) n FROM '+q(table)).get().n;const expiredRows=db.prepare('SELECT COUNT(*) n FROM '+q(table)+' WHERE recordedAt < ?').get(d.cutoff).n;out.database.tables.push({name:table,rows,expiredRows,bytes:null,estimatedBytes:null});}
 if(!d.historyOnly)out.geoCache.rows=db.prepare('SELECT COUNT(*) n FROM ip_geo_cache WHERE expiresAt < ?').get(Math.floor(d.now/1000)).n;
 else out.geoCache.estimatedBytes=0;
 progress('分析数据库表与索引页（大库可能需要数分钟）',40,'按已扫描数据库页估算',true);
 try{
 const sizes=new Map();const pageTotal=db.pragma('page_count',{simple:true});let visited=0;for(const page of db.prepare('SELECT name,pgsize FROM dbstat').iterate()){sizes.set(page.name,(sizes.get(page.name)||0)+page.pgsize);visited++;if(visited%10000===0)progress('分析数据库表与索引页',40+Math.min(54,Math.floor(54*visited/Math.max(1,pageTotal))),'已扫描 '+visited+' / 约 '+pageTotal+' 页',true);}let duplicates=0;
 for(const table of out.database.tables){
  const indices=db.prepare('PRAGMA index_list('+q(table.name)+')').all();let duplicate=0;
  const keys=name=>db.prepare('PRAGMA index_xinfo('+q(name)+')').all().filter(r=>r.key===1).map(r=>[r.cid,r.name,r.desc,r.coll]);
  const auto=indices.filter(i=>i.unique&&i.origin==='u'&&!i.partial).map(i=>keys(i.name));
  for(const idx of indices)if(idx.unique&&!idx.partial&&idx.origin==='c'&&auto.some(k=>idx.name===('uniq_'+table.name+'_'+k.map(c=>c[1]).join('_')).slice(0,60)&&JSON.stringify(k)===JSON.stringify(keys(idx.name))))duplicate+=sizes.get(idx.name)||0;
  duplicates+=duplicate;table.bytes=(sizes.get(table.name)||0)+indices.reduce((s,i)=>s+(sizes.get(i.name)||0),0);
  table.estimatedBytes=table.rows?Math.round((table.bytes-duplicate)*table.expiredRows/table.rows):0;
 }
 out.database.duplicateBytes=duplicates;
 if(!d.historyOnly){const geoTotal=db.prepare('SELECT COUNT(*) n FROM ip_geo_cache').get().n;
 const geoIndices=db.prepare('PRAGMA index_list(ip_geo_cache)').all();
 const geoBytes=(sizes.get('ip_geo_cache')||0)+geoIndices.reduce((n,i)=>n+(sizes.get(i.name)||0),0);
 out.geoCache.estimatedBytes=geoTotal?Math.round(geoBytes*out.geoCache.rows/geoTotal):0;}else out.geoCache.estimatedBytes=0;
 }catch(e){for(const table of out.database.tables){table.bytes=null;table.estimatedBytes=null;}out.database.duplicateBytes=null;out.geoCache.estimatedBytes=null;out.warnings.push('数据库页分析不可用；可清理记录数有效，但空间估算未知：'+e.message)}
 }else out.warnings.push('当前数据库暂不支持本页历史分析和清理；仍可检查本地日志与受管升级残留。');
 progress('扫描完成',99,'正在汇总',true);parentPort.postMessage({result:out});
 }else if(d.mode==='reclaim'){
 if(!d.historyOnly||d.kind!=='sqlite'||!d.dbPath)throw new Error('只允许回收独立历史库');
 if(fs.lstatSync(d.dbPath).isSymbolicLink())throw new Error('历史库路径异常，拒绝回收');
 db=new Database(d.dbPath,{fileMustExist:true,timeout:100});
 const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
 if(names.some(row=>!TABLES.includes(row.name)))throw new Error('包含非历史表，拒绝回收');
 parentPort.postMessage({result:await reclaimHistory(db,3000)});
 }else if(d.mode==='free'){
 db=new Database(d.dbPath,{readonly:true,fileMustExist:true,timeout:1000});db.pragma('query_only=ON');
 parentPort.postMessage({result:db.pragma('freelist_count',{simple:true})*db.pragma('page_size',{simple:true})});
 }else if(d.mode==='temporary'){
 let removed=0;for(const candidate of artifacts()){
  const names=fs.readdirSync(candidate.dir);for(const name of names){const p=path.join(candidate.dir,name),s=fs.lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)throw new Error('临时文件在扫描后变化，已停止');fs.unlinkSync(p);removed+=s.size;}fs.rmdirSync(candidate.dir);
 }parentPort.postMessage({result:{bytesRemoved:removed}});
 }else if(d.mode==='cleanup'){
 if(d.kind!=='sqlite'||!d.dbPath)throw new Error('此数据库类型暂不支持清理历史');
 if(d.historyOnly&&d.categories.includes('geoCache'))throw new Error('独立历史库不清理原业务库中的地理缓存');
 db=new Database(d.dbPath,{fileMustExist:true,timeout:500});
 const before=db.pragma('freelist_count',{simple:true})*db.pragma('page_size',{simple:true}),walStart=size(d.dbPath+'-wal'),started=Date.now();
 let finishedRows=0;const expected=Math.max(0,Number(d.expectedRows)||0);const specs=[];if(d.categories.includes('history'))for(const table of TABLES)specs.push([table,'recordedAt',d.cutoff]);if(d.categories.includes('geoCache'))specs.push(['ip_geo_cache','expiresAt',Math.floor(d.now/1000)]);
 const cleanupBytesPerBatch=8*1024*1024; // leave headroom for one SQLite journal/WAL batch
 const requiredHeadroom=256*1024*1024+cleanupBytesPerBatch;
 parentPort.postMessage({progress:'已锁定待清理白名单与截止时间',rowsDeleted,freeBytesBefore:before});
 for(const [table,column,cutoff] of specs){let attempts=0;
 while(true){
 if(Date.now()-started>20*60000)throw new Error('达到本次清理时间上限，请重新扫描后继续');
 if(disk(path.dirname(d.dbPath)).available<requiredHeadroom)throw new Error('剩余磁盘空间不足256MiB，已安全停止后续批次');
 if(size(d.dbPath+'-wal')>walStart+256*1024*1024-cleanupBytesPerBatch)throw new Error('数据库预写日志增长超过本次256MiB预算，已安全停止；请检查长时间读事务');
 let changed;try{changed=db.prepare('DELETE FROM '+q(table)+' WHERE id IN (SELECT id FROM '+q(table)+' WHERE '+q(column)+' < ? ORDER BY '+q(column)+',id LIMIT 500)').run(cutoff).changes;attempts=0;}catch(e){if(e.code==='SQLITE_BUSY'&&attempts++<5){await new Promise(r=>setTimeout(r,200));continue}throw e;}
 rowsDeleted+=changed;progress('正在分批清理 '+table+'，累计 '+rowsDeleted+' 条',expected?Math.min(94,Math.floor(95*rowsDeleted/expected)):0,'已删除 '+rowsDeleted+' / 扫描预计 '+expected+' 条',true);if(!changed)break;
 await new Promise(r=>setTimeout(r,10));
 }}
 const historyReclaim=d.historyOnly?await reclaimHistory(db,3000):undefined;
 const after=db.pragma('freelist_count',{simple:true})*db.pragma('page_size',{simple:true});parentPort.postMessage({result:{rowsDeleted,freeBytesBefore:before,freeBytesAfter:after,historyReclaim}});
 }else throw new Error('Unknown maintenance operation');
 }catch(e){parentPort.postMessage({error:e.message,rowsDeleted});}finally{if(db)db.close();}
})();`;

export function runStorageWorker<T>(
  data: Record<string, unknown>,
  progress: (
    message: string,
    rows: number,
    freeBytesBefore?: number,
    percent?: number,
    detail?: string,
    estimated?: boolean,
  ) => void,
  timeoutMs: number,
) {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(source, {
      eval: true,
      execArgv: [],
      workerData: { ...data, sqliteModulePath },
    });
    let settled = false;
    let lastRows = 0;
    const finish = (err: Error | null, result?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Keep the caller's maintenance lock until native SQLite work has
      // actually exited; a JS timeout is not proof that its reader is gone.
      void worker.terminate().then(
        () => {
          if (err) reject(err);
          else resolve(result!);
        },
        (terminateError) => reject(err || terminateError),
      );
    };
    const timer = setTimeout(() => {
      progress("达到时间上限，正在等待数据库工作线程安全退出", lastRows);
      finish(new Error("操作超时，后台线程已退出；已完成的清理批次不会回滚"));
    }, timeoutMs);
    worker.on("message", (message) => {
      if (message.progress) {
        lastRows = message.rowsDeleted || 0;
        progress(
          message.progress,
          lastRows,
          message.freeBytesBefore,
          message.percent,
          message.detail,
          message.estimated,
        );
      } else if (message.error) finish(new Error(message.error));
      else if (Object.prototype.hasOwnProperty.call(message, "result"))
        finish(null, message.result);
    });
    worker.on("error", (error) => finish(error));
    worker.on("exit", (code) => {
      if (!settled) finish(new Error("后台任务意外退出：" + code));
    });
  });
}
