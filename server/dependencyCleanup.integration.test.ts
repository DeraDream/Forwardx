import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Dependency-contract audit. Each case owns a fresh in-memory database.
// Includes safety cases; actual Agent removal dispatch/ACK is covered by
// hostForceDeleteCleanup.integration.test.ts, not inferred from DB deletion.
const fixture = String.raw`
 import assert from 'node:assert/strict';
 const runtime=await import('./server/dbRuntime.ts');
 const {ensureDatabaseSchema}=await import('./server/dbSchema.ts');
 const db=await import('./server/db.ts');
 const {hostsRouter}=await import('./server/routers/hosts.ts');
 const {landingRouter}=await import('./server/routers/landing.ts');
 await runtime.connectDatabase({type:'sqlite',sqlite:{path:':memory:'}});
 await ensureDatabaseSchema();
 const put=(table,values)=>runtime.executeRaw('INSERT INTO "'+table+'" ('+Object.keys(values).map(k=>'"'+k+'"').join(',')+') VALUES ('+Object.keys(values).map(()=>'?').join(',')+')',Object.values(values));
 await put('users',{id:1,username:'admin',password:'x',role:'admin'});
 for(const id of [1,2,3,4])await put('hosts',{id,name:'host-'+id,ip:'10.0.0.'+id,userId:1,agentToken:'test-'+id,isOnline:id!==1});
 const service=await db.createLandingService({hostId:1,userId:1,name:'SS',protocol:'ss',method:'aes-256-gcm',password:'test-password',port:31001,endpoint:'10.0.0.1',isEnabled:true,status:'running'});
 const rule=(id,extra={})=>put('forward_rules',{id,hostId:2,name:'rule-'+id,forwardType:'iptables',protocol:'tcp',sourcePort:40000+id,targetIp:'10.0.0.1',targetPort:31001,userId:1,isEnabled:true,isRunning:true,...extra});
 const ctx={req:{headers:{}},res:{},user:{id:1,role:'admin'}};
 const hosts=hostsRouter.createCaller(ctx), landing=landingRouter.createCaller(ctx);
 const retiring=async(id)=>{const r=await db.getForwardRuleById(id);return !r || !!r.pendingDelete;};
 const force=()=>hosts.forceDelete({id:1,acknowledgeOfflineRisk:true});
`;
function audit(name: string, body: string) {
  test(name, () => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        fixture + "\n" + body + "\nawait runtime.closeDatabase();",
      ],
      {
        env: { ...process.env, DATABASE_TYPE: "sqlite" },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  });
}
audit(
  "cascade: host -> landing SS -> three levels of saved-rule references",
  String.raw`
 await rule(11,{targetLandingServiceId:service});
 await rule(12,{hostId:3,targetLandingServiceId:null,targetRuleId:11,targetIp:'10.0.0.2',targetPort:40011});
 await rule(13,{hostId:4,targetLandingServiceId:null,targetRuleId:12,targetIp:'10.0.0.3',targetPort:40012});
 await force();
 assert.equal(await retiring(11),true,'direct reference must retire');
 assert.equal(await retiring(12),true,'second-level rule must retire');
 assert.equal(await retiring(13),true,'third-level rule must retire');
`,
);
audit(
  "cascade: deleting a referenced landing service schedules dependent rule retirement",
  String.raw`
 await rule(11,{targetLandingServiceId:service});
 await assert.doesNotReject(landing.remove({id:service}),'landing removal should schedule cascade rather than require manual deletion');
 assert.equal(await retiring(11),true,'referencing rule must retain a cleanup tombstone');
`,
);
audit(
  "cascade: raw address rule pointing at removed landing IP and port is identified",
  String.raw`
 await rule(11);
 const impact=await hosts.deleteImpact({id:1});
 assert.ok(impact.landingReferences.some(r=>r.id===11),'matching raw landing endpoint is missing from deletion preview');
 await force();
 assert.equal(await retiring(11),true,'raw destination must not silently survive');
`,
);
audit(
  "cascade: invalidated two-hop chain also retires external references",
  String.raw`
 await put('forward_groups',{id:20,name:'chain',groupType:'host',groupMode:'chain',targetIp:'1.1.1.1',userId:1,isEnabled:true});
 await put('forward_group_members',{id:21,groupId:20,memberType:'host',hostId:1,priority:0,isEnabled:true});
 await put('forward_group_members',{id:22,groupId:20,memberType:'host',hostId:2,priority:1,isEnabled:true});
 await rule(11,{isForwardGroupTemplate:true,forwardGroupId:20});
 await rule(12,{hostId:3,targetRuleId:11,targetIp:'10.0.0.2',targetPort:40011});
 await assert.doesNotReject(force(),'force deletion must plan external reference cleanup before deleting the chain');
 assert.equal(await retiring(12),true);
`,
);
audit(
  "cascade: deleted host tunnel does not leave dangling tunnel-group members",
  String.raw`
 await put('tunnels',{id:30,name:'deleted-exit-tunnel',entryHostId:2,exitHostId:1,listenPort:25000,userId:1,isEnabled:true,isRunning:true});
 await put('forward_groups',{id:20,name:'tunnel-group',groupType:'tunnel',groupMode:'failover',targetIp:'1.1.1.1',userId:1,isEnabled:true});
 await put('forward_group_members',{id:21,groupId:20,memberType:'tunnel',tunnelId:30,priority:0,isEnabled:true});
 await force();
 assert.equal(await db.getTunnelById(30),undefined);
 const dangling=await runtime.queryRaw('SELECT * FROM forward_group_members WHERE tunnelId = ?',[30]);
 assert.equal(dangling.length,0,'deleted tunnel must not survive in forwarding group membership');
`,
);
audit(
  "safety: raw matching is exact, protocol-aware and owner-scoped",
  String.raw`
 await put('users',{id:2,username:'other',password:'x',role:'user'});
 await rule(11);
 await rule(12,{targetPort:31002});
 await rule(13,{targetIp:'10.0.0.10'});
 await rule(14,{userId:2});
 await rule(15,{targetLandingServiceId:999});
 await force();
 assert.equal(await retiring(11),true);
 for(const id of [12,13,14,15])assert.equal(await retiring(id),false,'unrelated rule '+id+' must survive');
`,
);
audit(
  "safety: ambiguous raw landing endpoints require explicit references before deletion",
  String.raw`
 await rule(11);
 await db.createLandingService({hostId:3,userId:1,name:'alias',protocol:'ss',method:'aes-256-gcm',password:'test-password',port:31001,endpoint:'10.0.0.1',isEnabled:true,status:'running'});
 await assert.rejects(landing.remove({id:service}),/手填目标与其他落地服务重合/);
 assert.equal((await db.getLandingServiceById(service)).status,'running');
 assert.equal(await retiring(11),false);
`,
);
audit(
  "safety: raw references to a TCP-only deleted listener do not retire UDP",
  String.raw`
 await rule(11,{hostId:1,targetIp:'1.1.1.1',targetPort:443});
 await rule(12,{targetPort:40011,protocol:'tcp'});
 await rule(13,{targetPort:40011,protocol:'udp'});
 await force();
 assert.equal(await retiring(12),true);
 assert.equal(await retiring(13),false);
`,
);
audit(
  "cascade: multi-level raw endpoints and saved-reference cycles terminate",
  String.raw`
 await rule(11,{targetLandingServiceId:service});
 await rule(12,{hostId:3,targetIp:'10.0.0.2',targetPort:40011});
 await rule(13,{hostId:4,targetIp:'10.0.0.3',targetPort:40012});
 await rule(14,{hostId:3,targetRuleId:15});
 await rule(15,{hostId:4,targetRuleId:14});
 await force();
 for(const id of [11,12,13])assert.equal(await retiring(id),true);
 for(const id of [14,15])assert.equal(await retiring(id),false,'unrelated cycle must not be swept');
`,
);
audit(
  "cascade: a shared tunnel group preserves its surviving tunnel",
  String.raw`
 for(const [id,exit] of [[30,1],[31,4]])await put('tunnels',{id,name:'tunnel-'+id,entryHostId:2,exitHostId:exit,listenPort:25000+id,userId:1,isEnabled:true,isRunning:true});
 await put('forward_groups',{id:20,name:'shared-tunnels',groupType:'tunnel',groupMode:'failover',targetIp:'1.1.1.1',targetPort:443,userId:1,isEnabled:true});
 for(const id of [30,31])await put('forward_group_members',{id:20+id,groupId:20,memberType:'tunnel',tunnelId:id,priority:id,isEnabled:true});
 await force();
 assert.equal(await db.getTunnelById(30),undefined);assert.ok(await db.getTunnelById(31));
 const group=await db.getForwardGroupById(20);
 assert.ok(group);assert.deepEqual(group.members.map(m=>m.tunnelId),[31]);
`,
);
audit(
  "safety: active shared landing member switches without deleting the bound ingress",
  String.raw`
 await put('landing_groups',{id:20,name:'shared-landing',userId:1,activeServiceId:service});
 for(const [hostId,priority] of [[1,0],[3,1]])await put('landing_group_members',{groupId:20,hostId,priority});
 await db.updateLandingService(service,{landingGroupId:20});
 const alternative=await db.createLandingService({hostId:3,userId:1,name:'survivor',landingGroupId:20,protocol:'ss',method:'aes-256-gcm',password:'test-password',port:31001,endpoint:'10.0.0.3',isEnabled:true,status:'running'});
 await rule(11,{targetLandingServiceId:service,targetLandingGroupId:20});
 await force();
 assert.equal(await retiring(11),false);assert.equal((await db.getForwardRuleById(11)).isEnabled,true);
 const [group]=await runtime.queryRaw('SELECT * FROM landing_groups WHERE id = 20');
 assert.equal(group.activeServiceId,alternative);
 assert.ok(await db.getLandingServiceById(alternative));
`,
);
audit(
  "safety: failure rolls back all dependency mutations and defers Agent pushes",
  String.raw`
 await rule(11,{targetLandingServiceId:service});
 const {landingCleanupPlan,applyDependencyCleanup}=await import('./server/dependencyCleanup.ts');
 const {EventEmitter}=await import('node:events');
 const events=await import('./server/agentEvents.ts');
 class Response extends EventEmitter {writes=[];destroyed=false;writableEnded=false;writableFinished=false;write(v){this.writes.push(String(v));return true;}end(){}destroy(){this.destroyed=true;this.emit('close');}}
 const response=new Response();events.registerAgentEventClient(2,'test-2',response);const count=response.writes.length;
 await assert.rejects(runtime.withDatabaseTransaction(async()=>{await applyDependencyCleanup(await landingCleanupPlan(service),'rollback-test');throw new Error('injected failure');}),/injected failure/);
 assert.equal((await db.getForwardRuleById(11)).pendingDelete,false);
 assert.equal(response.writes.length,count,'rollback must not send destructive refresh events');
 events.unregisterAgentEventClient(2,response);
`,
);
audit(
  "cascade: deletion preview rejects a changed landing reference set",
  String.raw`
 await rule(11,{targetLandingServiceId:service});
 const preview=await landing.removeImpact({id:service});
 await rule(12,{targetLandingServiceId:service});
 await assert.rejects(landing.remove({id:service,expectedRuleIds:preview.rules.map(r=>r.id)}),/引用关系已变更/);
 assert.equal((await db.getLandingServiceById(service)).status,'running');
 for(const id of [11,12])assert.equal(await retiring(id),false);
`,
);
audit(
  "cascade: deleted tunnel refreshes captured intermediate and extra-exit hosts",
  String.raw`
 await put('tunnels',{id:30,name:'with-extra-nodes',entryHostId:2,exitHostId:1,listenPort:25000,userId:1,isEnabled:true,isRunning:true});
 await put('tunnel_hops',{id:31,tunnelId:30,seq:1,hostId:4});
 await put('tunnel_exit_nodes',{id:32,tunnelId:30,seq:0,hostId:3,listenPort:25001});
 const {EventEmitter}=await import('node:events');const events=await import('./server/agentEvents.ts');
 class Response extends EventEmitter {writes=[];destroyed=false;writableEnded=false;writableFinished=false;write(v){this.writes.push(String(v));return true;}end(){}destroy(){this.destroyed=true;this.emit('close');}}
 const connections=[3,4].map(id=>{const res=new Response();events.registerAgentEventClient(id,'test-'+id,res);return {id,res,count:res.writes.length};});
 await force();
 for(const {id,res,count} of connections){assert.ok(res.writes.length>count,'missing refresh for pre-delete tunnel node '+id);events.unregisterAgentEventClient(id,res);}
`,
);
audit(
  "safety: shared exit group keeps surviving members and unrelated listeners",
  String.raw`
 await put('forward_groups',{id:20,name:'exits',groupType:'host',groupMode:'exit',targetIp:'1.1.1.1',userId:1,isEnabled:true});
 for(const id of [1,2,3])await put('forward_group_members',{id:20+id,groupId:20,memberType:'host',hostId:id,priority:id,isEnabled:true});
 await rule(11,{targetLandingServiceId:service});
 await rule(12,{targetIp:'8.8.8.8',targetPort:443});
 await force();
 const group=await db.getForwardGroupById(20);
 assert.ok(group,'shared group must survive');
 assert.deepEqual(group.members.map(m=>m.hostId).sort(),[2,3]);
 const unrelated=await db.getForwardRuleById(12);
 assert.equal(unrelated.pendingDelete,false);assert.equal(unrelated.isEnabled,true);assert.equal(unrelated.sourcePort,40012);
`,
);
