import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const mysqlPort=Number(process.env.FORWARDX_HISTORY_TEST_MYSQL_PORT||0),pgPort=Number(process.env.FORWARDX_HISTORY_TEST_PG_PORT||0);
for(const [source,target] of [['sqlite','mysql'],['sqlite','postgresql'],['mysql','sqlite'],['mysql','postgresql'],['postgresql','sqlite'],['postgresql','mysql']] as const){
 test(`hard termination during ${source} → ${target} transfer preserves original`,{skip:!mysqlPort||!pgPort,timeout:120000},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fx-cross-crash-'));
  const config=path.join(dir,'database.json'),history=path.join(dir,'history.db');
  const src=`cr_${source.slice(0,2)}_${target.slice(0,2)}_src`,dst=`cr_${source.slice(0,2)}_${target.slice(0,2)}_dst`;
  const dbconfig=(kind:string,name:string,file:string)=>kind==='sqlite'?{type:'sqlite',sqlite:{path:file}}:{type:kind,[kind]:{host:'127.0.0.1',port:kind==='mysql'?mysqlPort:pgPort,user:kind==='mysql'?'root':'postgres',password:'fx_history_local_test_417',database:name,ssl:false}};
  const from=dbconfig(source,src,path.join(dir,'source.db')),to=dbconfig(target,dst,path.join(dir,'target.db'));
  const env={...process.env,DATABASE_CONFIG_PATH:config,FORWARDX_HISTORY_DB_PATH:history,FORWARDX_EXPERIMENTAL_HISTORY_SPLIT:'1',MYSQL_TEST_PORT:String(mysqlPort),PG_TEST_PORT:String(pgPort),SOURCE_KIND:source,TARGET_KIND:target,SOURCE_DB:src,TARGET_DB:dst,TARGET_CONFIG:JSON.stringify(to)};
  for(const key of ['DATABASE_TYPE','DB_TYPE','MYSQL_URL','MYSQL_HOST','MYSQL_USER','MYSQL_DATABASE','POSTGRES_URL','POSTGRES_HOST','POSTGRES_USER','POSTGRES_DATABASE']) delete (env as Record<string,string|undefined>)[key];
  const run=(script:string)=>spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],{cwd:process.cwd(),env,encoding:'utf8',timeout:110000});
  const create=String.raw`
   import mysql from 'mysql2/promise';import pg from 'pg';
   const m=await mysql.createConnection({host:'127.0.0.1',port:Number(process.env.MYSQL_TEST_PORT),user:'root',password:'fx_history_local_test_417'});
   const p=new pg.Client({host:'127.0.0.1',port:Number(process.env.PG_TEST_PORT),user:'postgres',password:'fx_history_local_test_417',database:'postgres'});await p.connect();
   for(const [kind,name] of [[process.env.SOURCE_KIND,process.env.SOURCE_DB],[process.env.TARGET_KIND,process.env.TARGET_DB]]){if(kind==='mysql')await m.query('CREATE DATABASE '+name);if(kind==='postgresql')await p.query('CREATE DATABASE '+name);}await m.end();await p.end();
  `;
  const transfer=String.raw`
   import fs from 'node:fs';const rt=await import('./server/dbRuntime.ts');const schema=await import('./server/dbSchema.ts');const sw=await import('./server/databaseSwitch.ts');const metrics=await import('./server/repositories/metricsRepository.ts');const q=rt.quoteDbIdentifier;
   await rt.connectDatabase();await schema.ensureDatabaseSchema();
   for(let id=1;id<=30;id++)await rt.executeRaw('INSERT INTO '+q('users')+' ('+['id','username','password'].map(q).join(',')+') VALUES (?,?,?)',[id,'user-'+id,'key']);
   await rt.executeRaw('INSERT INTO '+q('hosts')+' ('+['id','name','ip','agentToken','userId'].map(q).join(',')+') VALUES (?,?,?,?,?)',[1,'host','127.0.0.1','secret',1]);
   await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:23,isTimeout:false,probeCount:1,probeSuccesses:1});
   const job=sw.startDatabaseSwitch(JSON.parse(process.env.TARGET_CONFIG));const now=Date.now;
   Date.now=()=>{const j=sw.getDatabaseSwitchJob(job.id);if(j?.stage==='transfer'&&Number(j.processedRows)>=10){fs.writeSync(1,'INTERRUPT_TRANSFER\n');process.kill(process.pid,'SIGKILL');}return now();};
   for(let i=0;i<10000;i++){const j=sw.getDatabaseSwitchJob(job.id);if(j.status==='failed')throw Error(JSON.stringify(j));if(j.status==='success')throw Error('completed before interruption');await new Promise(r=>setTimeout(r,10));}throw Error('timeout');
  `;
  const verify=String.raw`
   import assert from 'node:assert/strict';import mysql from 'mysql2/promise';import pg from 'pg';import Database from 'better-sqlite3';
   const rt=await import('./server/dbRuntime.ts');const history=await import('./server/historyRuntime.ts');const q=rt.quoteDbIdentifier;await rt.connectDatabase();
   assert.equal(rt.readDatabaseConfig().type,process.env.SOURCE_KIND);assert.equal(Number((await rt.queryRaw('SELECT COUNT(*) n FROM '+q('users')))[0].n),30);
   assert.equal((await rt.queryRaw('SELECT '+q('agentToken')+' FROM '+q('hosts')+' WHERE '+q('id')+'=?',[1]))[0].agentToken,'secret');
   assert.equal((await history.queryHistoryRaw('SELECT COUNT(*) n FROM tcping_stats'))[0].n,1);
   const target=JSON.parse(process.env.TARGET_CONFIG);
   if(target.type==='sqlite'){const db=new Database(target.sqlite.path,{readonly:true});assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n,0);db.close();}
   else if(target.type==='mysql'){const db=await mysql.createConnection(target.mysql);assert.equal(Number((await db.query('SELECT COUNT(*) n FROM users'))[0][0].n),0);await db.end();}
   else {const db=new pg.Client(target.postgresql);await db.connect();assert.equal(Number((await db.query('SELECT COUNT(*) n FROM users')).rows[0].n),0);await db.end();}
   history.closeHistoryDatabase();await rt.closeDatabase();console.log('VERIFY_OK');
  `;
  try {
   let result=run(create);assert.equal(result.status,0,result.stdout+'\n'+result.stderr);fs.writeFileSync(config,JSON.stringify(from));
   result=run(transfer);assert.equal(result.signal,'SIGKILL',result.stdout+'\n'+result.stderr);assert.match(result.stdout,/INTERRUPT_TRANSFER/);
   assert.equal(JSON.parse(fs.readFileSync(config,'utf8')).type,source);
   result=run(verify);assert.equal(result.status,0,result.stdout+'\n'+result.stderr);assert.match(result.stdout,/VERIFY_OK/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 });
}
