import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('upgrade backfills only existing rules, preserves newer and equal current state, and never mutates legacy history',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fx-current-upgrade-'));
 const script=String.raw`
  import assert from 'node:assert/strict';
  const rt=await import('./server/dbRuntime.ts');
  const schema=await import('./server/dbSchema.ts');
  const current=await import('./server/tcpingCurrent.ts');
  await rt.connectDatabase({type:'sqlite',sqlite:{path:process.env.SQLITE_PATH}});await schema.ensureDatabaseSchema();
  await rt.executeRaw('INSERT INTO forward_rules(id,hostId,name,sourcePort,targetIp,targetPort,userId) VALUES (1,1,?,1,?,2,1),(2,1,?,3,?,4,1)', ['one','a','two','b']);
  await rt.executeRaw('INSERT INTO tcping_stats(ruleId,hostId,latencyMs,isTimeout,healthPending,recordedAt) VALUES (1,1,10,0,0,100),(1,1,20,0,0,200),(2,1,30,0,0,300),(3,1,40,0,0,400)');
  await current.recordCurrentTcping({ruleId:2,hostId:1,latencyMs:99,isTimeout:false,recordedAt:300});
  assert.equal(await current.backfillCurrentTcping(),2);
  const rows=await rt.queryRaw('SELECT ruleId,latencyMs,isTimeout,healthPending,recordedAt FROM tcping_latest ORDER BY ruleId');
  assert.deepEqual(rows.map(r=>[r.ruleId,r.latencyMs,r.recordedAt]),[[1,20,200],[2,99,300]]);
  assert.equal(rows[0].isTimeout,0);assert.equal(rows[0].healthPending,0);
  assert.equal((await rt.queryRaw('SELECT COUNT(*) n FROM tcping_stats'))[0].n,4);
  assert.equal(await current.backfillCurrentTcping(),0);
  await rt.closeDatabase();
 `;
 try {const r=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],{cwd:process.cwd(),env:{...process.env,DATABASE_TYPE:'sqlite',SQLITE_PATH:path.join(dir,'business.db'),DATABASE_CONFIG_PATH:path.join(dir,'database.json')},encoding:'utf8',timeout:60000});assert.equal(r.status,0,r.stdout+'\n'+r.stderr);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
