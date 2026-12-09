import test from 'node:test';
import assert from 'node:assert/strict';
import { createHost } from './repositories/hostRepository';
import { createUser } from './repositories/userRepository';
import { once } from 'node:events';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { connectDatabase } from './dbRuntime';
import { ensureDatabaseSchema } from './dbSchema';
import { nasProbeApi, nasProbeRouter } from './nasProbe';

test('NAS enrollment, scoped report and revocation', async () => {
  await connectDatabase({type:'sqlite', sqlite:{path:':memory:'}});
  await ensureDatabaseSchema();
  const uid = await createUser({username:'nas-user',password:'test-password'});
  const other = await createUser({username:'other-user',password:'test-password'});
  const host = await createHost({userId:uid,name:'entry',ip:'127.0.0.1',agentToken:'test-entry'} as any);
  const caller = (id: number) => nasProbeRouter.createCaller({user:{id,role:'user'},req:{headers:{}}} as any);
  const input = { name:'家庭 NAS', hostIds:[host] };
  await assert.rejects(caller(other).enroll(input));
  const admin = caller(uid);
  const {token} = await admin.enroll(input);
  assert.equal((await caller(other).status()).name,null);
  await caller(other).revoke();
  const server = express().use(nasProbeApi).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = {authorization:`Bearer ${token}`, 'content-type':'application/json'};
    assert.equal((await fetch(base+'/targets')).status, 401);
    assert.deepEqual(await (await fetch(base+'/targets',{headers})).json(), ['127.0.0.1']);
    const send = (ip:string) => fetch(base+'/report',{headers, method:'POST', body:JSON.stringify([{ip,ms:12.5,error:false}])});
    assert.equal((await send('192.0.2.1')).status, 400);
    assert.equal((await send('127.0.0.1')).status, 204);
    assert.equal((await admin.status()).rows[0].ms, 12.5);
    await admin.revoke();
    assert.equal((await send('127.0.0.1')).status, 401);
    assert.deepEqual((await admin.status()).rows, []);
  } finally { server.close(); }
});
