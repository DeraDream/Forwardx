import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const mysqlPort=Number(process.env.FORWARDX_HISTORY_TEST_MYSQL_PORT || 0);
const pgPort=Number(process.env.FORWARDX_HISTORY_TEST_PG_PORT || 0);
for (const [source,target] of [['sqlite','mysql'],['sqlite','postgresql'],['mysql','sqlite'],['mysql','postgresql'],['postgresql','sqlite'],['postgresql','mysql']] as const) {
 test(`online ${source} → ${target} retains business and independent history`,{skip:!mysqlPort||!pgPort,timeout:120000},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fx-cross-switch-'));
  const config=path.join(dir,'database.json'),history=path.join(dir,'history.db');
  const sourceDb=`fx_${source.slice(0,2)}_${target.slice(0,2)}_src`;
  const targetDb=`fx_${source.slice(0,2)}_${target.slice(0,2)}_dst`;
  const create=String.raw`
   import mysql from 'mysql2/promise';import pg from 'pg';
   const mysqlConn=await mysql.createConnection({host:'127.0.0.1',port:Number(process.env.MYSQL_TEST_PORT),user:'root',password:'fx_history_local_test_417'});
   const pgConn=new pg.Client({host:'127.0.0.1',port:Number(process.env.PG_TEST_PORT),user:'postgres',password:'fx_history_local_test_417',database:'postgres'});await pgConn.connect();
   for(const [kind,name] of [[process.env.SOURCE_KIND,process.env.SOURCE_DB],[process.env.TARGET_KIND,process.env.TARGET_DB]]){
    if(kind==='mysql')await mysqlConn.query('CREATE DATABASE '+name);
    if(kind==='postgresql')await pgConn.query('CREATE DATABASE '+name);
   }
   await mysqlConn.end();await pgConn.end();
  `;
  const args=(kind:string,name:string,file:string)=>kind==='sqlite'?{type:'sqlite',sqlite:{path:file}}:{type:kind,[kind]:{host:'127.0.0.1',port:kind==='mysql'?mysqlPort:pgPort,user:kind==='mysql'?'root':'postgres',password:'fx_history_local_test_417',database:name,ssl:false}};
  const from=args(source,sourceDb,path.join(dir,'source.db'));
  const to=args(target,targetDb,path.join(dir,'target.db'));
  const env={...process.env,DATABASE_CONFIG_PATH:config,FORWARDX_HISTORY_DB_PATH:history,FORWARDX_EXPERIMENTAL_HISTORY_SPLIT:'1',MYSQL_TEST_PORT:String(mysqlPort),PG_TEST_PORT:String(pgPort),SOURCE_KIND:source,TARGET_KIND:target,SOURCE_DB:sourceDb,TARGET_DB:targetDb,TARGET_CONFIG:JSON.stringify(to)};
  for(const key of ['DATABASE_TYPE','DB_TYPE','MYSQL_URL','MYSQL_HOST','MYSQL_USER','MYSQL_DATABASE','POSTGRES_URL','POSTGRES_HOST','POSTGRES_USER','POSTGRES_DATABASE']) delete (env as Record<string,string|undefined>)[key];
  const run=(script:string)=>spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],{cwd:process.cwd(),env,encoding:'utf8',timeout:110000});
  try {
   let r=run(create);assert.equal(r.status,0,r.stdout+'\n'+r.stderr);
   fs.writeFileSync(config,JSON.stringify(from));
   const transfer=String.raw`
    import assert from 'node:assert/strict';import mysql from 'mysql2/promise';import pg from 'pg';import Database from 'better-sqlite3';
    const rt=await import('./server/dbRuntime.ts');const schema=await import('./server/dbSchema.ts');const sw=await import('./server/databaseSwitch.ts');const metrics=await import('./server/repositories/metricsRepository.ts');const q=rt.quoteDbIdentifier;
    await rt.connectDatabase();await schema.ensureDatabaseSchema();
    const insert=async(table,columns,values)=>rt.executeRaw('INSERT INTO '+q(table)+' ('+columns.map(q).join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')',values);
    await insert('users',['id','username','password'],[1,'switch-user','key']);await insert('hosts',['id','name','ip','agentToken','userId'],[1,'host','127.0.0.1','secret',1]);
    await insert('forward_rules',['id','hostId','name','sourcePort','targetIp','targetPort','userId'],[77,1,'rule',1000,'a',2000,1]);
    await insert('tcping_stats',['ruleId','hostId','latencyMs','isTimeout','recordedAt'],[77,1,10,false,1]);
    await metrics.insertTcpingStat({ruleId:77,hostId:1,latencyMs:23,isTimeout:false,probeCount:1,probeSuccesses:1});
    const target=JSON.parse(process.env.TARGET_CONFIG);
    const pool=target.type==='mysql'?mysql.createPool(target.mysql):target.type==='postgresql'?new pg.Pool(target.postgresql):new Database(target.sqlite.path);
    await schema.ensureDatabaseSchema(pool);
    if(target.type==='sqlite')pool.prepare('INSERT INTO users(username,password) VALUES (?,?)').run('occupied','x');
    else if(target.type==='mysql')await pool.query('INSERT INTO users(username,password) VALUES (?,?)',['occupied','x']);
    else await pool.query('INSERT INTO users(username,password) VALUES ($1,$2)',['occupied','x']);
    const wait=async id=>{for(let i=0;i<5000;i++){const j=sw.getDatabaseSwitchJob(id);if(j.status==='failed'||j.status==='success')return j;await new Promise(r=>setTimeout(r,20));}throw Error('timeout');};
    const rejected=await wait(sw.startDatabaseSwitch(target).id);
    assert.equal(rejected.status,'failed','occupied destination must not be switched');
    assert.equal(rt.readDatabaseConfig().type,process.env.SOURCE_KIND);
    assert.equal((await rt.queryRaw('SELECT '+q('agentToken')+' FROM '+q('hosts')+' WHERE '+q('id')+'=?',[1]))[0].agentToken,'secret');
    assert.equal((await metrics.getTcpingSeriesByRule(77))[0].latencyMs,23);
    if(target.type==='sqlite'){assert.equal(pool.prepare('SELECT username FROM users').get().username,'occupied');pool.prepare('DELETE FROM users').run();pool.exec("CREATE TRIGGER injected_fault BEFORE INSERT ON hosts BEGIN SELECT RAISE(ABORT, 'injected target write failure'); END");}
    else if(target.type==='mysql'){assert.equal((await pool.query('SELECT username FROM users'))[0][0].username,'occupied');await pool.query('DELETE FROM users');await pool.query("CREATE TRIGGER injected_fault BEFORE INSERT ON hosts FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected target write failure'");}
    else {assert.equal((await pool.query('SELECT username FROM users')).rows[0].username,'occupied');await pool.query('DELETE FROM users');await pool.query("CREATE FUNCTION injected_fault_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected target write failure'; END $$");await pool.query('CREATE TRIGGER injected_fault BEFORE INSERT ON hosts FOR EACH ROW EXECUTE FUNCTION injected_fault_fn()');}
    const injected=await wait(sw.startDatabaseSwitch(target).id);assert.equal(injected.status,'failed','target write failure must abort');
    assert.equal(rt.readDatabaseConfig().type,process.env.SOURCE_KIND);
    assert.equal((await rt.queryRaw('SELECT '+q('agentToken')+' FROM '+q('hosts')+' WHERE '+q('id')+'=?',[1]))[0].agentToken,'secret');
    assert.equal((await metrics.getTcpingSeriesByRule(77))[0].latencyMs,23);
    if(target.type==='sqlite'){assert.equal(pool.prepare('SELECT COUNT(*) n FROM users').get().n,0);pool.exec('DROP TRIGGER injected_fault');pool.close();}
    else if(target.type==='mysql'){assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM users'))[0][0].n),0);await pool.query('DROP TRIGGER injected_fault');await pool.end();}
    else {assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM users')).rows[0].n),0);await pool.query('DROP TRIGGER injected_fault ON hosts');await pool.query('DROP FUNCTION injected_fault_fn()');await pool.end();}
    const j=await wait(sw.startDatabaseSwitch(target).id);
    if(j.status==='failed')throw Error(JSON.stringify(j));assert.equal(j.restartRequired,true);console.log('SWITCH_OK');process.exit(0);
   `;
   r=run(transfer);assert.equal(r.status,0,r.stdout+'\n'+r.stderr);assert.match(r.stdout,/SWITCH_OK/);
   const verify=String.raw`
    import assert from 'node:assert/strict';const rt=await import('./server/dbRuntime.ts');const metrics=await import('./server/repositories/metricsRepository.ts');const history=await import('./server/historyRuntime.ts');const q=rt.quoteDbIdentifier;
    await rt.connectDatabase();const rows=await rt.queryRaw('SELECT '+q('agentToken')+' FROM '+q('hosts')+' WHERE '+q('id')+'=?',[1]);assert.equal(rows[0].agentToken,'secret');
    assert.equal(Number((await rt.queryRaw('SELECT COUNT(*) n FROM '+q('forward_rules')))[0].n),1);
    assert.equal(Number((await rt.queryRaw('SELECT COUNT(*) n FROM '+q('tcping_latest')))[0].n),1);
    assert.equal(Number((await rt.queryRaw('SELECT COUNT(*) n FROM '+q('tcping_stats')))[0].n),0);
    assert.equal((await metrics.getTcpingSeriesByRule(77))[0].latencyMs,23);
    history.closeHistoryDatabase();await rt.closeDatabase();console.log('VERIFY_OK');
   `;
   r=run(verify);assert.equal(r.status,0,r.stdout+'\n'+r.stderr);assert.match(r.stdout,/VERIFY_OK/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
 });
}
