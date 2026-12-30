import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildPublishedSsUri, publicationEntryHost, publicationRuleIdentity } from "./rulePublication";
import { emptyRulePublication, remapRulePublicationSetting, rulePublicationNodeHref, rulePublicationSchema } from "../shared/rulePublication";

test("published SS uses the forwarding entry port, retains UTF-8 credentials and brackets IPv6", () => {
  const service = { method: "aes-256-gcm", password: "中文+password", port: 8388 };
  const link = buildPublishedSsUri(service, "2001:db8::1", 20001, "香港中转 #01");
  const uri = new URL(link);
  assert.equal(uri.hostname, "[2001:db8::1]"); assert.equal(uri.port, "20001");
  assert.equal(Buffer.from(uri.username, "base64url").toString(), "aes-256-gcm:中文+password");
  assert.equal(decodeURIComponent(uri.hash.slice(1)), "香港中转 #01");
  for (const port of [0, 1.5, 65536]) assert.throws(() => buildPublishedSsUri(service, "entry.example.com", port, "test"));
  assert.throws(() => buildPublishedSsUri(service, "entry.example.com/path", 443, "test"));
});

test("entry preference matches the rule UI and source identity is timezone independent", () => {
  assert.equal(publicationEntryHost({ entryIp: "manual.example.com", ddnsEnabled: true, ddnsDomain: "ddns.example.com" }), "manual.example.com");
  assert.equal(publicationEntryHost({ entryIp: "192.0.2.1", ddnsEnabled: true, ddnsDomain: "ddns.example.com" }), "ddns.example.com");
  assert.equal(publicationEntryHost({ ipv4: "192.0.2.2", ipv6: "2001:db8::1" }), "192.0.2.2");
  assert.equal(publicationRuleIdentity(new Date("2026-01-01T00:00:00Z")), publicationRuleIdentity("2026-01-01T08:00:00+08:00"));
  assert.equal(publicationRuleIdentity(1700000000), publicationRuleIdentity(1700000000000));
});

test("publication defaults off; enabled publication requires a typed subscription target", () => {
  assert.deepEqual(rulePublicationSchema.parse(emptyRulePublication()), emptyRulePublication());
  assert.equal(rulePublicationSchema.safeParse({ enabled: true, subscriptionKeys: [] }).success, false);
  assert.equal(rulePublicationSchema.safeParse({ enabled: true, subscriptionKeys: ["client:1", "raw:1"] }).success, true);
  assert.equal(rulePublicationSchema.safeParse({ enabled: true, subscriptionKeys: ["1"] }).success, false);
  assert.equal(rulePublicationNodeHref(9), "/subscription-center?tab=nodes&focusNode=9");
  assert.throws(() => rulePublicationNodeHref(-1));
});

test("migration remaps rule IDs while retaining stable node binding identity", () => {
  const original = { enabled: true, nameOverride: "", subscriptionKeys: ["client:1"], ruleId: 42, bindingId: "12345678-1234-4234-8234-123456789012", ruleCreatedAt: "1700000000000", status: "synced", nodeId: 9 };
  const mapped = remapRulePublicationSetting("rulePublication:v1:42", JSON.stringify(original), id => id === 42 ? 84 : null)!;
  assert.equal(mapped.key, "rulePublication:v1:84");
  const value = JSON.parse(mapped.value); assert.equal(value.ruleId, 84); assert.equal(value.bindingId, original.bindingId); assert.equal(value.nodeId, undefined); assert.equal(value.status, "pending");
  assert.equal(remapRulePublicationSetting("rulePublication:v1:42", JSON.stringify(original), () => null), null);
  assert.equal(remapRulePublicationSetting("rulePublication:v1:99", JSON.stringify(original), () => 84), null);
});

test("durable publication reconciles edits, outages, credentials, disabled sources and deletion without duplicate nodes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "forwardx-publication-"));
  try {
    const script = String.raw`
      import assert from 'node:assert/strict';
      const runtime = await import('./server/dbRuntime.ts');
      const schema = await import('./server/dbSchema.ts');
      await runtime.connectDatabase({type:'sqlite',sqlite:{path:process.env.FORWARDX_TEST_DB}});
      await schema.ensureDatabaseSchema();
      await runtime.executeRaw("INSERT INTO users (id,username,password,role) VALUES (1,'admin','x','admin')");
      await runtime.executeRaw("INSERT INTO hosts (id,name,ip,entryIp,userId,agentToken) VALUES (1,'entry','192.0.2.1','entry.example.com',1,'token')");
      await runtime.executeRaw("INSERT INTO landing_services (id,name,hostId,userId,method,password,port,status) VALUES (1,'SS',1,1,'aes-256-gcm','test-secret',8388,'running')");
      await runtime.executeRaw("INSERT INTO forward_rules (id,hostId,userId,name,sourcePort,targetIp,targetPort,targetLandingServiceId) VALUES (42,1,1,'香港中转',20001,'192.0.2.9',8388,1)");
      const pub = await import('./server/rulePublication.ts');
      const db = await import('./server/db.ts');
      await runtime.executeRaw("INSERT INTO forward_groups (id,name,userId,groupMode,targetIp,entryGroupId) VALUES (10,'港日链',1,'chain','192.0.2.9',20),(20,'入口组',1,'entry','192.0.2.9',NULL)");
      await runtime.executeRaw("UPDATE forward_groups SET domain='chain.example.com' WHERE id=20");
      await runtime.executeRaw("INSERT INTO forward_group_members (id,groupId,memberType,hostId) VALUES (1,20,'host',1)");
      await runtime.executeRaw("INSERT INTO forward_rules (id,hostId,userId,name,sourcePort,targetIp,targetPort,targetLandingServiceId,forwardGroupId,isForwardGroupTemplate) VALUES (43,1,1,'链规则',20111,'192.0.2.9',8388,1,10,1)");
      const material=await pub.resolvePublicationMaterial(await db.getForwardRuleById(43));
      assert.equal(material.ruleKind,'chain');assert.equal(material.entry,'chain.example.com');assert.match(material.link,/@chain.example.com:20111#/);
      await runtime.executeRaw('UPDATE forward_groups SET isEnabled=0 WHERE id=20');
      assert.equal((await pub.resolvePublicationMaterial(await db.getForwardRuleById(43))).disabled,true);
      await runtime.executeRaw('UPDATE forward_groups SET isEnabled=1 WHERE id=20');
      await assert.rejects(()=>pub.resolvePublicationMaterial({...material,hostId:1,targetIp:'192.0.2.9',targetPort:8388,sourcePort:20001,name:'无 SS'}),/最终落地/);
      await runtime.executeRaw("INSERT INTO forward_rules (id,hostId,userId,name,sourcePort,targetIp,targetPort,targetRuleId) VALUES (44,1,1,'引用',20222,'192.0.2.1',20111,43)");
      assert.match((await pub.resolvePublicationMaterial(await db.getForwardRuleById(44))).link,/@entry.example.com:20222#/);
      await runtime.executeRaw('UPDATE forward_rules SET isEnabled=0 WHERE id=43');
      assert.equal((await pub.resolvePublicationMaterial(await db.getForwardRuleById(44))).disabled,true);
      const settings = await import('./server/repositories/settingsRepository.ts');
      const nodes = new Map(); const calls=[]; let down=false; let failNextSync=false; let adoptNextSync=false; let conflictNextSync=false; let nextNodeId=900; let adoptionGate=false;
      const adoptionCandidate={nodeId:777,name:'手动旧节点',groupNames:['旧分组'],subscriptionNames:['旧订阅'],token:'signed-test-confirmation',expiresAt:Math.floor(Date.now()/1000)+600};
      globalThis.fetch=async (url, options={})=>{
        assert.match(String(url),/^http:\/\/127\.0\.0\.1:8000\/api\/v1\/nodes\/publications\//);
        assert.match(options.headers.Authorization,/^Bearer /);
        if(down) return new Response('{}',{status:503});
        let data;
        if(String(url).includes('/options')) data=[{key:'client:1',name:'订阅',kind:'client',nodeCount:0}];
        else if(String(url).includes('/check-adoption')) {const request=JSON.parse(options.body);data={adoption:adoptionGate?adoptionCandidate:null,accepted:adoptionGate&&request.adoptionToken===adoptionCandidate.token};}
        else if(String(url).includes('/state')) data=nodes.get(new URL(url).searchParams.get('bindingId'))||null;
        else {
          const input=JSON.parse(options.body);calls.push(input);
          if(failNextSync){failNextSync=false;return new Response('{}',{status:503});}
          if(conflictNextSync){conflictNextSync=false;return Response.json({code:'SS_NODE_CONFLICT',nodeIds:[777,'888',-1,1.5],bound:true,msg:'ss://do-not-expose-leak-me'},{status:409});}
          if(input.detach) nodes.delete(input.bindingId);
          else if(input.remove) nodes.delete(input.bindingId);
          else if(input.pause){const n=nodes.get(input.bindingId);if(n)n.disabled=true;}
          else {const old=nodes.get(input.bindingId);nodes.set(input.bindingId,{...input,nodeId:old?.nodeId||nextNodeId++,subscriptionKeys:input.updateMemberships||!old?input.subscriptionKeys:old.subscriptionKeys});}
          data={nodeId:nodes.get(input.bindingId)?.nodeId||0};
          if(adoptNextSync&&!input.remove&&!input.pause){adoptNextSync=false;data={...data,adopted:true,name:'历史节点名称',subscriptionKeys:['client:1','raw:2']};}
        }
        return Response.json({code:'00000',data});
      };
      const input={enabled:true,nameOverride:'',subscriptionKeys:['client:1']};
      await pub.validatePublicationInput(input);
      const first=await pub.saveRulePublication(42,input); assert.equal(first.status,'synced');assert.equal(first.nodeId,900);assert.equal(nodes.size,1);
      assert.match(calls.at(-1).link,/@entry.example.com:20001#/);assert.equal(calls.at(-1).updateMemberships,true);
      const saved=await settings.getSetting('rulePublication:v1:42');assert.ok(!saved.includes('test-secret'));assert.ok(!saved.includes('ss://'));
      await pub.saveRulePublication(42,input);assert.equal(nodes.size,1);assert.equal((await pub.getRulePublication(42)).bindingId,first.bindingId);
      await runtime.executeRaw("UPDATE forward_rules SET name='新名称',sourcePort=20002 WHERE id=42");
      await runtime.executeRaw("UPDATE landing_services SET password='new-secret' WHERE id=1");
      await pub.reconcileRulePublications();assert.equal(nodes.size,1);assert.match(calls.at(-1).link,/:20002#/);assert.equal(calls.at(-1).name,'新名称');assert.equal(calls.at(-1).updateMemberships,false);
      assert.equal(Buffer.from(new URL(calls.at(-1).link).username,'base64url').toString(),'aes-256-gcm:new-secret');
      nodes.get(first.bindingId).subscriptionKeys=[];
      down=true;await pub.reconcileRulePublications();assert.equal((await pub.getRulePublication(42)).status,'error');
      down=false;await pub.retryRulePublication(42);assert.equal(nodes.get(first.bindingId).subscriptionKeys.length,0,'retry must preserve direct subscription edits');
      await runtime.executeRaw('UPDATE forward_rules SET isEnabled=0 WHERE id=42');await pub.reconcileRulePublications();assert.equal(calls.at(-1).disabled,true);
      await pub.saveRulePublication(42,{...input,nameOverride:'固定名称'});await runtime.executeRaw("UPDATE forward_rules SET name='再改名' WHERE id=42");await pub.reconcileRulePublications();assert.equal(calls.at(-1).name,'固定名称');
      await runtime.executeRaw('UPDATE forward_rules SET targetLandingServiceId=NULL WHERE id=42');await pub.reconcileRulePublications();assert.equal((await pub.getRulePublication(42)).status,'error');assert.equal(calls.at(-1).pause,true);
      await runtime.executeRaw('UPDATE forward_rules SET targetLandingServiceId=1 WHERE id=42');await pub.reconcileRulePublications();assert.equal((await pub.getRulePublication(42)).status,'synced');
      await runtime.executeRaw('UPDATE forward_rules SET createdAt=createdAt+1 WHERE id=42');await pub.reconcileRulePublications();assert.equal(nodes.size,0,'a reused rule ID must not inherit the old publication');assert.equal((await pub.getRulePublication(42)).enabled,false);
      await pub.saveRulePublication(42,{...input,enabled:false});assert.equal(nodes.size,0);
      adoptNextSync=true;adoptionGate=true;
      const adopted=await pub.saveRulePublication(42,{...input,adoptionToken:adoptionCandidate.token});adoptionGate=false;assert.equal(nodes.size,1);assert.equal(adopted.adopted,true);
      const adoptedRecord=await pub.getRulePublication(42);assert.equal(adoptedRecord.nameOverride,'历史节点名称');assert.deepEqual(adoptedRecord.subscriptionKeys,['client:1','raw:2']);
      assert.equal(JSON.parse(await settings.getSetting('rulePublication:v1:42')).adopted,undefined);
      await pub.saveRulePublication(42,{enabled:true,nameOverride:adoptedRecord.nameOverride,subscriptionKeys:adoptedRecord.subscriptionKeys});assert.equal(calls.at(-1).initialPublish,false,'editing a bound node must not repeat historical adoption');
      const beforeDetach=await pub.getRulePublication(42);
      await assert.rejects(()=>pub.detachRulePublication(42,beforeDetach.nodeId+1),/关联状态已变化/);
      failNextSync=true;await assert.rejects(()=>pub.detachRulePublication(42,beforeDetach.nodeId),/自动重试/);
      assert.equal((await pub.getRulePublication(42)).detachPending,true);
      await pub.reconcileRulePublications();assert.equal((await pub.getRulePublication(42)).enabled,false);assert.equal(calls.at(-1).detach,true);assert.equal(calls.at(-1).nodeId,beforeDetach.nodeId);
      await pub.saveRulePublication(42,input);assert.equal(nodes.size,1);
      await runtime.executeRaw('DELETE FROM forward_rules WHERE id=42');await pub.reconcileRulePublications();assert.equal(nodes.size,0);assert.equal((await pub.getRulePublication(42)).enabled,false);
      await settings.setSetting('rulePublication:v1:999',JSON.stringify(first));
      await settings.setSetting('rulePublication:v1:1000',JSON.stringify({...first,ruleId:1000,bindingId:'invalid'}));
      const beforeMalformed=calls.length;await pub.reconcileRulePublications();assert.equal(calls.length,beforeMalformed);assert.equal(await pub.getRulePublication(999),null);
      const {appRouter}=await import('./server/routers.ts');
      const caller=appRouter.createCaller({user:{id:2,role:'user'},req:{headers:{}},res:{clearCookie(){}}});
      await assert.rejects(()=>caller.rulePublications.options(), error=>error.code==='FORBIDDEN');
      await assert.rejects(()=>caller.rules.create({name:'x',hostId:1,sourcePort:20003,targetIp:'192.0.2.9',targetPort:8388,publication:input}),/管理员/);
      const admin=appRouter.createCaller({user:{id:1,role:'admin'},req:{headers:{}},res:{clearCookie(){}}});
      const created=await admin.rules.create({name:'RPC 创建',hostId:1,sourcePort:20333,targetIp:'192.0.2.9',targetPort:8388,targetLandingServiceId:1,publication:input});
      assert.equal(created.publication.status,'synced');assert.ok(created.id);assert.match(calls.at(-1).link,/:20333#/);
      const updated=await admin.rules.update({id:created.id,name:'RPC 修改',publication:{...input,nameOverride:'自定义'}});
      assert.equal(updated.publication.status,'synced');assert.equal(calls.at(-1).name,'自定义');assert.equal(nodes.size,1);
      const preview=await admin.rulePublications.preview({ruleId:created.id,sourcePort:20333});assert.equal(preview.entry,'entry.example.com');assert.ok(!JSON.stringify(preview).includes('new-secret'));assert.equal(preview.link,undefined);
      await admin.rules.update({id:created.id,publication:{...input,enabled:false}});assert.equal(nodes.size,0);assert.ok(await db.getForwardRuleById(created.id),'stopping publication must preserve source rule');
      failNextSync=true;
      const partial=await admin.rules.create({name:'RPC 部分成功',hostId:1,sourcePort:20334,targetIp:'192.0.2.9',targetPort:8388,targetLandingServiceId:1,publication:input});
      assert.ok(partial.id);assert.equal(partial.publication.status,'error');assert.ok(await db.getForwardRuleById(partial.id));assert.equal((await pub.getRulePublication(partial.id)).status,'error');
      await pub.retryRulePublication(partial.id);assert.equal((await pub.getRulePublication(partial.id)).status,'synced');
      conflictNextSync=true;
      const conflict=await admin.rules.update({id:partial.id,publication:input});assert.equal(conflict.publication.status,'error');assert.match(conflict.publication.error,/#777/);assert.deepEqual(conflict.publication.conflictNodeIds,[777]);assert.ok(!conflict.publication.error.includes('leak-me'));
      await pub.retryRulePublication(partial.id);assert.equal((await pub.getRulePublication(partial.id)).conflictNodeIds,undefined);
      await admin.rules.update({id:partial.id,publication:{...input,enabled:false}});
      adoptionGate=true;
      const beforeBlocked=calls.length;
      const blocked=await pub.saveRulePublication(partial.id,input);
      assert.equal(blocked.awaitingAdoption,true);assert.equal(blocked.adoptionRequired.nodeId,777);assert.equal(blocked.nodeId,undefined);
      assert.equal(calls.length,beforeBlocked,'a read-only adoption check must block before sync/pause');
      await pub.retryRulePublication(partial.id);await pub.reconcileRulePublications();
      assert.equal(calls.length,beforeBlocked,'timer and retry must never approve takeover');
      await assert.rejects(()=>admin.rulePublications.confirmAdoption({ruleId:partial.id,token:'forged'}),/确认/);
      assert.equal(calls.length,beforeBlocked,'forged consent must not reach sync');
      const pending=await admin.rulePublications.pendingAdoption({ruleId:partial.id});assert.equal(pending.adoption.token,adoptionCandidate.token);
      assert.equal((await admin.rulePublications.cancelAdoption({ruleId:partial.id})).cancelled,true);
      assert.equal((await pub.getRulePublication(partial.id)).enabled,false);assert.equal(calls.length,beforeBlocked,'cancelling pending consent must never delete or modify a node');
      await pub.saveRulePublication(partial.id,input);
      const confirmed=await admin.rulePublications.confirmAdoption({ruleId:partial.id,token:adoptionCandidate.token});
      assert.equal(confirmed.status,'synced');assert.equal(calls.at(-1).adoptionToken,adoptionCandidate.token);assert.equal(confirmed.adoptionToken,undefined);assert.equal(confirmed.awaitingAdoption,undefined);
      console.log('publication-flow-ok');process.exit(0);
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(dir, "panel.db") }, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /publication-flow-ok/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
