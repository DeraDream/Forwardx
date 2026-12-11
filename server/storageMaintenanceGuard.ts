let running = false;
let backupOperations = 0;
export function isStorageMaintenanceActive() {
  return running;
}
export function setStorageMaintenanceActive(value: boolean) {
  if (value && running) throw new Error("已有存储操作正在执行，请等待完成");
  if (value && backupOperations)
    throw new Error("面板备份或恢复正在执行，请完成后再操作存储");
  running = value;
}
export async function withPanelBackupGuard<T>(
  task: () => Promise<T>,
): Promise<T> {
  if (running) throw new Error("存储扫描或清理正在执行，请完成后再备份或恢复");
  backupOperations++;
  try {
    return await task();
  } finally {
    backupOperations--;
  }
}
