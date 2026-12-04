// Run explicitly: uses the real embedded SublinkX listener on port 8000.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("real panel RPC publishes one SS node to both subscription types and maintains its source relationship", () => {
  const root = mkdtempSync(path.join(tmpdir(), "forwardx-publication-integration-"));
  try {
    const stage = path.join(root, "dist");
    mkdirSync(path.join(stage, "sublinkx"), { recursive: true });
    const binary = path.join(stage, "sublinkx", `sublink-linux-${process.arch === "arm64" ? "arm64" : "amd64"}`);
    execFileSync("go", ["build", "-o", binary, "."], { cwd: path.resolve("services/sublinkx"), timeout: 90_000 });
    const script = String.raw`
      import assert from 'node:assert/strict';
      import Database from 'better-sqlite3';
      import path from 'node:path';
      const runtime=await import('./server/dbRuntime.ts');
      const schema=await import('./server/dbSchema.ts');
      await runtime.connectDatabase({type:'sqlite',sqlite:{path:process.env.FORWARDX_TEST_DB}});await schema.ensureDatabaseSchema();
      await runtime.executeRaw("INSERT INTO users(id,username,password,role) VALUES(1,'admin','hash','admin')");
      await runtime.executeRaw("INSERT INTO hosts(id,name,ip,entryIp,userId,agentToken) VALUES(1,'入口','192.0.2.1','entry.example.com',1,'test-token')");
      await runtime.executeRaw("INSERT INTO landing_services(id,name,hostId,userId,method,password,port,status) VALUES(1,'落地 SS',1,1,'aes-256-gcm','integration-secret',8388,'running')");
      const bridge=await import('./server/sublinkService.ts');
      const pub=await import('./server/rulePublication.ts');
      const {appRouter}=await import('./server/routers.ts');
      bridge.startSublinkService(process.env.FORWARDX_STAGE);
      let subscriptionDB;
      try {
        let ready=false;
        for(let i=0;i<100;i++){try{await bridge.requestSublinkPublication('options');ready=true;break;}catch{await new Promise(r=>setTimeout(r,100));}}
        assert.ok(ready,'SublinkX did not become ready');
        const caller=appRouter.createCaller({user:{id:1,role:'admin'},req:{headers:{}},res:{clearCookie(){}}});
        const client=await caller.rulePublications.createSubscription({name:'客户端订阅',kind:'client'});
        const raw=await caller.rulePublications.createSubscription({name:'原始订阅',kind:'raw'});
        const history=await caller.rulePublications.createSubscription({name:'历史订阅',kind:'client'});
        subscriptionDB=new Database(path.join(process.env.FORWARDX_SUBLINK_DATA_DIR,'db','sublink.db'));
        const legacyLink='ss://'+Buffer.from('aes-256-gcm:integration-secret@ENTRY.EXAMPLE.COM:21001').toString('base64')+'#旧备注';
        const legacyId=Number(subscriptionDB.prepare('INSERT INTO nodes(name,link,disabled,created_at,updated_at) VALUES(?,?,0,?,?)').run('历史香港节点',legacyLink,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z').lastInsertRowid);
        subscriptionDB.prepare('INSERT INTO subcription_nodes(subcription_id,node_id) VALUES(?,?)').run(Number(history.key.split(':')[1]),legacyId);
        subscriptionDB.prepare('UPDATE subcriptions SET node_order=? WHERE id=?').run(String(legacyId),Number(history.key.split(':')[1]));
        const input={enabled:true,nameOverride:'',subscriptionKeys:[client.key,raw.key]};
        const source={hostId:1,name:'香港中转',sourcePort:21001,targetIp:'192.0.2.9',targetPort:8388,targetLandingServiceId:1};
        const before=subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(legacyId);
        const candidate=await caller.rulePublications.checkAdoption({...source,nameOverride:'',subscriptionKeys:input.subscriptionKeys});
        assert.equal(candidate.nodeId,legacyId);assert.equal(candidate.name,'历史香港节点');assert.ok(candidate.subscriptionNames.some(name=>name.includes('历史订阅')));
        assert.deepEqual(subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(legacyId),before,'preview/cancel must not even backfill the old row');
        await assert.rejects(()=>caller.rules.create({...source,publication:input}),/确认/);
        assert.deepEqual(subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(legacyId),before,'missing consent must not modify the old node');
        const created=await caller.rules.create({...source,publication:{...input,adoptionToken:candidate.token}});
        assert.equal(created.publication.status,'synced');assert.equal(created.publication.adopted,true);
        const state=await caller.rulePublications.get({ruleId:created.id});assert.equal(state.nodeId,legacyId);assert.equal(state.nameOverride,'历史香港节点');assert.deepEqual(state.subscriptionKeys.sort(),[...input.subscriptionKeys,history.key].sort());
        let node=subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(state.nodeId);
        assert.equal(node.forward_rule_id,created.id);assert.equal(node.forward_rule_kind,'port');assert.equal(node.name,'历史香港节点');
        assert.equal(new URL(node.link).hostname,'entry.example.com');assert.equal(new URL(node.link).port,'21001');
        assert.equal(Buffer.from(new URL(node.link).username,'base64url').toString(),'aes-256-gcm:integration-secret');
        const clientToken=subscriptionDB.prepare('SELECT token FROM subcriptions WHERE id=?').get(Number(client.key.split(':')[1])).token;
        const rawToken=subscriptionDB.prepare('SELECT token FROM node_subscriptions WHERE id=?').get(Number(raw.key.split(':')[1])).token;
        const yaml=await import('yaml');
        const clientURL='http://127.0.0.1:8000/c/?token='+clientToken+'&client=clash';
        const rawURL='http://127.0.0.1:8000/n/?token='+rawToken;
        const profile=yaml.parse(await (await fetch(clientURL)).text());assert.equal(profile.proxies[0].server,'entry.example.com');assert.equal(profile.proxies[0].port,21001);assert.equal(profile.proxies[0].password,'integration-secret');
        assert.equal(new URL(Buffer.from(await (await fetch(rawURL)).text(),'base64').toString().trim()).href,new URL(node.link).href);
        await caller.rules.update({id:created.id,name:'香港中转已改名',sourcePort:21002,publication:{enabled:true,nameOverride:state.nameOverride,subscriptionKeys:state.subscriptionKeys}});
        node=subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(state.nodeId);assert.equal(node.name,'历史香港节点');assert.equal(node.forward_rule_name,'香港中转已改名');assert.equal(new URL(node.link).port,'21002');
        assert.equal(subscriptionDB.prepare('SELECT count(*) count FROM nodes WHERE forward_binding_id=?').get(state.bindingId).count,1);
        await runtime.executeRaw("UPDATE landing_services SET password='rotated-secret' WHERE id=1");await pub.reconcileRulePublications();
        node=subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(state.nodeId);assert.equal(Buffer.from(new URL(node.link).username,'base64url').toString(),'aes-256-gcm:rotated-secret');
        assert.equal(yaml.parse(await (await fetch(clientURL)).text()).proxies[0].password,'rotated-secret','publication updates must invalidate cached client profiles');
        await caller.rules.update({id:created.id,publication:{...input,enabled:false}});
        assert.equal(subscriptionDB.prepare('SELECT count(*) count FROM nodes WHERE id=?').get(state.nodeId).count,0);
        assert.ok(await (await import('./server/db.ts')).getForwardRuleById(created.id));
        await caller.rules.update({id:created.id,publication:input});
        const republished=await caller.rulePublications.get({ruleId:created.id});
        await caller.rules.toggle({id:created.id,isEnabled:false});
        assert.equal(subscriptionDB.prepare('SELECT disabled FROM nodes WHERE id=?').get(republished.nodeId).disabled,1);
        assert.equal(Buffer.from(await (await fetch(rawURL)).text(),'base64').toString().trim(),'');
        await caller.rules.toggle({id:created.id,isEnabled:true});
        assert.equal(subscriptionDB.prepare('SELECT disabled FROM nodes WHERE id=?').get(republished.nodeId).disabled,0);
        await caller.rules.delete({id:created.id});
        assert.equal(subscriptionDB.prepare('SELECT count(*) count FROM nodes WHERE id=?').get(republished.nodeId).count,0);
        assert.equal(Buffer.from(await (await fetch(rawURL)).text(),'base64').toString().trim(),'');
        // A collision discovered after a source is saved must also require
        // consent. Cancel changes only publication intent, never the old node.
        const savedSource=await caller.rules.create({hostId:1,name:'待确认发布',sourcePort:0,targetIp:'192.0.2.9',targetPort:8388,targetLandingServiceId:1});
        const pendingLink='ss://'+Buffer.from('aes-256-gcm:rotated-secret').toString('base64url')+'@entry.example.com:'+savedSource.sourcePort+'#手动';
        const pendingLegacyId=Number(subscriptionDB.prepare('INSERT INTO nodes(name,link,disabled,created_at,updated_at) VALUES(?,?,0,?,?)').run('待接管旧节点',pendingLink,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z').lastInsertRowid);
        const pendingBefore=subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(pendingLegacyId);
        const blocked=await pub.saveRulePublication(savedSource.id,input);assert.equal(blocked.awaitingAdoption,true);assert.equal(blocked.nodeId,undefined);
        await pub.retryRulePublication(savedSource.id);await pub.reconcileRulePublications();
        assert.deepEqual(subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(pendingLegacyId),pendingBefore,'workers must not approve or mutate an unconfirmed legacy row');
        assert.equal((await caller.rulePublications.cancelAdoption({ruleId:savedSource.id})).cancelled,true);
        assert.deepEqual(subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(pendingLegacyId),pendingBefore,'cancel must leave every old-node column unchanged');
        assert.ok(await (await import('./server/db.ts')).getForwardRuleById(savedSource.id));assert.equal((await pub.getRulePublication(savedSource.id)).enabled,false);
        await pub.saveRulePublication(savedSource.id,input);
        const pending=await caller.rulePublications.pendingAdoption({ruleId:savedSource.id});
        const approved=await caller.rulePublications.confirmAdoption({ruleId:savedSource.id,token:pending.adoption.token});
        assert.equal(approved.status,'synced');assert.equal(approved.nodeId,pendingLegacyId);assert.equal(approved.adoptionToken,undefined);
        await caller.rules.delete({id:savedSource.id});
        await runtime.executeRaw("INSERT INTO hosts(id,name,ip,entryIp,userId,agentToken) VALUES(2,'出口','192.0.2.2','192.0.2.2',1,'test-exit-token')");
        await runtime.executeRaw("INSERT INTO forward_groups(id,name,userId,groupMode,targetIp) VALUES(10,'港日链',1,'chain','192.0.2.9'),(11,'入口端口转发',1,'port','192.0.2.9')");
        await runtime.executeRaw("INSERT INTO forward_group_members(id,groupId,memberType,hostId,priority) VALUES(1,10,'host',1,0),(2,10,'host',2,1),(3,11,'host',1,0)");
        for(const [groupId,port,kind] of [[10,21003,'chain'],[11,21004,'port']]){
          const rule=await caller.rules.create({forwardGroupId:groupId,name:kind+'发布',sourcePort:port,targetIp:'192.0.2.9',targetPort:8388,targetLandingServiceId:1,publication:input});
          assert.equal(rule.publication.status,'synced');
          const published=await caller.rulePublications.get({ruleId:rule.id});
          let row=subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(published.nodeId);
          assert.equal(row.forward_rule_kind,kind);assert.equal(row.forward_rule_id,rule.id);assert.equal(new URL(row.link).port,String(port));
          await caller.rules.update({id:rule.id,name:kind+'编辑',publication:{...input,nameOverride:kind+'自定义'}});
          row=subscriptionDB.prepare('SELECT * FROM nodes WHERE id=?').get(published.nodeId);assert.equal(row.name,kind+'自定义');assert.equal(row.forward_rule_name,kind+'编辑');
        }
        console.log('real-publication-integration-ok');
      } finally {subscriptionDB?.close();bridge.stopSublinkService();}
      setTimeout(()=>process.exit(0),200);
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: process.cwd(), env: { ...process.env, DATABASE_TYPE: "sqlite", FORWARDX_TEST_DB: path.join(root, "panel.db"), FORWARDX_STAGE: stage, FORWARDX_SUBLINK_DATA_DIR: path.join(root, "sublink-data") }, encoding: "utf8", timeout: 90_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /real-publication-integration-ok/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
