import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("storage routes require admin, reject arbitrary cleanup targets, serialize jobs and persist results", () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "forwardx-storage-router-"),
  );
  const repo = process.cwd();
  const script = String.raw`
  import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {pathToFileURL} from 'node:url';
  const load=file=>import(pathToFileURL(path.join(process.env.REPO,file)).href);
  process.chdir(process.env.PROJECT);process.env.FORWARDX_LOG_DIR=path.join(process.cwd(),'logs');fs.mkdirSync(process.env.FORWARDX_LOG_DIR);
  const runtime=await load('server/dbRuntime.ts');const schema=await load('server/dbSchema.ts');
  await runtime.connectDatabase({type:'sqlite',sqlite:{path:path.join(process.cwd(),'panel.db')}});await schema.ensureDatabaseSchema();
  const {storageRouter}=await load('server/routers/storage.ts');
  const admin=storageRouter.createCaller({req:{headers:{}},res:{},user:{id:1,role:'admin'}}),user=storageRouter.createCaller({req:{headers:{}},res:{},user:{id:2,role:'user'}});
  await assert.rejects(user.scan());await assert.rejects(user.state());await assert.rejects(user.quickStatus());
  const quick=await admin.quickStatus();assert.equal(quick.database.kind,'sqlite');assert.ok(quick.disk.total>0);assert.ok(quick.database.bytes>0);assert.equal((await admin.state()).scan,null);
  await assert.rejects(admin.cleanup({scanId:'12345678-1234-1234-1234-123456789abc',categories:['forward_rules'],confirmed:true}));
  await assert.rejects(admin.cleanup({scanId:'12345678-1234-1234-1234-123456789abc',categories:['logs'],confirmed:true,path:'/etc/passwd'}));
  const log=path.join(process.env.FORWARDX_LOG_DIR,'panel.jsonl');
  fs.writeFileSync(log,JSON.stringify({createdAt:new Date(Date.now()-8*86400000).toISOString(),message:'old'})+'\n'+JSON.stringify({createdAt:new Date(Date.now()-2*86400000).toISOString(),message:'new'})+'\n');
  const scan=await admin.scan();await assert.rejects(admin.scan(),/已有存储操作/);
  const wait=async id=>{for(let i=0;i<300;i++){const j=await admin.job({id});if(j.state!=='running')return j;await new Promise(r=>setTimeout(r,30));}throw Error('job timeout');};
  const scanned=await wait(scan.id);assert.equal(scanned.state,'success',scanned.message);assert.ok(scanned.scan.logs.expired>0);
  const state=await admin.state();assert.equal(state.scanId,scan.id);
  const clock=Date.now;
  try{Date.now=()=>clock()+11*60000;await assert.rejects(admin.cleanup({scanId:scan.id,categories:['logs'],confirmed:true}),/扫描结果已过期/);}finally{Date.now=clock;}
  const cleanup=await admin.cleanup({scanId:scan.id,categories:['logs'],confirmed:true});
  const cleaned=await wait(cleanup.id);assert.equal(cleaned.state,'success',cleaned.message);assert.ok(cleaned.result.logBytesRemoved>0);
  assert.doesNotMatch(fs.readFileSync(log,'utf8'),/old/);assert.match(fs.readFileSync(log,'utf8'),/new/);
  for(let i=0;i<100 && (await admin.state()).active;i++)await new Promise(r=>setTimeout(r,20));
  const final=await admin.state();assert.equal(final.scanId,null);assert.equal(final.history[0].state,'success');assert.ok(final.scan,'last result remains visible but cannot be used for cleanup');
  await assert.rejects(admin.cleanup({scanId:scan.id,categories:['logs'],confirmed:true}),/扫描结果已过期/);
  assert.equal(final.history[0].retentionDays,7);
  await assert.rejects(admin.scan({retentionDays:-1}));
  const all=await admin.scan({retentionDays:0});assert.equal((await wait(all.id)).state,'success');
  const clear=await admin.cleanup({scanId:all.id,categories:['logs'],confirmed:true});
  assert.equal((await wait(clear.id)).state,'success');assert.equal(fs.readFileSync(log,'utf8'),'');
  for(let i=0;i<100 && (await admin.state()).active;i++)await new Promise(r=>setTimeout(r,20));
  assert.deepEqual((await admin.state()).history.slice(0,2).map(j=>j.retentionDays),[0,7]);
  await runtime.closeDatabase();console.log('ok');
 `;
  try {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: repo,
        env: {
          ...process.env,
          DATABASE_TYPE: "sqlite",
          DATABASE_CONFIG_PATH: path.join(root, "database.json"),
          SQLITE_PATH: path.join(root, "panel.db"),
          REPO: repo,
          PROJECT: root,
        },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
