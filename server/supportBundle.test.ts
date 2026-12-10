import assert from "node:assert/strict";
import test from "node:test";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import { AGENT_TUNNEL_PATHS } from "./agentEncryptionMiddleware";
import { redactSupportValue } from "./supportBundle";

test("Agent support and migration reports are accepted through the encrypted sync tunnel", () => {
  assert.equal(AGENT_TUNNEL_PATHS.has("/api/agent/support-bundle-result"), true);
  assert.equal(AGENT_TUNNEL_PATHS.has("/api/agent/migration-rollback"), true);
});

test("support bundle redaction removes nested credentials", () => {
  const value = redactSupportValue({ token: "abc", nested: { password: "def", message: "token=ghi" } });
  assert.deepEqual(value, { token: "[REDACTED]", nested: { password: "[REDACTED]", message: "token=[REDACTED]" } });
});

test("support bundle completes immediately for offline Agents", () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fx-support-bundle-'));
  const script=String.raw`
    import assert from 'node:assert/strict';
    const db=await import('./server/dbRuntime.ts');
    const schema=await import('./server/dbSchema.ts');
    const support=await import('./server/supportBundle.ts');
    await db.connectDatabase({type:'sqlite',sqlite:{path:process.env.SQLITE_PATH}});
    await schema.ensureDatabaseSchema();
    const task=support.createSupportBundleTask([{id:9,name:'offline',isOnline:false,agentToken:'hidden'}]);
    const status=await support.getSupportBundleTask(task.taskId);
    assert.equal(status?.complete,true);assert.equal(status?.hosts[0]?.status,'offline');
    assert.ok(status?.download?.content.includes('forwardx-support-bundle-v1'));
    assert.ok(!status?.download?.content.includes('hidden'));
    await db.closeDatabase();
  `;
  try {
    const result=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],{
      cwd:process.cwd(),env:{...process.env,DATABASE_TYPE:'sqlite',SQLITE_PATH:path.join(dir,'panel.db'),DATABASE_CONFIG_PATH:path.join(dir,'database.json'),FORWARDX_LOG_DIR:path.join(dir,'logs')},encoding:'utf8',timeout:60000,
    });
    assert.equal(result.status,0,result.stdout+'\n'+result.stderr);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
