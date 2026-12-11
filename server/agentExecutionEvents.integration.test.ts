import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Use real Agent status routes and a disposable database. No Agent commands, probes, or production state.
test("Agent execution history records only accepted results and scopes rule, chain and landing views", () => {
  const dir = mkdtempSync(join(tmpdir(), "forwardx-agent-events-"));
  try {
    const script = String.raw`
      import assert from 'node:assert/strict';
      import express from 'express';
      const runtime = await import('./server/dbRuntime.ts');
      const { ensureDatabaseSchema } = await import('./server/dbSchema.ts');
      const { clearLinkAccessScopeCache } = await import('./server/linkAccessView.ts');
      const { agentExecutionEventsRouter } = await import('./server/routers/agentExecutionEvents.ts');
      const { registerAgentStatusRoutes } = await import('./server/agentStatusRoutes.ts');
      const { cleanOldAgentExecutionEvents, recordAgentExecutionEvent, parseAgentExecutionResult } = await import('./server/repositories/agentExecutionEventRepository.ts');
      assert.equal(parseAgentExecutionResult({actionOp:'apply',actionSucceeded:false,message:'shared runtime handoff port still busy; token=private-fixture'}).detail,'监听端口已被占用');
      assert.equal(parseAgentExecutionResult({actionOp:'apply',actionSucceeded:false,message:'shared runtime handoff failed stopping; token=private-fixture'}).detail,'旧服务停止失败，无法切换监听');
      const { AGENT_EXECUTION_EVENT_LIMIT } = await import('./shared/agentExecutionEvents.ts');
      const config = { type:'sqlite', sqlite:{path:process.env.FORWARDX_TEST_DB} };
      await runtime.connectDatabase(config);
      await ensureDatabaseSchema();
      await ensureDatabaseSchema(); // also safe when upgrading an existing schema
      const insert = (table, row) => runtime.insertAndGetId(table, row);
      const now = Date.now() - 2000;
      const caller = (id, role) => agentExecutionEventsRouter.createCaller({ req:{headers:{}}, res:{clearCookie(){}}, user:{id,username:'test-'+id,role,accountEnabled:true},authSession:null,authFailureReason:null });
      const admin = caller(1,'admin'); const owner = caller(2,'user'); const other = caller(3,'user');
      for (let id=1; id<=3; id++) await insert('users',{id,username:'member-'+id,password:'fixture',role:id===1?'admin':'user'});
      for (const [id,name,userId] of [[11,'入口',2],[12,'中转',1],[13,'另一台主机',3]]) await insert('hosts',{id,name,ip:'192.0.2.'+id,agentToken:'fixture-'+id,userId});
      await insert('forward_groups',{id:21,name:'端口资源',groupMode:'port',targetIp:'192.0.2.12',userId:1});
      await insert('forward_groups',{id:22,name:'转发链资源',groupMode:'chain',targetIp:'192.0.2.12',userId:1});
      for (const groupId of [21,22]) await insert('user_forward_group_permissions',{userId:2,forwardGroupId:groupId});
      const rule = (id, overrides={}) => insert('forward_rules', {id,hostId:11,name:'规则 '+id,sourcePort:22000+id,targetPort:443,targetIp:'192.0.2.100',protocol:'udp',userId:2,...overrides});
      await rule(10);
      await rule(30,{forwardGroupId:21,isForwardGroupTemplate:true});
      await rule(31,{forwardGroupId:21,forwardGroupRuleId:30});
      await rule(40,{forwardGroupId:22,isForwardGroupTemplate:true});
      await rule(41,{forwardGroupId:22,forwardGroupRuleId:40});
      await rule(42,{forwardGroupId:22,forwardGroupRuleId:40,hostId:12});
      await rule(50,{forwardGroupId:22,isForwardGroupTemplate:true,userId:3});
      await rule(51,{forwardGroupId:22,forwardGroupRuleId:50,hostId:13,userId:3});
      for (const [id,protocol,hostId] of [[60,'ss',12],[61,'hy2',12],[62,'ss',-2]]) {
        await insert('landing_services',{id,name:protocol,protocol,hostId,userId:2,port:32000+id,password:'fixture-password',method:protocol==='hy2'?'self-signed':'aes-256-gcm'});
      }
      const app = express(); app.use(express.json());
      app.use((req,_res,next) => { req.agentToken = String(req.headers.authorization || '').replace(/^Bearer /,''); next(); });
      registerAgentStatusRoutes(app);
      const server = await new Promise(resolve => { const s = app.listen(0,'127.0.0.1',() => resolve(s)); });
      const post = async (hostId, payload, { batch=false, expected=200 }={}) => {
        const res = await fetch('http://127.0.0.1:'+server.address().port+'/api/agent/rule-status'+(batch?'-batch':''), {
          method:'POST',headers:{authorization:'Bearer fixture-'+hostId,'content-type':'application/json'},body:JSON.stringify(payload),
        });
        const body = await res.json(); assert.equal(res.status,expected,JSON.stringify(body)); return body;
      };
      const ruleResult = (ruleId, overrides={}) => ({ruleId,sourcePort:22000+ruleId,targetPort:443,protocol:'udp',issuedAt:now,actionOp:'apply',actionSucceeded:true,isRunning:true,...overrides});
      const result = (landingServiceId, protocol, overrides={}) => ({landingServiceId,statusType:'runtime',forwardType:'landing-'+protocol+'-service-'+landingServiceId,sourcePort:32000+landingServiceId,issuedAt:now,actionOp:'apply',actionSucceeded:true,isRunning:true,...overrides});
      const byRule = id => owner.list({kind:'rule',id});
      const byLanding = id => owner.list({kind:'landing',id});
      const noAccess = {code:'NOT_FOUND'};
      try {
        await post(11,ruleResult(10,{actionOp:undefined,actionSucceeded:undefined}));
        assert.deepEqual(await byRule(10),[],'a plain runtime report is not an execution event');
        await post(12,ruleResult(10),{expected:403});
        const failure = ruleResult(10,{actionSucceeded:false,isRunning:false,message:'port 22010/udp occupied by external iptables DNAT; token=private-fixture'});
        await post(11,{statuses:[failure,failure]},{batch:true});
        await post(11,ruleResult(10));
        await post(11,ruleResult(10));
        const stale = await post(11,ruleResult(10,{actionOp:'remove',isRunning:false,issuedAt:now-1}));
        assert.equal(stale.stale,true);
        const wrongPort = await post(11,ruleResult(10,{sourcePort:22009}));
        assert.equal(wrongPort.stale,true);
        await post(11,ruleResult(10,{actionOp:'remove',isRunning:false,issuedAt:now+1,message:'stale remove skipped: listener reassigned to a newer rule'}));
        const direct = await byRule(10);
        assert.deepEqual(direct.map(e=>[e.operation,e.outcome,e.detail]),[
          ['apply','failed','监听端口已被占用'],['apply','succeeded',null],['remove','skipped','监听端口已由其他监听或新配置接管，Agent 未执行旧规则清理'],
        ]);
        assert.match(direct[0].recordedAt,/T.*Z$/);
        assert.doesNotMatch(JSON.stringify(direct),/private-fixture/);
        await assert.rejects(() => other.list({kind:'rule',id:10}),noAccess);

        await post(11,ruleResult(31));
        await post(11,ruleResult(40)); // templates are not executable rules
        await post(11,ruleResult(41));
        await post(12,ruleResult(42,{actionSucceeded:false,isRunning:false,message:'内核转发规则执行失败或防火墙状态不一致'}));
        await post(13,ruleResult(51));
        assert.deepEqual((await byRule(30)).map(e=>e.sourceId),[31]);
        assert.deepEqual((await byRule(40)).map(e=>[e.resourceId,e.sourceId,e.hostName,e.outcome]),[[40,41,'入口','succeeded'],[40,42,'中转','failed']]);
        assert.deepEqual((await admin.list({kind:'forward_group',id:22})).map(e=>e.resourceId),[40,40,50]);
        await assert.rejects(() => owner.list({kind:'forward_group',id:22}),noAccess);
        await assert.rejects(() => byRule(42),noAccess);
        await runtime.executeRaw('DELETE FROM forward_rules WHERE id = ?', [42]);
        assert.equal((await byRule(40)).at(-1).sourceId,42,'a removed hop must not erase existing results');
        await runtime.executeRaw('DELETE FROM user_forward_group_permissions WHERE userId = ? AND forwardGroupId = ?', [2,22]);
        clearLinkAccessScopeCache();
        await assert.rejects(() => byRule(40),noAccess);
        assert.equal((await admin.list({kind:'rule',id:40})).length,2);

        await post(11,result(60,'ss'),{expected:404});
        await post(12,result(60,'ss'));
        await post(12,result(61,'hy2',{message:'HY2_FINGERPRINT='+ 'a'.repeat(64)}));
        await runtime.executeRaw('UPDATE landing_services SET isEnabled = 0 WHERE id = ?', [60]);
        const stop = result(60,'ss',{actionOp:'remove',issuedAt:now+2,isRunning:false});
        await post(12,{...stop,actionSucceeded:false,message:'cannot verify firewall cleanup; password=private-fixture'});
        await post(12,stop);
        const ignoredApply = await post(12,result(60,'ss',{issuedAt:now+3}));
        assert.equal(ignoredApply.ignored,true);
        const ss = await byLanding(60);
        assert.deepEqual(ss.map(e=>[e.operation,e.outcome]),[['apply','succeeded'],['remove','failed'],['remove','succeeded']]);
        assert.match(ss[1].detail,/防火墙清理/);
        assert.doesNotMatch(JSON.stringify(ss),/private-fixture/);
        const hy2 = await byLanding(61);
        assert.equal(hy2.length,1);
        assert.equal(hy2[0].detail,null);
        assert.doesNotMatch(JSON.stringify(hy2),/HY2_FINGERPRINT/);
        await assert.rejects(() => byLanding(62),noAccess);
        await assert.rejects(() => other.list({kind:'landing',id:60}),noAccess);

        await post(11,ruleResult(31,{actionOp:undefined,actionSucceeded:undefined,isRunning:false}));
        const removed = ruleResult(31,{actionOp:'remove',issuedAt:now+4,isRunning:false});
        await post(11,removed);
        await post(11,removed);
        const {getPanelLogs} = await import('./server/_core/panelLogger.ts');
        const logEntries = await getPanelLogs();
        const receipts = logEntries.filter(e => e.message.includes('actionOp='));
        assert.equal(receipts.filter(e => e.level==='warn' && e.message.includes('rule=10 ') && e.message.includes('actionOp=apply outcome=failed')).length,1);
        assert.ok(receipts.some(e => e.level==='info' && e.message.includes('rule=10 ') && e.message.includes('actionOp=remove outcome=skipped')));
        assert.ok(receipts.some(e => e.level==='info' && e.message.includes('service=60 ') && e.message.includes('actionOp=remove outcome=succeeded') && e.message.includes('effect=stop')));
        assert.equal(receipts.filter(e => e.level==='info' && e.message.includes('rule=31 ') && e.message.includes('actionOp=remove outcome=succeeded')).length,1);
        assert.doesNotMatch(JSON.stringify(receipts),/private-fixture|HY2_FINGERPRINT/);

        // Rows survive a panel reload and a bounded viewer omits expired history.
        await runtime.closeDatabase();
        await runtime.connectDatabase(config);
        assert.deepEqual(await byLanding(60),ss);
        await recordAgentExecutionEvent({resourceType:'landing',resourceId:60,sourceId:60,userId:2,groupId:0},{id:12,name:'中转'},stop,Date.now()-8*86400000);
        assert.deepEqual(await byLanding(60),ss);
        assert.equal(await cleanOldAgentExecutionEvents(),1);
        assert.deepEqual(await byLanding(60),ss);
        for (let index=0; index<AGENT_EXECUTION_EVENT_LIMIT+2; index++) {
          await recordAgentExecutionEvent({resourceType:'rule',resourceId:10,sourceId:10,userId:2,groupId:0},{id:11,name:'入口'},ruleResult(10,{issuedAt:now+10+index}));
        }
        const tail = await byRule(10);
        assert.equal(tail.length,AGENT_EXECUTION_EVENT_LIMIT);
        assert.ok(tail.every((event,index)=>event.outcome==='succeeded' && (!index || event.id>tail[index-1].id)));

        await runtime.executeRaw('DROP TABLE agent_execution_events');
        await post(11,ruleResult(10,{issuedAt:Date.now()})); // cannot make an accepted Agent ACK fail
        const [stored] = await runtime.queryRaw('SELECT isRunning FROM forward_rules WHERE id = ?', [10]);
        assert.equal(stored.isRunning,1);
      } finally { await new Promise(resolve=>server.close(resolve)); await runtime.closeDatabase(); }
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: join(dir, "events.db"), FORWARDX_LOG_DIR: join(dir, "logs") },
      encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
