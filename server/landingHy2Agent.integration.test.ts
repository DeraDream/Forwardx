import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Exercise creation, portable database persistence, Agent dispatch and protocol-scoped ACKs.
test("managed HY2 reserves a checked port, coexists with SS and preserves its pin when stopped", () => {
  const dir = mkdtempSync(join(tmpdir(), "forwardx-hy2-agent-"));
  try {
    const script = String.raw`
      import assert from 'node:assert/strict';
      import { spawnSync } from 'node:child_process';
      import express from 'express';
      const runtime = await import('./server/dbRuntime.ts');
      const { ensureDatabaseSchema } = await import('./server/dbSchema.ts');
      const { landingRouter } = await import('./server/routers/landing.ts');
      const { crudRulesRouter } = await import('./server/routers/rules.crud.ts');
      const { registerAgentHeartbeatRoute } = await import('./server/agentHeartbeatRoute.ts');
      const { registerAgentStatusRoutes } = await import('./server/agentStatusRoutes.ts');
      const { registerAgentReportRoutes } = await import('./server/agentReportRoutes.ts');
      const { requestLandingPortCheck, completeLandingPortCheck } = await import('./server/landingPortChecks.ts');
      const db = await import('./server/db.ts');
      await runtime.connectDatabase({ type:'sqlite', sqlite:{path:process.env.FORWARDX_TEST_DB} });
      await ensureDatabaseSchema();
      await runtime.executeRaw('INSERT INTO users (id,username,password,role) VALUES (1,?,?,?)', ['owner','x','admin']);
      for (const hostId of [11,12]) await runtime.executeRaw('INSERT INTO hosts (id,name,ip,ipv4,hostType,agentToken,userId,agentVersion,isOnline,lastHeartbeat) VALUES (?,?,?,?,?,?,?,?,?,?)', [hostId,'host-'+hostId,'198.51.100.'+hostId,'198.51.100.'+hostId,'slave','token-'+hostId,1,'2.4.190',1,Math.floor(Date.now()/1000)]);
      const ctx = { req:{headers:{}}, res:{clearCookie(){}}, user:{id:1,username:'owner',role:'admin',accountEnabled:true}, authSession:null, authFailureReason:null };
      const caller = landingRouter.createCaller(ctx);
      const rules = crudRulesRouter.createCaller(ctx);
      const check = (port, protocol) => {
        const probe = requestLandingPortCheck(11, port, protocol);
        completeLandingPortCheck(11, probe.id, true);
        return probe.id;
      };
      const app = express(); app.use(express.json()); app.use((req,_res,next) => { req.agentToken = String(req.headers.authorization || '').replace(/^Bearer /,''); next(); });
      registerAgentHeartbeatRoute(app); registerAgentStatusRoutes(app); registerAgentReportRoutes(app);
      const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      const base = 'http://127.0.0.1:' + server.address().port;
      const post = async (path, payload, status = 200) => {
        const res = await fetch(base+path, {method:'POST',headers:{authorization:'Bearer token-11','content-type':'application/json'},body:JSON.stringify(payload)});
        const body = await res.json(); assert.equal(res.status,status,JSON.stringify(body)); return body;
      };
      const pin = 'ab'.repeat(32);
      const report = (action, isRunning, extra = {}, expected = 200) => post('/api/agent/rule-status', {
        landingServiceId:action.landingServiceId, statusType:'runtime', forwardType:action.forwardType,
        sourcePort:action.sourcePort, protocol:action.protocol, issuedAt:action.issuedAt,
        actionOp:action.op, actionSucceeded:true, isRunning, ...extra,
      }, expected);
      let heartbeatCount = 0;
      const getBeat = () => post('/api/agent/heartbeat', {forceReconcile:true, agentVersion:'2.4.190', agentBootId:'test-boot-'+(++heartbeatCount)});
      const getAction = async (type, op) => {
        const beat = await getBeat();
        const actions = beat.desiredState?.actions || beat.actions || [];
        const action = actions.find(item => item.forwardType === type && item.op === op);
        assert.ok(action, JSON.stringify(actions.map(item => [item.forwardType,item.op])));
        return action;
      };
      try {
        const ss = await caller.create({ hostId:11, name:'SS', protocol:'ss', method:'aes-256-gcm', password:'test-password', port:32430, endpoint:'198.51.100.11' });
        const service = { hostId:11,name:'HY2',port:32431,password:'test-password',obfsPassword:'obfs-password' };
        await assert.rejects(() => caller.createHy2({service,portCheckId:check(32431,'both')}), /UDP/);
        await assert.rejects(() => caller.createHy2({service:{...service,port:32430},portCheckId:check(32430,'udp')}), /占用/);
        const { id } = await caller.createHy2({ service,portCheckId:check(32431,'udp') });
        await assert.rejects(() => caller.createHy2({service,portCheckId:check(32431,'udp')}), /占用/);
        assert.equal((await caller.list()).find(item => item.id === id).status,'pending');
        assert.equal((await db.getLandingServiceById(id)).hy2ObfsPassword,undefined);
        const type = 'landing-hy2-service-'+id;
        const apply = await getAction(type,'apply');
        assert.equal(apply.protocol,'udp');
        assert.equal(apply.captureOutput,true);
        assert.match(apply.commands[0], /mangle -I/);
        assert.match(apply.commands[0], /fwx-landing-[0-9]+:\$direction hy2/);
        await assert.rejects(() => caller.startLatencyTest({id}), /未确认运行/);
        assert.equal(spawnSync('sh',['-n'],{input:apply.commands[0]}).status,0);
        await report(apply,true,{forwardType:'landing-ss-service-'+id},404);
        await report(apply,true,{message:'HY2_ACCOUNTING=unavailable | HY2_FINGERPRINT='+pin.toUpperCase()});
        assert.equal((await db.getLandingServiceById(id)).hy2Fingerprint,pin);
        assert.equal((await db.getLandingServiceById(id)).status,'running');
        assert.match((await db.getLandingServiceById(id)).statusMessage,/流量计数不可用/);
        assert.match((await db.getLandingServiceById(id)).statusMessage,/放行 UDP 32431/);
        await report(apply,true,{message:'HY2_ACCOUNTING=ok | HY2_FINGERPRINT='+pin.toUpperCase()});
        assert.doesNotMatch((await db.getLandingServiceById(id)).statusMessage,/流量计数不可用/);
        await report(apply,true,{message:'HY2_ACCOUNTING=ok | HY2_FINGERPRINT='+ 'cd'.repeat(32)});
        assert.equal((await db.getLandingServiceById(id)).hy2Fingerprint,pin);
        assert.equal((await db.getLandingServiceById(id)).status,'error');
        assert.match((await db.getLandingServiceById(id)).statusMessage,/指纹已变化/);
        await report(apply,true,{message:''});
        assert.equal((await db.getLandingServiceById(id)).status,'error');
        await report(apply,true,{message:'HY2_ACCOUNTING=ok | HY2_FINGERPRINT='+pin});
        assert.equal((await db.getLandingServiceById(id)).status,'running');
        await caller.startLatencyTest({id});
        const beat = await getBeat();
        const probe = (beat.desiredState?.hostProbeServices || beat.hostProbeServices || []).find(item => item.landingServiceId === id);
        assert.ok(probe, 'HY2 must schedule the landing host TCP egress probe');
        assert.equal(probe.method, 'tcping');
        const probeResult = {...probe, latencyMs:0, isTimeout:false, probeCount:3, probeSuccesses:3};
        await post('/api/agent/tcping', {services:[{...probeResult,method:'ping'}]});
        assert.equal((await db.getLandingServiceById(id)).latestLatencyAt,null);
        await post('/api/agent/tcping', {services:[probeResult]});
        assert.equal((await db.getLandingServiceById(id)).latestLatencyMs,0);
        assert.equal((await db.getLandingServiceById(id)).latestLatencyIsTimeout,false);
        const traffic = { stats:[], reportId:'test-hy2-traffic', landingStats:[{ landingServiceId:id, bytesIn:100, bytesOut:200, connections:0 }] };
        await post('/api/agent/traffic', traffic);
        assert.equal((await post('/api/agent/traffic', traffic)).duplicate,true);
        const withTraffic = (await caller.list()).find(item => item.id === id);
        assert.equal(withTraffic.hasTrafficSamples,true);
        assert.equal(withTraffic.traffic.bytesOutTotal,200);
        await caller.markHost({hostId:11});
        const forward = { hostId:12, name:'HY2 relay', sourcePort:32432, targetIp:'198.51.100.99', targetPort:32433, targetLandingServiceId:id };
        await assert.rejects(() => rules.create({...forward,protocol:'tcp'}), /要求 UDP/);
        const rule = await rules.create({...forward,protocol:'udp'});
        assert.equal((await db.getForwardRuleById(rule.id)).targetPort,32431);
        const ref = (await caller.references({hostId:11})).portForwards.find(item => item.id === rule.id);
        assert.equal(ref.isRunning,false);
        assert.equal(ref.sourceAgentOnline,true);
        assert.equal('targetServiceStatus' in ref,false);
        await db.updateRuleRunningStatus(rule.id,true);
        assert.equal((await caller.references({hostId:11})).portForwards.find(item => item.id === rule.id).isRunning,true);
        await assert.rejects(() => rules.update({id:rule.id,protocol:'tcp'}), /要求 UDP/);
        const impact = await caller.removeImpact({id});
        assert.ok(impact.rules.some(item => item.id === rule.id), 'deletion preview includes dependent relay');
        await caller.toggle({id,isEnabled:false});
        assert.equal((await db.getLandingServiceById(id)).status,'stopping');
        const stop = await getAction(type,'remove');
        assert.ok(stop.forceRuntimeSync);
        assert.doesNotMatch(stop.commands.join('\n'),/rm -rf/);
        assert.match(stop.commands[0], /mangle -D/);
        assert.match(stop.commands[0], /cannot verify firewall accounting cleanup/);
        await report(stop,false,{actionSucceeded:false,message:'stop failed'});
        assert.equal((await db.getLandingServiceById(id)).status,'error');
        await report(stop,false);
        assert.equal((await db.getLandingServiceById(id)).status,'disabled');
        assert.equal((await db.getLandingServiceById(id)).hy2Fingerprint,pin);
        await caller.remove({id});
        assert.equal((await db.getForwardRuleById(rule.id)).pendingDelete,true,'landing removal schedules dependent relay cleanup');
        const remove = await getAction(type,'remove');
        assert.match(remove.commands.join('\n'),/rm -rf \/etc\/forwardx\/hysteria\//);
        await report(remove,false);
        assert.equal(await db.getLandingServiceById(id),null);
        assert.equal((await db.getLandingServiceById(ss.id)).protocol,'ss');
      } finally { await new Promise(resolve => server.close(resolve)); await runtime.closeDatabase(); }
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: join(dir, "landing.db") }, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
