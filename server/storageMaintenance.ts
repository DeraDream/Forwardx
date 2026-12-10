import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { getDb, getDatabaseKind, getSqlite } from "./dbRuntime";
import {
  getLogFilePath,
  pruneJsonLogFile,
  flushJsonLogWrites,
} from "./logFileStore";
import { getSetting, setSetting } from "./repositories/settingsRepository";
import { isPanelVersionTaskRunning } from "./_core/systemRouter";
import { hasActivePanelMigration } from "./migration";
import { getDatabaseSwitchStatus } from "./databaseSwitch";
import { runStorageWorker } from "./storageWorker";
import { setStorageMaintenanceActive } from "./storageMaintenanceGuard";
import {
  STORAGE_HISTORY_DAYS,
  type StorageCategory,
  type StorageJob,
  type StorageScan,
} from "../shared/storage";

type Context = {
  projectRoot: string;
  tmpRoot: string;
  logPath: string;
  kind: string;
  dbPath: string | null;
  identity: string;
  now: number;
  cutoff: number;
};
const jobs = new Map<string, StorageJob>();
const scans = new Map<string, { scan: StorageScan; context: Context }>();
let active: StorageJob | null = null;
const HISTORY_KEY = "storageMaintenanceHistory";
const historyLimit = 20;
async function context(): Promise<Context> {
  await getDb();
  const kind = getDatabaseKind() || "unknown",
    sqlite = getSqlite();
  const dbPath =
    kind === "sqlite" && sqlite?.name && sqlite.name !== ":memory:"
      ? await fs.realpath(sqlite.name)
      : null;
  const stat = dbPath ? await fs.stat(dbPath) : null;
  const now = Date.now();
  let tmpRoot = "";
  try {
    tmpRoot = await fs.realpath(os.tmpdir());
  } catch {
    /* custom TMPDIR may be unavailable */
  }
  return {
    projectRoot: await fs.realpath(process.cwd()),
    tmpRoot,
    logPath: path.resolve(getLogFilePath("panel.jsonl")),
    kind,
    dbPath,
    identity: dbPath && stat ? `${dbPath}:${stat.dev}:${stat.ino}` : kind,
    now,
    cutoff: Math.floor((now - STORAGE_HISTORY_DAYS * 86400000) / 1000),
  };
}
function reserve(kind: StorageJob["kind"]) {
  if (active) throw new Error("已有存储操作正在执行，请等待完成");
  if (isPanelVersionTaskRunning())
    throw new Error("面板正在升级或回退，请完成后再操作");
  const databaseJob = getDatabaseSwitchStatus().activeJob;
  if (
    hasActivePanelMigration() ||
    (databaseJob &&
      (databaseJob.status === "pending" || databaseJob.status === "running"))
  )
    throw new Error("面板迁移或数据库切换正在执行，请完成后再操作");
  const job: StorageJob = {
    id: randomUUID(),
    kind,
    state: "running",
    message: "任务已创建",
    startedAt: Date.now(),
    finishedAt: null,
  };
  while (jobs.size >= 10) {
    const id = jobs.keys().next().value!;
    jobs.delete(id);
    scans.delete(id);
  }
  setStorageMaintenanceActive(true);
  jobs.set(job.id, job);
  active = job;
  return job;
}
function finish(job: StorageJob, error?: unknown) {
  job.state = error ? "failed" : "success";
  job.message =
    error instanceof Error ? error.message : error ? String(error) : "操作完成";
  job.finishedAt = Date.now();
}
async function history() {
  try {
    const value = JSON.parse((await getSetting(HISTORY_KEY)) || "[]");
    return Array.isArray(value)
      ? (value.slice(0, historyLimit) as StorageJob[])
      : [];
  } catch {
    return [];
  }
}
async function persist(job: StorageJob) {
  const previous = await history();
  await setSetting(
    HISTORY_KEY,
    JSON.stringify(
      [
        { ...job, scan: undefined },
        ...previous.filter((j) => j.id !== job.id),
      ].slice(0, historyLimit),
    ),
  );
}
export async function storageState() {
  const records = await history();
  return {
    active,
    scan: [...scans.values()].at(-1)?.scan || null,
    scanId: [...scans.keys()].at(-1) || null,
    history: records.map((record) =>
      record.state === "running" && active?.id !== record.id
        ? {
            ...record,
            state: "failed" as const,
            message:
              "服务重启或任务中断，请重新扫描核对；已完成的批次可能已清理",
          }
        : record,
    ),
  };
}
export function storageJob(id: string) {
  const job = jobs.get(id);
  if (!job) throw new Error("任务不存在或已过期，请重新扫描");
  return job;
}
export function startStorageScan() {
  const job = reserve("scan");
  void (async () => {
    try {
      const ctx = await context();
      const scan = await runStorageWorker<StorageScan>(
        { ...ctx, mode: "scan" },
        (message) => {
          job.message = message;
        },
        5 * 60000,
      );
      job.scan = scan;
      scans.set(job.id, { scan, context: ctx });
      finish(job);
    } catch (error) {
      finish(job, error);
    } finally {
      if (active === job) {
        active = null;
        setStorageMaintenanceActive(false);
      }
    }
  })();
  return { id: job.id };
}
export async function startStorageCleanup(
  scanId: string,
  categories: StorageCategory[],
) {
  const saved = scans.get(scanId);
  if (!saved || Date.now() - saved.scan.scannedAt > 10 * 60000)
    throw new Error("扫描结果已过期，请重新扫描");
  const selected = [...new Set(categories)];
  if (!selected.length) throw new Error("请选择清理项目");
  const job = reserve("cleanup");
  void (async () => {
    let diskBefore = 0;
    try {
      const ctx = await context();
      if (
        ctx.identity !== saved.context.identity ||
        ctx.projectRoot !== saved.context.projectRoot ||
        ctx.logPath !== saved.context.logPath
      )
        throw new Error("数据库或日志路径已变化，请重新扫描");
      const stat = await fs.statfs(ctx.projectRoot);
      diskBefore = Number(stat.bavail) * Number(stat.bsize);
      if (diskBefore < 256 * 1024 * 1024)
        throw new Error("可用空间不足256MiB，请先通过系统维护释放空间");
      job.result = {
        rowsDeleted: 0,
        fileBytesRemoved: 0,
        logBytesRemoved: 0,
        freeBytesBefore: null,
        freeBytesAfter: null,
        diskAvailableBefore: diskBefore,
        diskAvailableAfter: diskBefore,
        errors: [],
      };
      await persist(job);
      if (selected.includes("history") || selected.includes("geoCache")) {
        job.message = "准备分批清理数据库，仅操作白名单历史和过期地理缓存";
        const result = await runStorageWorker<{
          rowsDeleted: number;
          freeBytesBefore: number;
          freeBytesAfter: number;
        }>(
          {
            ...ctx,
            mode: "cleanup",
            categories: selected,
            cutoff: saved.scan.cutoff,
            now: saved.scan.scannedAt,
          },
          (message, rows, freeBytesBefore) => {
            job.message = message;
            job.result!.rowsDeleted = rows;
            if (freeBytesBefore !== undefined)
              job.result!.freeBytesBefore = freeBytesBefore;
          },
          21 * 60000,
        );
        Object.assign(job.result, result);
      }
      if (selected.includes("logs")) {
        job.message = "清理超过24小时的面板日志";
        await flushJsonLogWrites(ctx.logPath);
        try {
          const before = await fs.lstat(ctx.logPath);
          const logDisk = await fs.statfs(path.dirname(ctx.logPath));
          if (
            Number(logDisk.bavail) * Number(logDisk.bsize) <
            before.size + 256 * 1024 * 1024
          )
            throw new Error("日志所在磁盘不足以安全生成清理后的文件");
          if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
            throw new Error("日志文件类型异常，拒绝清理");
          await pruneJsonLogFile(ctx.logPath, {
            now: saved.scan.scannedAt,
            preserveInvalid: true,
          });
          job.result.logBytesRemoved = Math.max(
            0,
            before.size - (await fs.stat(ctx.logPath)).size,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      if (selected.includes("temporary")) {
        job.message =
          "重新核对并清理已登记、超过七天且安装进程已退出的升级临时文件";
        const result = await runStorageWorker<{ bytesRemoved: number }>(
          { ...ctx, mode: "temporary" },
          () => {},
          30000,
        );
        job.result.fileBytesRemoved = result.bytesRemoved;
      }
      finish(job);
    } catch (error) {
      if (job.result)
        job.result.errors.push(
          error instanceof Error ? error.message : String(error),
        );
      finish(job, error);
    } finally {
      if (
        job.result &&
        job.result.freeBytesBefore !== null &&
        job.result.freeBytesAfter === null &&
        saved.context.dbPath
      ) {
        try {
          job.result.freeBytesAfter = await runStorageWorker<number>(
            { ...saved.context, mode: "free" },
            () => {},
            30000,
          );
        } catch {
          /* database may be unavailable after interruption */
        }
      }
      if (job.result) {
        try {
          const stat = await fs.statfs(saved.context.projectRoot);
          job.result.diskAvailableAfter =
            Number(stat.bavail) * Number(stat.bsize);
        } catch {}
      }
      // Never reuse a preview after a partial or successful cleanup.
      scans.delete(scanId);
      try {
        await persist(job);
      } catch (error) {
        console.warn(
          "[StorageMaintenance] Could not persist cleanup result",
          error,
        );
      }
      if (active === job) {
        active = null;
        setStorageMaintenanceActive(false);
      }
    }
  })();
  return { id: job.id };
}
export async function storageReclaimCheck() {
  const ctx = await context();
  const stat = await fs.statfs(
    ctx.dbPath ? path.dirname(ctx.dbPath) : ctx.projectRoot,
  );
  return {
    kind: ctx.kind,
    available: Number(stat.bavail) * Number(stat.bsize),
    databaseBytes: ctx.dbPath ? (await fs.stat(ctx.dbPath)).size : 0,
    supported: false as const,
    message:
      "本页不在运行中的面板上执行 VACUUM。请先备份到足够空间的独立位置，并安排离线维护；数据库文件、WAL、SHM 不属于可删除缓存。",
  };
}
