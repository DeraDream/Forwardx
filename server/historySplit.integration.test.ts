import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

test("staged history routing separates Agent Link and probe outcomes, preserving latest state and old business history", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fx-history-routing-"));
  const repo = process.cwd();
  const script = String.raw`
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  import path from 'node:path';
  import Database from 'better-sqlite3';
  import {pathToFileURL} from 'node:url';
  const load=file=>import(pathToFileURL(path.join(process.env.REPO,file)).href);
  const runtime=await load('server/dbRuntime.ts');
  const schema=await load('server/dbSchema.ts');
  runtime.writeDatabaseConfig({type:'sqlite',sqlite:{path:process.env.SQLITE_PATH}});
  await runtime.connectDatabase({type:'sqlite',sqlite:{path:process.env.SQLITE_PATH}});
  await schema.ensureDatabaseSchema();
  const agent=await load('server/repositories/agentLinkRepository.ts');
  const outcomes=await load('server/repositories/probeOutcomeRepository.ts');
  const metrics=await load('server/repositories/metricsRepository.ts');
  const chains=await load('server/repositories/fullChainRepository.ts');
  const probes=await load('server/repositories/hostProbeServiceRepository.ts');
  const landing=await load('server/repositories/landingRepository.ts');
  const history=await load('server/historyRuntime.ts');
  const retention=await load('server/probeHistoryRetention.ts');
  const sample={edgeKey:'agent-link-v1:1:2:example.com:443:tcp',sourceHostId:1,targetHostId:2,targetAddress:'example.com',targetPort:443,transport:'tcp',probeVersion:1,probeRoundId:'round-1',latencyMs:10,minLatencyMs:10,maxLatencyMs:10,jitterMs:0,isTimeout:false,probeCount:1,probeSuccesses:1,recordedAt:new Date()};
  // Existing business history is deliberately neither migrated nor deleted.
  await runtime.executeRaw('INSERT INTO agent_link_latency_stats(edgeKey,sourceHostId,targetHostId,targetAddress,targetPort,transport,probeRoundId,recordedAt) VALUES(?,?,?,?,?,?,?,?)',['legacy',1,2,'old.example',443,'tcp','legacy-round',1]);
  await agent.recordAgentLinkProbeSample(sample);
  await agent.recordAgentLinkProbeSample(sample);
  assert.equal((await agent.getAgentLinkHistory(sample.edgeKey)).length,1);
  assert.equal((await agent.getAgentLinkHistory('legacy')).length,0);
  assert.equal((await agent.getAgentLinkLatest([sample.edgeKey])).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM agent_link_latency_stats'))[0].n,1);
  await outcomes.recordRuleEndpointLatencyStats([{ruleId:1,sourceHostId:1,targetHostId:2,targetAddress:'example.com',targetPort:443,transport:'tcp',probeMethod:'tcp',probeRoundId:'endpoint-round',latencyMs:12,isTimeout:false,probeCount:1,probeSuccesses:1}]);
  assert.equal((await outcomes.getRuleEndpointLatencyHistory(1)).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM rule_endpoint_latency_stats'))[0].n,0);
  await outcomes.recordServiceHealthStats([{serviceType:'ss',serviceId:1,hostId:1,targetAddress:'example.com',targetPort:443,transport:'tcp',probeMethod:'tcp',probeRoundId:'service-round',status:'healthy',latencyMs:15,probeCount:1,probeSuccesses:1}]);
  assert.equal((await outcomes.getServiceHealthHistory('ss',1)).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM service_health_stats'))[0].n,0);
  await retention.pruneProbeHistory('agent_link_latency_stats',new Date(Date.now()-8*86400000));
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM agent_link_latency_stats'))[0].n,1);
  await metrics.insertHostMetric({hostId:1,cpuUsage:10,memoryUsage:20});
  assert.equal((await metrics.getLatestHostMetrics(1)).length,1);
  assert.equal((await metrics.getLatestHostMetricRows([1])).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM host_metrics'))[0].n,0);
  await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:23,isTimeout:false,probeCount:1,probeSuccesses:1});
  assert.equal((await metrics.getTcpingSeriesByRule(77)).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM tcping_stats'))[0].n,0);
  assert.equal((await metrics.getGlobalTcpingSeries())[0].avgLatency,23);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM tcping_latest'))[0].n,1);
  await metrics.insertTunnelLatencyStat({tunnelId:88,latencyMs:24,isTimeout:false,probeCount:1,probeSuccesses:1},{updateTunnel:false});
  assert.equal((await metrics.getTunnelLatencySeries(88)).length,1);
  assert.equal((await metrics.getLatestTunnelLatencies([88])).get(88).latencyMs,24);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM tunnel_latency_stats'))[0].n,0);
  await metrics.insertForwardGroupLatencyStat({groupId:99,latencyMs:25,isTimeout:false,probeCount:1,probeSuccesses:1});
  assert.equal((await metrics.getForwardGroupLatencySeries(99)).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM forward_group_latency_stats'))[0].n,0);
  await probes.insertHostProbeServiceStats([{serviceId:1,hostId:1,latencyMs:27,isTimeout:false,probeCount:1,probeSuccesses:1}]);
  assert.equal((await probes.getLatestHostProbeServiceStats([1])).size,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM host_probe_service_stats'))[0].n,0);
  await landing.recordLandingServiceLatency([{serviceId:1,hostId:1,latencyMs:28,isTimeout:false}]);
  assert.equal((await landing.getLandingServiceLatencySeries(1,new Date(Date.now()-86400000))).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM landing_service_latency_stats'))[0].n,0);
  await chains.recordFullChainLatency(123,26,{test:true});
  assert.equal((await chains.getFullChainLatencySeries(123,24)).length,1);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM full_chain_latency_stats'))[0].n,0);
  const migration=await load('server/migration.ts');
  const snapshot=await migration.exportMigrationSnapshot(undefined,{omitProbeHistory:true});
  assert.equal(snapshot.tables.agent_link_latency_stats,undefined);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM agent_link_latency_stats'))[0].n,1);
  const storage=await load('server/storageMaintenance.ts');
  const quick=await storage.storageQuickStatus();
  assert.equal(quick.historySplit,true);assert.equal(quick.businessKind,'sqlite');assert.equal(quick.database.kind,'sqlite');
  const {runStorageWorker}=await load('server/storageWorker.ts');
  const originalHistory=history.getHistoryDatabasePath();
  const {HistoryStore}=await load('server/historyStore.ts');
  const store=new HistoryStore(originalHistory);
  store.insert('agent_link_latency_stats',Array.from({length:800},(_,i)=>({...sample,probeRoundId:'expired-'+i,recordedAt:new Date(Date.now()-9*86400000),errorMessage:'x'.repeat(8192)})));
  store.checkpoint();const bytesBeforeCleanup=store.status().bytes;store.close();
  assert.throws(()=>runtime.testSqliteConnection({path:originalHistory}),/业务数据库不能/);
  const scanContext={projectRoot:path.dirname(process.env.SQLITE_PATH),logPath:path.join(path.dirname(process.env.SQLITE_PATH),'missing.jsonl'),tmpRoot:'',now:Date.now(),cutoff:Math.floor((Date.now()-7*86400000)/1000),kind:'sqlite',dbPath:originalHistory,historyOnly:true};
  const scan=await runStorageWorker({...scanContext,mode:'scan'},()=>{},30000);
  assert.equal(scan.database.tables.find(t=>t.name==='agent_link_latency_stats').rows,801);
  assert.equal(scan.geoCache.rows,0);
  const cleanup=await runStorageWorker({...scanContext,mode:'cleanup',categories:['history'],expectedRows:800},()=>{},30000);
  assert.equal(cleanup.rowsDeleted,800);
  assert.ok(fs.statSync(originalHistory).size<bytesBeforeCleanup-4*1024*1024,'cleanup worker actually returns filesystem space');
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM agent_link_latency_stats'))[0].n,1);
  assert.equal((await agent.getAgentLinkHistory(sample.edgeKey)).length,1);
  // Changing business SQLite paths must not switch or overwrite history.
  await runtime.closeDatabase();
  await runtime.connectDatabase({type:'sqlite',sqlite:{path:path.join(path.dirname(process.env.SQLITE_PATH),'business-two.db')}});
  await schema.ensureDatabaseSchema();
  assert.equal(history.getHistoryDatabasePath(),originalHistory);
  assert.equal((await agent.getAgentLinkHistory(sample.edgeKey)).length,1);
  // Simulate an exhausted history database without filling the host disk.
  const full=history.getHistoryConnection();
  full.pragma('max_page_count = '+full.pragma('page_count',{simple:true}));
  await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:29,isTimeout:false,probeCount:1,probeSuccesses:1,recordedAt:new Date(Date.now()+2000)});
  assert.equal((await runtime.queryRaw('SELECT latencyMs FROM tcping_latest WHERE ruleId=77'))[0].latencyMs,29);
  await history.insertHistoryRows('agent_link_latency_stats',[{...sample,probeRoundId:'full',errorMessage:'x'.repeat(16*1024*1024)}]);
  assert.match(history.historyHealth().lastError,/full/i);
  await history.queryHistoryRaw('SELECT COUNT(*) n FROM tcping_stats');
  assert.match(history.historyHealth().lastWriteError,/full/i,'successful reads cannot hide a failed write');
  assert.match((await storage.storageState()).historyStore.lastWriteError,/full/i);
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM agent_link_latency_stats'))[0].n,0);
  // A broken history store must never cause fallback writes to business DB,
  // or prevent the durable latest-state update.
  history.closeHistoryDatabase();
  const blocked=path.join(path.dirname(process.env.SQLITE_PATH),'blocked.db');
  const bad=new Database(blocked);bad.exec('CREATE TABLE hosts(id INTEGER)');bad.close();
  const before=fs.readFileSync(blocked);
  process.env.FORWARDX_HISTORY_DB_PATH=blocked;
  await agent.recordAgentLinkProbeSample({...sample,probeRoundId:'history-failure',recordedAt:new Date(Date.now()+1000)});
  assert.equal((await agent.getAgentLinkLatest([sample.edgeKey]))[0].probeRoundId,'history-failure');
  assert.equal((await runtime.queryRaw('SELECT COUNT(*) n FROM agent_link_latency_stats'))[0].n,0);
  assert.ok(history.historyHealth().lastError);
  await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:31,isTimeout:false,probeCount:1,probeSuccesses:1,recordedAt:new Date(Date.now()+3000)});
  assert.equal((await runtime.queryRaw('SELECT latencyMs FROM tcping_latest WHERE ruleId=77'))[0].latencyMs,31);
  await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:99,isTimeout:false,probeCount:1,probeSuccesses:1,recordedAt:new Date(1)});
  assert.equal((await runtime.queryRaw('SELECT latencyMs FROM tcping_latest WHERE ruleId=77'))[0].latencyMs,31);
  assert.deepEqual(fs.readFileSync(blocked),before);
  history.closeHistoryDatabase();await runtime.closeDatabase();
 `;
  try {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: repo,
        env: {
          ...process.env,
          REPO: repo,
          DATABASE_TYPE: "sqlite",
          DATABASE_CONFIG_PATH: path.join(root, "database.json"),
          SQLITE_PATH: path.join(root, "business.db"),
          FORWARDX_EXPERIMENTAL_HISTORY_SPLIT: "1",
          FORWARDX_HISTORY_DB_PATH: path.join(root, "history.db"),
        },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.equal(result.status, 0, result.stdout + "\n" + result.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
