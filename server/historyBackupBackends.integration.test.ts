import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';
for(const kind of ['mysql','postgresql'] as const){
 const port=process.env[kind==='mysql'?'FORWARDX_HISTORY_TEST_MYSQL_PORT':'FORWARDX_HISTORY_TEST_PG_PORT'];
 test(`encrypted backup with ${kind} restores independent history with remapped IDs`,{skip:!port,timeout:120000},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fx-history-backup-backend-'));
  const script=String.raw`
   import assert from 'node:assert/strict';import path from 'node:path';import mysql from 'mysql2/promise';import pg from 'pg';
   const kind=process.env.DATABASE_TYPE,port=Number(process.env.TEST_PORT),root=process.env.TEST_ROOT;
   const common={host:'127.0.0.1',port,user:kind==='mysql'?'root':'postgres',password:'fx_history_local_test_417',ssl:false};
   const names=['fx_backup_source','fx_backup_target'];
   if(kind==='mysql'){const admin=await mysql.createConnection(common);for(const name of names)await admin.query('CREATE DATABASE '+name);await admin.end();}
   else {const admin=new pg.Client({...common,database:'postgres'});await admin.connect();for(const name of names)await admin.query('CREATE DATABASE '+name);await admin.end();}
   const rt=await import('./server/dbRuntime.ts'),schema=await import('./server/dbSchema.ts'),migration=await import('./server/migration.ts'),history=await import('./server/historyRuntime.ts'),metrics=await import('./server/repositories/metricsRepository.ts');const q=rt.quoteDbIdentifier;
   const cfg=name=>({type:kind,[kind]:{...common,database:name}});
   rt.writeDatabaseConfig(cfg(names[0]));await rt.connectDatabase();await schema.ensureDatabaseSchema();
   const insert=(table,cols,values)=>rt.executeRaw('INSERT INTO '+q(table)+' ('+cols.map(q).join(',')+') VALUES ('+cols.map(()=>'?').join(',')+')',values);
   await insert('users',['id','username','password'],[1,'source-user','hash']);await insert('hosts',['id','name','ip','agentToken','userId'],[1,'source','192.0.2.1','source-token',1]);await insert('forward_rules',['id','hostId','name','sourcePort','targetIp','targetPort','userId'],[1,1,'source-rule',10001,'example.com',443,1]);
   await metrics.insertTcpingStat({ruleId:1,hostId:1,latencyMs:23,isTimeout:false,probeCount:1,probeSuccesses:1});
   const raw=await migration.exportMigrationSnapshot();assert.ok(raw.historyBackup);assert.equal(raw.tables.tcping_stats,undefined);
   const backup=migration.encryptMigrationSnapshot(migration.pruneMigrationSnapshotForPanelBackup(raw),'backup-password');
   const restored=migration.decryptMigrationSnapshotBackup(JSON.stringify(backup),'backup-password');
   history.closeHistoryDatabase();await rt.closeDatabase();process.env.FORWARDX_HISTORY_DB_PATH=path.join(root,'target-history.db');rt.writeDatabaseConfig(cfg(names[1]));await rt.connectDatabase();await schema.ensureDatabaseSchema();
   await insert('users',['username','password'],['target-user','hash']);await insert('hosts',['name','ip','agentToken','userId'],['target','192.0.2.99','target-token',1]);await insert('forward_rules',['hostId','name','sourcePort','targetIp','targetPort','userId'],[1,'target-rule',10002,'other.example',443,1]);
   const result=await migration.importMigrationSnapshot(restored);assert.ok(!result.warnings.some(w=>w.includes('历史库恢复')),JSON.stringify(result));
   const [host]=await rt.queryRaw('SELECT '+q('id')+' FROM '+q('hosts')+' WHERE '+q('agentToken')+'=?',['source-token']);const [rule]=await rt.queryRaw('SELECT '+q('id')+' FROM '+q('forward_rules')+' WHERE '+q('name')+'=?',['source-rule']);
   assert.notEqual(Number(host.id),1);assert.notEqual(Number(rule.id),1);
   const [row]=await history.queryHistoryRaw('SELECT * FROM tcping_stats');assert.equal(row.hostId,Number(host.id));assert.equal(row.ruleId,Number(rule.id));assert.equal(row.latencyMs,23);
   assert.equal(Number((await rt.queryRaw('SELECT COUNT(*) n FROM '+q('tcping_stats')))[0].n),0);assert.equal(result.inserted.independent_history,1);
   history.closeHistoryDatabase();await rt.closeDatabase();
  `;
  try{const r=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],{cwd:process.cwd(),env:{...process.env,TEST_ROOT:dir,TEST_PORT:port!,DATABASE_TYPE:kind,DATABASE_CONFIG_PATH:path.join(dir,'database.json'),FORWARDX_HISTORY_SPLIT:'1',FORWARDX_HISTORY_DB_PATH:path.join(dir,'source-history.db')},encoding:'utf8',timeout:110000});assert.equal(r.status,0,r.stdout+'\n'+r.stderr);}finally{fs.rmSync(dir,{recursive:true,force:true});}
 });
}
