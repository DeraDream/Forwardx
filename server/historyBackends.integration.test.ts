import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Opt-in, isolated test databases only. Never read production DB configuration.
for (const kind of ["mysql", "postgresql"] as const) {
  const port =
    process.env[
      kind === "mysql"
        ? "FORWARDX_HISTORY_TEST_MYSQL_PORT"
        : "FORWARDX_HISTORY_TEST_PG_PORT"
    ];
  test(
    `independent history with real ${kind} business database`,
    { skip: !port },
    () => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), `fx-history-${kind}-`),
      );
      const script = String.raw`
   import assert from 'node:assert/strict';
   import path from 'node:path';
   import {pathToFileURL} from 'node:url';
   const load=file=>import(pathToFileURL(path.join(process.env.REPO,file)).href);
   const runtime=await load('server/dbRuntime.ts');
   const kind=process.env.DATABASE_TYPE;
   const config={type:kind,[kind]:{host:'127.0.0.1',port:Number(process.env.TEST_PORT),user:kind==='mysql'?'root':'postgres',password:'fx_history_local_test_417',database:'forwardx_history_test',ssl:false}};
   runtime.writeDatabaseConfig(config);await runtime.connectDatabase(config);
   const schema=await load('server/dbSchema.ts');await schema.ensureDatabaseSchema();
   const metrics=await load('server/repositories/metricsRepository.ts');
   const agent=await load('server/repositories/agentLinkRepository.ts');
   const outcomes=await load('server/repositories/probeOutcomeRepository.ts');
   const probes=await load('server/repositories/hostProbeServiceRepository.ts');
   const landing=await load('server/repositories/landingRepository.ts');
   const history=await load('server/historyRuntime.ts');
   const current=await load('server/tcpingCurrent.ts');
   const q=runtime.quoteDbIdentifier;
   await runtime.executeRaw('INSERT INTO '+q('forward_rules')+'('+['id','hostId','name','sourcePort','targetIp','targetPort','userId'].map(q).join(',')+') VALUES (1,1,?,1,?,2,1)',['legacy','a']);
   await runtime.executeRaw('INSERT INTO '+q('tcping_stats')+'('+['ruleId','hostId','latencyMs','isTimeout','healthPending','recordedAt'].map(q).join(',')+') VALUES (1,1,10,?,?,100),(1,1,20,?,?,200)',[false,false,false,false]);
   assert.equal(await current.backfillCurrentTcping(),1);
   assert.equal(Number((await runtime.queryRaw('SELECT '+q('latencyMs')+' FROM '+q('tcping_latest')+' WHERE '+q('ruleId')+'=1'))[0].latencyMs),20);
   assert.equal(Number((await runtime.queryRaw('SELECT COUNT(*) n FROM tcping_stats'))[0].n),2);
   const sample={edgeKey:'agent-link-v1:1:2:example.com:443:tcp',sourceHostId:1,targetHostId:2,targetAddress:'example.com',targetPort:443,transport:'tcp',probeVersion:1,probeRoundId:'round-1',latencyMs:10,minLatencyMs:10,maxLatencyMs:10,jitterMs:0,isTimeout:false,probeCount:1,probeSuccesses:1,recordedAt:new Date()};
   await agent.recordAgentLinkProbeSample(sample);await agent.recordAgentLinkProbeSample(sample);
   assert.equal((await agent.getAgentLinkHistory(sample.edgeKey)).length,1);
   assert.equal((await agent.getAgentLinkLatest([sample.edgeKey])).length,1);
   await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:23,isTimeout:false,probeCount:1,probeSuccesses:1});
   await metrics.insertHostMetric({hostId:1,cpuUsage:10,memoryUsage:20});
   assert.equal((await metrics.getLatestHostMetricRows([1])).length,1);
   assert.equal((await metrics.getTcpingSeriesByRule(77)).length,1);
   assert.equal((await metrics.getGlobalTcpingSeries())[0].avgLatency,23);
   await metrics.insertTunnelLatencyStat({tunnelId:88,latencyMs:24,isTimeout:false,probeCount:1,probeSuccesses:1},{updateTunnel:false});
   assert.equal((await metrics.getTunnelLatencySeries(88)).length,1);
   assert.equal((await metrics.getLatestTunnelLatencySeries([88])).get(88).length,1);
   await metrics.insertForwardGroupLatencyStat({groupId:99,latencyMs:25,isTimeout:false,probeCount:1,probeSuccesses:1});
   assert.equal((await metrics.getForwardGroupLatencySeries(99)).length,1);
   await outcomes.recordRuleEndpointLatencyStats([{ruleId:1,sourceHostId:1,targetHostId:2,targetAddress:'example.com',targetPort:443,transport:'tcp',probeMethod:'tcp',probeRoundId:'endpoint-round',latencyMs:12,isTimeout:false,probeCount:1,probeSuccesses:1}]);
   assert.equal((await outcomes.getRuleEndpointLatencyHistory(1)).length,1);
   await probes.insertHostProbeServiceStats([{serviceId:1,hostId:1,latencyMs:27,isTimeout:false,probeCount:1,probeSuccesses:1}]);
   assert.equal((await probes.getLatestHostProbeServiceStats([1])).size,1);
   await landing.recordLandingServiceLatency([{serviceId:1,hostId:1,latencyMs:28,isTimeout:false}]);
   assert.equal((await landing.getLandingServiceLatencySeries(1,new Date(Date.now()-86400000))).length,1);
   assert.equal(history.historyHealth().lastError,null);
   for(const table of ['agent_link_latency_stats','rule_endpoint_latency_stats','host_metrics','tcping_stats','tunnel_latency_stats','forward_group_latency_stats']) {
    assert.equal(Number((await runtime.queryRaw('SELECT COUNT(*) AS n FROM '+table))[0].n),table==='tcping_stats'?2:0,table+' must not receive new history in business DB');
   }
   assert.equal(Number((await runtime.queryRaw('SELECT COUNT(*) AS n FROM tcping_latest'))[0].n),2);
   const migration=await load('server/migration.ts');
   const snapshot=await migration.exportMigrationSnapshot(undefined,{omitProbeHistory:true});
   assert.equal(snapshot.tables.tcping_stats,undefined);
   assert.equal(snapshot.tables.tcping_latest.length,2);
   history.closeHistoryDatabase();await runtime.closeDatabase();
  `;
      try {
        const result = spawnSync(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", script],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              REPO: process.cwd(),
              DATABASE_TYPE: kind,
              DATABASE_CONFIG_PATH: path.join(root, "database.json"),
              FORWARDX_EXPERIMENTAL_HISTORY_SPLIT: "1",
              FORWARDX_HISTORY_DB_PATH: path.join(root, "history.db"),
              TEST_PORT: port!,
            },
            encoding: "utf8",
            timeout: 90000,
          },
        );
        assert.equal(result.status, 0, result.stdout + "\n" + result.stderr);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
}
