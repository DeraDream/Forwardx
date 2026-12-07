import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Real Panel routes and SQLite, synthetic Agents. This never runs firewall commands.
test("read-only presets keep lightweight snapshots and DNAT checks, and bind streamed standard results to the authorized job", () => {
  const dir = mkdtempSync(join(tmpdir(), "forwardx-read-only-check-"));
  try {
    const script = String.raw`
      import assert from 'node:assert/strict';
      import express from 'express';
      import { EventEmitter } from 'node:events';
      import { createTRPCClient, httpBatchLink } from '@trpc/client';
      import { createExpressMiddleware } from '@trpc/server/adapters/express';
      import superjson from 'superjson';
      const runtime = await import('./server/dbRuntime.ts');
      const { ensureDatabaseSchema } = await import('./server/dbSchema.ts');
      const { registerAgentEventClient } = await import('./server/agentEvents.ts');
      const { agentRouter } = await import('./server/agentRoutes.ts');
      const { router } = await import('./server/_core/trpc.ts');
      const { AGENT_TUNNEL_PATHS } = await import('./server/agentEncryptionMiddleware.ts');
      const { agentExecutionEventsRouter } = await import('./server/routers/agentExecutionEvents.ts');
      const { encryptPayload, decryptPayload } = await import('./server/agentCrypto.ts');
      const { recordConfigAuditEvent } = await import('./server/configAudit.ts');
      const { READ_ONLY_CHECK_AGENT_VERSION } = await import('./shared/agentReadOnlyChecks.ts');
      const { buildAgentReadOnlyCheckRequest, agentReadOnlyCheckStartError } = await import('./client/src/lib/agentReadOnlyCheckRequest.ts');
      await runtime.connectDatabase({type:'sqlite',sqlite:{path:process.env.FORWARDX_TEST_DB}});
      await ensureDatabaseSchema();
      const insert = runtime.insertAndGetId;
      for (const [id,role] of [[1,'admin'],[2,'admin'],[3,'user']]) await insert('users',{id,username:'member-'+id,password:'fixture',role});
      const configHash = 'a'.repeat(64);
      await insert('hosts',{id:11,name:'入口轻量',ip:'192.0.2.11',agentToken:'test-11',userId:1,agentVersion:'2.2.254-iptables-only.1.0.14'});
      await insert('hosts',{id:12,name:'标准落地',ip:'192.0.2.12',agentToken:'test-12',userId:1,agentVersion:READ_ONLY_CHECK_AGENT_VERSION,agentLastReceivedRevision:42,agentLastReceivedHash:configHash,agentLastAppliedRevision:41,isOnline:true,lastHeartbeat:new Date()});
      await insert('hosts',{id:13,name:'另一台标准机',ip:'192.0.2.13',agentToken:'test-13',userId:3,agentVersion:READ_ONLY_CHECK_AGENT_VERSION});
      await insert('forward_groups',{id:20,name:'双节点链',groupMode:'chain',targetIp:'192.0.2.80',userId:1});
      const rule = (id,hostId,overrides={}) => insert('forward_rules',{id,hostId,name:'规则 '+id,userId:1,sourcePort:33000+id,protocol:'udp',targetIp:'192.0.2.80',targetPort:443,...overrides});
      await rule(30,11,{forwardGroupId:20,isForwardGroupTemplate:true});
      await rule(31,11,{forwardGroupId:20,forwardGroupRuleId:30,targetIp:'192.0.2.12',targetPort:33032});
      await rule(32,12,{forwardGroupId:20,forwardGroupRuleId:30});
      await rule(33,13,{userId:3});
      await insert('landing_services',{id:50,name:'HY2',hostId:12,userId:1,protocol:'hy2',port:34450,method:'self-signed',password:'fixture-secret'});
      await recordConfigAuditEvent({resourceType:'runtime',resourceId:12,hostId:12,action:'dispatch',after:{configRevision:42,configHash}});
      const makeCaller = (id,role) => agentExecutionEventsRouter.createCaller({req:{headers:{}},res:{clearCookie(){}},user:{id,role,accountEnabled:true},authSession:null,authFailureReason:null});
      const admin = makeCaller(1,'admin'); const other = makeCaller(2,'admin'); const member = makeCaller(3,'user');
      const chain = {kind:'rule',id:30};
      const chainCard = {...chain,name:'转发链显示标题'};
      const landing = {kind:'landing',id:50};
      const app = express(); app.use(express.json());
      app.use('/api/trpc', createExpressMiddleware({
        router:router({agentExecutionEvents:agentExecutionEventsRouter}),
        createContext:({req,res})=>({req,res,user:{id:1,role:'admin',accountEnabled:true},authSession:null,authFailureReason:null}),
      }));
      app.use(agentRouter);
      const server = await new Promise(resolve => { const s=app.listen(0,'127.0.0.1',()=>resolve(s)); });
      const origin = 'http://127.0.0.1:'+server.address().port;
      const http = createTRPCClient({links:[httpBatchLink({url:origin+'/api/trpc',transformer:superjson})]}).agentExecutionEvents;
      const post = async (hostId, path, data, expected=200) => {
        const token = 'test-'+hostId;
        const res = await fetch(origin+'/api/sync',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(encryptPayload({path,payload:data},token))});
        const body = decryptPayload(await res.json(),token); assert.equal(res.status,expected,JSON.stringify(body)); return body;
      };
      function eventChannel(hostId) {
        const response = new EventEmitter();
        const messages = [];
        response.write = line => { messages.push(decryptPayload(JSON.parse(line.split('data: ')[1].trim()),'test-'+hostId)); return true; };
        response.end = () => response.emit('finish');
        return {messages,stream:registerAgentEventClient(hostId,'test-'+hostId,response)};
      }
      const light = eventChannel(11); const standard = eventChannel(12);
      try {
        const overview = await admin.overview(chain);
        assert.equal(overview.hosts.find(h=>h.hostId===12).phase,'awaiting_apply');
        assert.equal(overview.targets.find(t=>t.hostId===11).light,true);
        assert.deepEqual(overview.targets.find(t=>t.hostId===11).presets.map(p=>p.source),['snapshot','lightweight']);
        assert.deepEqual((await member.overview({kind:'rule',id:33})).targets[0].presets,[]);
        await assert.rejects(()=>member.startCheck({target:{kind:'rule',id:33},sourceId:33,preset:'verify_rule'}),{code:'FORBIDDEN'});
        await assert.rejects(()=>admin.startCheck({target:chain,sourceId:33,preset:'verify_rule'}),{code:'BAD_REQUEST'});
        await assert.rejects(()=>admin.startCheck({target:chain,sourceId:31,preset:'verify_rule',command:'not accepted'}),{code:'BAD_REQUEST'});
        // The UI target carries a display name. Verify the old payload fails at
        // the real strict API, then exercise the frontend's wire builder below.
        await assert.rejects(()=>http.startCheck.mutate({target:chainCard,sourceId:31,preset:'verify_rule'}),error=>error.data.code==='BAD_REQUEST' && /name/.test(error.message));
        assert.match(agentReadOnlyCheckStartError('BAD_REQUEST'),/校验/);
        assert.doesNotMatch(agentReadOnlyCheckStartError('BAD_REQUEST'),/已有检查/);
        assert.doesNotMatch(JSON.stringify(await admin.overview(landing)),/fixture-secret/);
        assert.ok(AGENT_TUNNEL_PATHS.has('/api/agent/read-only-check-report'));

        const reportedRule = {ruleId:31,port:33031,protocol:'udp',forwardType:'iptables',targetIp:'192.0.2.12',targetPort:33032,ready:true};
        const lightHeartbeat = {agentVersion:'2.2.254-iptables-only.1.0.14',agentBootId:'one',busy:true};
        const snapshotPayload = (signature,rule) => ({...lightHeartbeat,localStateSignature:signature,localState:{rules:[rule],services:[],tunnels:[]}});
        await post(11,'/api/agent/heartbeat',snapshotPayload('a11',reportedRule));
        const before = light.messages.length;
        const snapshot = await http.startCheck.mutate(buildAgentReadOnlyCheckRequest(chainCard,31,'verify_rule'));
        assert.equal(snapshot.status,'success'); assert.equal(snapshot.source,'snapshot'); assert.ok(snapshot.observedAt);
        const groupSnapshot = await admin.startCheck(buildAgentReadOnlyCheckRequest({kind:'forward_group',id:20,name:'链路管理标题'},31,'verify_rule'));
        assert.equal(groupSnapshot.status,'success');
        assert.equal(light.messages.length,before,'snapshot reading never dispatches an action');
        const realNow = Date.now;
        try {
          Date.now = () => realNow() + 121000;
          const stale = await admin.startCheck({target:chain,sourceId:31,preset:'verify_rule'});
          assert.equal(stale.status,'warning'); assert.match(stale.lines.at(-1),/快照已超过/);
          assert.equal(stale.observedAt,snapshot.observedAt);
          assert.ok(stale.lines.some(line=>line.includes('33031/udp') && line.includes('33032')));
          assert.equal(light.messages.length,before,'checking an old snapshot does not wake or reconfigure the host');
        } finally { Date.now = realNow; }
        const nextSnapshot = await post(11,'/api/agent/heartbeat',{...lightHeartbeat,localStateSignature:'b11'});
        assert.equal(nextSnapshot.requestLocalState,true);
        const missing = await admin.startCheck({target:chain,sourceId:31,preset:'verify_rule'});
        assert.equal(missing.status,'error','a known new signature cannot use a previous snapshot');
        await post(11,'/api/agent/heartbeat',snapshotPayload('b11',{...reportedRule,ready:undefined}));
        const unconfirmed = await admin.startCheck({target:chain,sourceId:31,preset:'verify_rule'});
        assert.equal(unconfirmed.status,'warning','an omitted readiness flag is not a success');
        assert.match(unconfirmed.lines.at(-1),/未确认/);
        const conflict = await http.startCheck.mutate(buildAgentReadOnlyCheckRequest(chainCard,31,'port_conflict'));
        const legacy = light.messages.at(-1);
        assert.equal(legacy.type,'agent-external-port-check');
        assert.equal(legacy.data.port,33031);
        assert.equal(legacy.data.protocol,'udp');
        await post(11,'/api/agent/external-port-check-result',{requestId:legacy.data.requestId,conflict:'33031/udp port',error:''});
        const finished = await admin.checkResult({taskId:conflict.id});
        assert.equal(finished.source,'lightweight'); assert.equal(finished.status,'warning');
        assert.ok(light.messages.every(m=>m.type!=='agent-read-only-check'));

        const started = await http.startCheck.mutate(buildAgentReadOnlyCheckRequest({...landing,name:'落地服务显示标题'},50,'service_status'));
        assert.equal(started.status,'pending');
        await assert.rejects(()=>admin.startCheck(buildAgentReadOnlyCheckRequest(landing,50,'service_status')),{code:'CONFLICT'});
        assert.match(agentReadOnlyCheckStartError('CONFLICT'),/已有检查/);
        const message = standard.messages.at(-1);
        assert.equal(message.type,'agent-read-only-check');
        assert.deepEqual(message.data.service,{id:50,port:34450,protocol:'hy2',enabled:true});
        assert.equal(message.data.taskId,started.id);
        assert.doesNotMatch(JSON.stringify(message),/fixture-secret|command|interpreter/);
        const report = (hostId, overrides, status=200) => post(hostId,'/api/agent/read-only-check-report',{taskId:started.id,sequence:1,status:'running',lines:[{code:'started'}],...overrides},status);
        await report(13,{},404);
        await report(12,{lines:[{code:'<script>not a code</script>'}]},404);
        assert.equal((await admin.checkResult({taskId:started.id})).status,'pending');
        await report(12,{});
        assert.deepEqual((await admin.checkResult({taskId:started.id})).lines,['Agent 已开始本机只读检查。']);
        await assert.rejects(()=>other.checkResult({taskId:started.id}),{code:'NOT_FOUND'});
        await report(12,{sequence:3,status:'success',lines:[{code:'started'},{code:'service_active'},{code:'service_pid',value:501}]});
        await report(12,{sequence:2,lines:[{code:'reading_service'}]});
        assert.deepEqual((await admin.checkResult({taskId:started.id})).lines,['Agent 已开始本机只读检查。','systemd 回报该服务正在运行。','服务主进程 PID：501']);
        const receipt = (revision,hash,start) => ({agentLastReceivedRevision:revision,agentLastReceivedHash:hash,agentLastAppliedRevision:revision,agentLastAppliedHash:hash,agentProcessStartedAt:start});
        await post(12,'/api/agent/presence',receipt(42,'c'.repeat(64),10000));
        assert.equal((await http.overview.query(chain)).hosts.find(h=>h.hostId===12).phase,'unknown','a revision number alone is not a batch receipt');
        await post(12,'/api/agent/presence',receipt(42,configHash,10000));
        assert.equal((await http.overview.query(chain)).hosts.find(h=>h.hostId===12).phase,'applied','presence receipt is visible before the next full heartbeat');
        assert.equal(Number((await runtime.queryRaw('SELECT agentLastAppliedRevision FROM hosts WHERE id = ?',[12]))[0].agentLastAppliedRevision),41,'presence receipt does not write runtime data to DB');
        await post(12,'/api/agent/presence',receipt(0,'',10001));
        await post(12,'/api/agent/presence',receipt(42,configHash,10000));
        assert.equal((await http.overview.query(chain)).hosts.find(h=>h.hostId===12).phase,'awaiting_receipt','old process receipt cannot override a restart');

        await insert('landing_hosts',{hostId:12,userId:1,isEnabled:false});
        const paused = await admin.startCheck(buildAgentReadOnlyCheckRequest(landing,50,'service_status'));
        assert.equal(standard.messages.at(-1).data.service.enabled,false,'landing-host switch controls expected unit state');
        await report(12,{taskId:paused.id,status:'success',lines:[{code:'service_inactive'}]});
        const pending = await admin.startCheck(buildAgentReadOnlyCheckRequest(chain,32,'verify_rule'));
        try {
          Date.now = () => realNow() + 26000;
          assert.equal((await admin.checkResult({taskId:pending.id})).status,'timeout');
        } finally { Date.now = realNow; }
        standard.stream.close();
        const unavailable=await admin.startCheck({target:chain,sourceId:32,preset:'verify_rule'});
        assert.equal(unavailable.status,'error'); assert.match(unavailable.lines[0],/没有下发/);

        // Changes elsewhere in the Panel can advance the revision without
        // changing this host's action hash. Progress must keep the new dispatch.
        await insert('hosts',{id:14,name:'空闲标准机',ip:'192.0.2.14',agentToken:'test-14',userId:1,agentVersion:READ_ONLY_CHECK_AGENT_VERSION,isOnline:true,lastHeartbeat:new Date()});
        const fullHeartbeat = {agentVersion:READ_ONLY_CHECK_AGENT_VERSION,agentBootId:'idle',forceReconcile:true,localStateSignature:'a14',localState:{rules:[],services:[],tunnels:[]}};
        await recordConfigAuditEvent({resourceType:'host',resourceId:14,hostId:14,action:'create',after:{name:'空闲标准机'}});
        const firstPlan = (await post(14,'/api/agent/heartbeat',fullHeartbeat)).desiredState;
        await recordConfigAuditEvent({resourceType:'host',resourceId:13,hostId:13,action:'update',before:{name:'旧备注'},after:{name:'新备注'}});
        const secondPlan = (await post(14,'/api/agent/heartbeat',fullHeartbeat)).desiredState;
        assert.ok(secondPlan.configRevision>firstPlan.configRevision);
        assert.equal(secondPlan.configHash,firstPlan.configHash);
        const dispatchRows=await runtime.queryRaw('SELECT afterJson FROM config_audit_events WHERE hostId = ? AND action = ? ORDER BY id',[14,'dispatch']);
        assert.deepEqual(dispatchRows.map(row=>JSON.parse(row.afterJson).configRevision),[firstPlan.configRevision,secondPlan.configRevision]);
      } finally { light.stream.close(); standard.stream.close(); await new Promise(resolve=>server.close(resolve)); await runtime.closeDatabase(); }
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: join(dir, "checks.db"), FORWARDX_LOG_DIR: join(dir, "logs") },
      encoding: "utf8", timeout: 35_000,
    });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
