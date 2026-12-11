import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

test("automatic retention reclaims history space, defers for readers and backup, and never changes business files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-auto-reclaim-"));
  const script = String.raw`
  import assert from 'node:assert/strict';import fs from 'node:fs';import Database from 'better-sqlite3';
  const rt=await import('./server/dbRuntime.ts');const schema=await import('./server/dbSchema.ts');
  await rt.connectDatabase({type:'sqlite',sqlite:{path:process.env.SQLITE_PATH}});await schema.ensureDatabaseSchema();
  await rt.executeRaw('INSERT INTO agent_link_latency_stats(edgeKey,sourceHostId,targetHostId,targetAddress,targetPort,transport,probeRoundId,recordedAt) VALUES(?,?,?,?,?,?,?,?)',['legacy',1,2,'old',443,'tcp','old',1]);
  const {HistoryStore}=await import('./server/historyStore.ts');const store=new HistoryStore(process.env.FORWARDX_HISTORY_DB_PATH);
  const sample={edgeKey:'edge',sourceHostId:1,targetHostId:2,targetAddress:'example.com',targetPort:443,transport:'tcp',probeRoundId:'recent',latencyMs:10,isTimeout:false,recordedAt:new Date()};
  store.insert('agent_link_latency_stats',[sample,...Array.from({length:800},(_,i)=>({...sample,probeRoundId:'old-'+i,recordedAt:new Date(Date.now()-9*86400000),errorMessage:'x'.repeat(8192)}))]);store.checkpoint();
  const sizeBefore=store.status().bytes;
  const original=fs.readFileSync(process.env.SQLITE_PATH),originalJournal=fs.readFileSync(process.env.SQLITE_PATH+'-wal');
  const {pruneProbeHistory}=await import('./server/probeHistoryRetention.ts');
  assert.equal(await pruneProbeHistory('agent_link_latency_stats',new Date(Date.now()-7*86400000)),800);
  const maintenance=await import('./server/storageMaintenance.ts');const guard=await import('./server/storageMaintenanceGuard.ts');
  guard.setStorageMaintenanceActive(true);try{assert.equal(await maintenance.reclaimHistoryInBackground(),null);assert.throws(()=>guard.setStorageMaintenanceActive(true),/已有存储/);}finally{guard.setStorageMaintenanceActive(false);}
  await guard.withPanelBackupGuard(async()=>assert.equal(await maintenance.reclaimHistoryInBackground(),null));
  const result=await maintenance.reclaimHistoryInBackground();assert.equal(result.supported,true);assert.ok(result.pagesReclaimed>100);assert.equal(result.checkpointBusy,false);
  assert.ok(store.status().bytes<sizeBefore-4*1024*1024);assert.equal(store.query('agent_link_latency_stats').length,1);
  assert.equal((await maintenance.storageState()).automaticReclaim.state,'complete');assert.equal(guard.isStorageMaintenanceActive(),false);
  assert.deepEqual(fs.readFileSync(process.env.SQLITE_PATH),original);assert.deepEqual(fs.readFileSync(process.env.SQLITE_PATH+'-wal'),originalJournal);
  const reader=new Database(process.env.FORWARDX_HISTORY_DB_PATH);reader.exec('BEGIN');reader.prepare('SELECT COUNT(*) n FROM agent_link_latency_stats').get();
  store.insert('agent_link_latency_stats',[{...sample,probeRoundId:'after-reader'}]);
  const busy=await maintenance.reclaimHistoryInBackground();assert.equal(busy.checkpointBusy,true);assert.ok(busy.deferredReason);assert.equal((await maintenance.storageState()).automaticReclaim.state,'deferred');
  reader.exec('ROLLBACK');reader.close();
  const retried=await maintenance.reclaimHistoryInBackground();assert.equal(retried.checkpointBusy,false);assert.equal(retried.journalBytesAfter,0);
  assert.equal((await rt.queryRaw('SELECT COUNT(*) n FROM agent_link_latency_stats'))[0].n,1);
  store.close();(await import('./server/historyRuntime.ts')).closeHistoryDatabase();await rt.closeDatabase();
 `;
  try {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DATABASE_TYPE: "sqlite",
          DATABASE_CONFIG_PATH: path.join(dir, "database.json"),
          SQLITE_PATH: path.join(dir, "business.db"),
          FORWARDX_HISTORY_SPLIT: "1",
          FORWARDX_HISTORY_DB_PATH: path.join(dir, "history.db"),
        },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.equal(result.status, 0, result.stdout + "\n" + result.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
