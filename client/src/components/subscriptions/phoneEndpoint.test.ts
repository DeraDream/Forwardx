import assert from 'node:assert/strict';
import test from 'node:test';
import { phoneEndpoint } from './phoneEndpoint';

const b64 = (s:string) => Buffer.from(s).toString('base64url');
test('phone summaries display the endpoint, not URI credentials or opaque payloads', () => {
  const expected = {host:'node.example', port:'443'};
  for (const uri of [
    'vless://private-id@node.example:443?security=tls#name',
    `ss://${b64('method:secret')}@node.example:443`,
    `ss://${b64('method:secret@node.example:443')}`,
    `vmess://${b64(JSON.stringify({add:'node.example',port:443,id:'private-id'}))}`,
  ]) assert.deepEqual(phoneEndpoint(uri),expected);
  assert.equal(phoneEndpoint(`ss://${b64('secret:123')}`),null);
  assert.equal(phoneEndpoint('vmess://broken'),null);
});
