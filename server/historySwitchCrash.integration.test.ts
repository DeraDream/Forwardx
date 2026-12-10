import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import Database from 'better-sqlite3';

test('hard termination during SQLite transfer preserves source and rolls back target',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fx-switch-crash-'));
 const source=path.join(dir,'source.db'),target=path.join(dir,'target.db'),config=path.join(dir,'database.json'),history=path.join(dir,'history.db');
 fs.writeFileSync(config,JSON.stringify({type:'sqlite',sqlite:{path:source}}));
 const env={...process.env,DATABASE_CONFIG_PATH:config,SQLITE_PATH:source,FORWARDX_HISTORY_DB_PATH:history,FORWARDX_EXPERIMENTAL_HISTORY_SPLIT:'1',TARGET_PATH:target};
 for(const key of ['DATABASE_TYPE','DB_TYPE','MYSQL_URL','MYSQL_HOST','MYSQL_USER','MYSQL_DATABASE','POSTGRES_URL','POSTGRES_HOST','POSTGRES_USER','POSTGRES_DATABASE']) delete (env as Record<string,string|undefined>)[key];
 const script=String.raw`
  const fs=await import('node:fs');const rt=await import('./server/dbRuntime.ts');const schema=await import('./server/dbSchema.ts');const sw=await import('./server/databaseSwitch.ts');const metrics=await import('./server/repositories/metricsRepository.ts');
  await rt.connectDatabase();await schema.ensureDatabaseSchema();
  await rt.withSqliteExclusive(sqlite=>sqlite.transaction(()=>{const insert=sqlite.prepare('INSERT INTO users(id,username,password) VALUES(?,?,?)');for(let id=1;id<=100;id++)insert.run(id,'u'+id,'key');})());
  await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:23,isTimeout:false,probeCount:1,probeSuccesses:1});
  const job=sw.startDatabaseSwitch({type:'sqlite',sqlite:{path:process.env.TARGET_PATH}});
  const now=Date.now;Date.now=()=>{const j=sw.getDatabaseSwitchJob(job.id);if(j?.stage==='transfer'&&Number(j.processedRows)>=10){fs.writeSync(1,'INTERRUPT_TRANSFER\n');process.kill(process.pid,'SIGKILL');}return now();};
  for(let i=0;i<5000;i++){const j=sw.getDatabaseSwitchJob(job.id);if(j.status==='failed')throw Error(JSON.stringify(j));if(j.status==='success')throw Error('switch completed before interruption');await new Promise(r=>setTimeout(r,10));}throw Error('timeout');
 `;
 try {
  const r=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],{cwd:process.cwd(),env,encoding:'utf8',timeout:60000});
  assert.equal(r.signal,'SIGKILL',r.stdout+'\n'+r.stderr);assert.match(r.stdout,/INTERRUPT_TRANSFER/);
  assert.equal(JSON.parse(fs.readFileSync(config,'utf8')).sqlite.path,source);
  const original=new Database(source,{readonly:true});try{assert.equal((original.prepare('SELECT COUNT(*) n FROM users').get() as any).n,100);}finally{original.close();}
  const separate=new Database(history,{readonly:true});try{assert.equal((separate.prepare('SELECT COUNT(*) n FROM tcping_stats').get() as any).n,1);}finally{separate.close();}
  const dest=new Database(target,{readonly:true});try{assert.equal((dest.prepare('SELECT COUNT(*) n FROM users').get() as any).n,0);}finally{dest.close();}
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
