import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGzip,createGunzip} from 'node:zlib';
import Database from 'better-sqlite3';
import {getHistoryConnection} from './historyRuntime';
import {STORAGE_HISTORY_TABLES} from '../shared/storage';
import {withPanelBackupGuard} from './storageMaintenanceGuard';
import {getDatabaseTableDefs} from './dbSchema';

export type HistoryBackup = {format:'forwardx-history-sqlite-gzip-v1';byteLength:number;sha256:string;data:string};
// The existing encrypted JSON import endpoint accepts 130 MiB. Bound the
// attachment before allocation, rather than generating an unrestorable backup.
const MAX_COMPRESSED=64*1024*1024;
const MAX_DATABASE=8*1024**3;
async function hashFile(file:string) {
 const hash=crypto.createHash('sha256');
 for await(const chunk of fs.createReadStream(file)) hash.update(chunk);
 return hash.digest('hex');
}
function diskSpace(directory:string,bytes:number) {
 const disk=fs.statfsSync(directory);
 if(Number(disk.bavail)*Number(disk.bsize)<bytes+256*1024*1024) throw new Error('临时磁盘空间不足，无法完整备份或恢复历史库');
}
export async function exportHistoryBackup():Promise<HistoryBackup> {
 return withPanelBackupGuard(async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forwardx-history-backup-'));fs.chmodSync(dir,0o700);
  const file=path.join(dir,'history.db'),compressed=path.join(dir,'history.db.gz');
  try {
   const db=getHistoryConnection();
   const estimate=Number(db.pragma('page_count',{simple:true}))*Number(db.pragma('page_size',{simple:true}));
   if(estimate>MAX_DATABASE) throw new Error('历史库超过备份支持的8GiB上限，未省略历史数据，请先清理过期历史');
   diskSpace(dir,estimate);
   await db.backup(file);
   const byteLength=fs.statSync(file).size;
   if(byteLength>MAX_DATABASE) throw new Error('历史库在备份期间增长超过8GiB上限，请清理后重试');
   let bytes=0;
   const limit=new Transform({transform(chunk,_encoding,done){bytes+=chunk.length;done(bytes>MAX_COMPRESSED?new Error('历史库压缩附件超过64MiB，未省略历史数据，请先清理过期历史'):null,chunk);}});
   await pipeline(fs.createReadStream(file),createGzip(),limit,fs.createWriteStream(compressed,{mode:0o600}));
   return {format:'forwardx-history-sqlite-gzip-v1',byteLength,sha256:await hashFile(file),data:fs.readFileSync(compressed).toString('base64')};
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
 });
}
/** Fully validate before importing any business rows. The temporary archive
 * is never attached or copied over the destination history/business database. */
export async function openHistoryBackup(backup:HistoryBackup) {
 if(!backup||backup.format!=='forwardx-history-sqlite-gzip-v1'||!Number.isSafeInteger(backup.byteLength)||backup.byteLength<512||backup.byteLength>MAX_DATABASE||!/^[a-f0-9]{64}$/.test(backup.sha256)||typeof backup.data!=='string'||backup.data.length>Math.ceil(MAX_COMPRESSED/3)*4||!backup.data.length||backup.data.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(backup.data)) throw new Error('历史库备份格式或大小无效');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forwardx-history-restore-'));fs.chmodSync(dir,0o700);
 const file=path.join(dir,'history.db');let db:Database.Database|undefined;
 try {
  diskSpace(dir,backup.byteLength);
  const compressed=path.join(dir,'history.db.gz');const encoded=Buffer.from(backup.data,'base64');
  if(encoded.length>MAX_COMPRESSED) throw new Error('历史库备份压缩附件过大');
  fs.writeFileSync(compressed,encoded,{mode:0o600});
  let size=0;const limit=new Transform({transform(chunk,_encoding,done){size+=chunk.length;done(size>backup.byteLength?new Error('历史库备份解压大小超出声明值'):null,chunk);}});
  await pipeline(fs.createReadStream(compressed),createGunzip(),limit,fs.createWriteStream(file,{mode:0o600}));
  if(size!==backup.byteLength||await hashFile(file)!==backup.sha256) throw new Error('历史库备份校验失败');
  db=new Database(file,{readonly:true,fileMustExist:true,timeout:100});
  db.pragma('trusted_schema=OFF');
  const tables=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name:string;sql:string}[];
  if(tables.length!==STORAGE_HISTORY_TABLES.length||tables.some(row=>!(STORAGE_HISTORY_TABLES as readonly string[]).includes(row.name))) throw new Error('历史库备份包含非历史表或缺少历史表');
  const definitions=new Map(getDatabaseTableDefs().map(table=>[table.name,table]));
  for(const table of tables) {
    if(/CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql)) throw new Error('历史库备份包含虚拟表');
    const actual=(db.prepare('PRAGMA table_info("'+table.name+'")').all() as {name:string}[]).map(column=>column.name).sort();
    const expected=definitions.get(table.name)!.columns.map(column=>column.name).sort();
    if(JSON.stringify(actual)!==JSON.stringify(expected)) throw new Error('历史库备份表结构不兼容：'+table.name);
  }
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view') LIMIT 1").get()) throw new Error('历史库备份包含不受支持的触发器或视图');
  if(JSON.stringify(db.pragma('quick_check'))!==JSON.stringify([{quick_check:'ok'}])) throw new Error('历史库备份数据库检查失败');
  const handle=db;
  return {db:handle,close(){handle.close();fs.rmSync(dir,{recursive:true,force:true});}};
 } catch(error) {db?.close();fs.rmSync(dir,{recursive:true,force:true});throw error;}
}
