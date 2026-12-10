import test from "node:test";
import assert from "node:assert/strict";
import {
  isStorageMaintenanceActive,
  setStorageMaintenanceActive,
  withPanelBackupGuard,
} from "./storageMaintenanceGuard";

test("backup/export and storage jobs are mutually exclusive and locks release on error", async () => {
  setStorageMaintenanceActive(true);
  await assert.rejects(
    withPanelBackupGuard(async () => {}),
    /存储扫描或清理/,
  );
  setStorageMaintenanceActive(false);
  await withPanelBackupGuard(async () => {
    assert.throws(() => setStorageMaintenanceActive(true), /备份或恢复/);
    assert.equal(isStorageMaintenanceActive(), false);
  });
  await assert.rejects(
    withPanelBackupGuard(async () => {
      throw new Error("failure");
    }),
    /failure/,
  );
  setStorageMaintenanceActive(true);
  assert.equal(isStorageMaintenanceActive(), true);
  setStorageMaintenanceActive(false);
});
