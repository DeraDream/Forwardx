import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';import Database from 'better-sqlite3';
for(const phase of ['before-rename','after-rename'] as const){
 test(`SQLite cutover termination ${phase} leaves a complete usable configuration`,()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fx-cutover-crash-'));const source=path.join(dir,'source.db'),target=path.join(dir,'target.db'),config=path.join(dir,'database.json'),history=path.join(dir,'history.db');
  fs.writeFileSync(config,JSON.stringify({type:'sqlite',sqlite:{path:source}}));
  const env={...process.env,DATABASE_CONFIG_PATH:config,SQLITE_PATH:source,FORWARDX_HISTORY_DB_PATH:history,FORWARDX_EXPERIMENTAL_HISTORY_SPLIT:'1',TARGET_PATH:target,CRASH_PHASE:phase};
  for(const key of ['DATABASE_TYPE','DB_TYPE','MYSQL_URL','MYSQL_HOST','MYSQL_USER','MYSQL_DATABASE','POSTGRES_URL','POSTGRES_HOST','POSTGRES_USER','POSTGRES_DATABASE']) delete (env as Record<string,string|undefined>)[key];
  const script=String.raw`
   import fs from 'node:fs';const rt=await import('./server/dbRuntime.ts');const schema=await import('./server/dbSchema.ts');const sw=await import('./server/databaseSwitch.ts');const metrics=await import('./server/repositories/metricsRepository.ts');
   await rt.connectDatabase();await schema.ensureDatabaseSchema();await rt.executeRaw('INSERT INTO users(id,username,password) VALUES(1,?,?)',['user','secret']);await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:23,isTimeout:false,probeCount:1,probeSuccesses:1});
   const rename=fs.renameSync;fs.renameSync=(oldPath,newPath)=>{if(String(newPath)===process.env.DATABASE_CONFIG_PATH&&String(oldPath).includes('.database-config-')){if(process.env.CRASH_PHASE==='before-rename'){fs.writeSync(1,'INTERRUPTED\n');process.kill(process.pid,'SIGKILL');}const result=rename(oldPath,newPath);fs.writeSync(1,'INTERRUPTED\n');process.kill(process.pid,'SIGKILL');return result;}return rename(oldPath,newPath);};
   const job=sw.startDatabaseSwitch({type:'sqlite',sqlite:{path:process.env.TARGET_PATH}});for(let i=0;i<5000;i++){const j=sw.getDatabaseSwitchJob(job.id);if(j.status==='failed')throw Error(JSON.stringify(j));if(j.status==='success')throw Error('not interrupted');await new Promise(r=>setTimeout(r,10));}throw Error('timeout');
  `;
  try {
   const r=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],{cwd:process.cwd(),env,encoding:'utf8',timeout:60000});assert.equal(r.signal,'SIGKILL',r.stdout+'\n'+r.stderr);assert.match(r.stdout,/INTERRUPTED/);
   const selected=JSON.parse(fs.readFileSync(config,'utf8'));assert.equal(selected.sqlite.path,phase==='before-rename'?source:target);
   for(const file of [source,target]){const db=new Database(file,{readonly:true});try{assert.equal((db.prepare('SELECT password FROM users WHERE id=1').get() as any).password,'secret');}finally{db.close();}}
   const separate=new Database(history,{readonly:true});try{assert.equal((separate.prepare('SELECT COUNT(*) n FROM tcping_stats').get() as any).n,1);}finally{separate.close();}
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 });
}
