import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { connectDatabase } from './dbRuntime';
import { ensureDatabaseSchema } from './dbSchema';
import { nasProbeApi, nasProbeRouter } from './nasProbe';

test('NAS enrollment, scoped report and revocation', async () => {
  await connectDatabase({type:'sqlite', sqlite:{path:':memory:'}});
  await ensureDatabaseSchema();
  const caller = (role: string) => nasProbeRouter.createCaller({user:{id:1,role},req:{headers:{}}} as any);
  await assert.rejects(caller('user').enroll(['127.0.0.1']));
  const admin = caller('admin');
  const {token} = await admin.enroll(['127.0.0.1']);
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
