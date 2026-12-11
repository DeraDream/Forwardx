import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { getDb, getDatabaseKind, getSqlite } from "./dbRuntime";
import {
  historySplitEnabled,
  getHistoryConnection,
  historyHealth,
} from "./historyRuntime";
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
import {
  isStorageMaintenanceActive,
  setStorageMaintenanceActive,
} from "./storageMaintenanceGuard";
import {
  STORAGE_HISTORY_DAYS,
  type StorageCategory,
  type StorageJob,
  type StorageScan,
  type StorageReclaimResult,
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
  retentionDays: 7 | 0;
  historyOnly: boolean;
};
const jobs = new Map<string, StorageJob>();
const scans = new Map<string, { scan: StorageScan; context: Context }>();
let active: StorageJob | null = null;
const HISTORY_KEY = "storageMaintenanceHistory";
const LAST_SCAN_KEY = "storageMaintenanceLastScan";
const historyLimit = 20;
let automaticReclaim: {
  at: number;
  state: "running" | "complete" | "deferred" | "failed";
  message: string;
  result?: StorageReclaimResult;
} | null = null;
/** Runs after the hourly retention sweep, off the HTTP thread. Never opens the
 * business DB for compaction; skips conflicting maintenance and retries next sweep. */
export async function reclaimHistoryInBackground() {
  if (!historySplitEnabled()) return null;
  if (
    isStorageMaintenanceActive() ||
    isPanelVersionTaskRunning() ||
    hasActivePanelMigration()
  )
    return null;
  const switchJob = getDatabaseSwitchStatus().activeJob;
  if (
    switchJob &&
    (switchJob.status === "pending" || switchJob.status === "running")
  )
    return null;
  try {
    setStorageMaintenanceActive(true);
  } catch {
    return null;
  }
  automaticReclaim = {
    at: Date.now(),
    state: "running",
    message: "后台正在有界回收独立历史库空间",
  };
  try {
    const ctx = await context();
    const result = await runStorageWorker<StorageReclaimResult>(
      { ...ctx, mode: "reclaim" },
      () => {},
      30000,
    );
    automaticReclaim = {
      at: Date.now(),
      state: result.deferredReason ? "deferred" : "complete",
      message: result.deferredReason || "本轮历史库空间回收完成",
      result,
    };
    return result;
  } catch (error) {
    automaticReclaim = {
      at: Date.now(),
      state: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
    console.warn(
      "[HistoryMaintenance] Automatic reclaim deferred:",
      automaticReclaim.message,
    );
    return null;
  } finally {
    setStorageMaintenanceActive(false);
  }
}
async function context(
  retentionDays: 7 | 0 = STORAGE_HISTORY_DAYS,
): Promise<Context> {
  await getDb();
  const historyOnly = historySplitEnabled();
  const kind = historyOnly ? "sqlite" : getDatabaseKind() || "unknown",
    sqlite = historyOnly ? getHistoryConnection() : getSqlite();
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
    historyOnly,
    projectRoot: await fs.realpath(process.cwd()),
    tmpRoot,
    logPath: path.resolve(getLogFilePath("panel.jsonl")),
    kind,
    dbPath,
    identity: dbPath && stat ? `${dbPath}:${stat.dev}:${stat.ino}` : kind,
    now,
    retentionDays,
    cutoff:
      retentionDays === 0
        ? Math.floor(now / 1000) + 1
        : Math.floor((now - retentionDays * 86400000) / 1000),
  };
}
function reserve(kind: StorageJob["kind"]) {
  if (active || isStorageMaintenanceActive())
    throw new Error("已有存储操作正在执行，请等待完成");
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
    progress: { percent: 0, detail: "正在准备", estimated: true },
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
  if (!error)
    job.progress = { percent: 100, detail: "全部阶段已完成", estimated: false };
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
  const latest = [...scans.values()].at(-1)?.scan;
  let persisted: StorageScan | null = null;
  if (!latest) {
    try {
      const saved = JSON.parse((await getSetting(LAST_SCAN_KEY)) || "null");
      const current = await context();
      if (
        saved &&
        saved.identity === current.identity &&
        saved.projectRoot === current.projectRoot &&
        saved.logPath === current.logPath
      )
        persisted = saved.scan;
    } catch {
      /* Missing or invalid historical scan is not a live preview. */
    }
  }
  return {
    active,
    historyStore: historySplitEnabled() ? historyHealth() : null,
    historySplit: historySplitEnabled(),
    maintenanceBusy: isStorageMaintenanceActive(),
    automaticReclaim,
    scan: latest || persisted,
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
export function startStorageScan(retentionDays: 7 | 0 = STORAGE_HISTORY_DAYS) {
  const job = reserve("scan");
  job.retentionDays = retentionDays;
  void (async () => {
    try {
      const ctx = await context(retentionDays);
      const scan = await runStorageWorker<StorageScan>(
        { ...ctx, mode: "scan" },
        (message, _rows, _free, percent, detail, estimated) => {
          job.message = message;
          if (percent !== undefined)
            job.progress = {
              percent: Math.max(job.progress?.percent || 0, percent),
              detail: detail || "",
              estimated: !!estimated,
            };
        },
        5 * 60000,
      );
      job.scan = scan;
      scans.clear();
      scans.set(job.id, { scan, context: ctx });
      try {
        await setSetting(
          LAST_SCAN_KEY,
          JSON.stringify({
            identity: ctx.identity,
            projectRoot: ctx.projectRoot,
            logPath: ctx.logPath,
            scan,
          }),
        );
      } catch (error) {
        console.warn(
          "[StorageMaintenance] Could not persist scan summary",
          error,
        );
      }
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
  job.retentionDays = saved.context.retentionDays;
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
      job.progress = {
        percent: 0,
        detail: "正在准备，清理比例根据扫描记录数估算",
        estimated: true,
      };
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
            ...saved.context,
            mode: "cleanup",
            categories: selected,
            cutoff: saved.scan.cutoff,
            now: saved.scan.scannedAt,
            expectedRows:
              (selected.includes("history")
                ? saved.scan.database.tables.reduce(
                    (sum, table) => sum + table.expiredRows,
                    0,
                  )
                : 0) +
              (selected.includes("geoCache") ? saved.scan.geoCache.rows : 0),
          },
          (message, rows, freeBytesBefore, percent, detail) => {
            job.message = message;
            job.result!.rowsDeleted = rows;
            if (freeBytesBefore !== undefined)
              job.result!.freeBytesBefore = freeBytesBefore;
            if (percent !== undefined)
              job.progress = {
                percent: Math.max(
                  job.progress?.percent || 0,
                  Math.floor(percent * 0.8),
                ),
                detail: detail || "",
                estimated: true,
              };
          },
          21 * 60000,
        );
        Object.assign(job.result, result);
      }
      if (selected.includes("logs")) {
        job.message = "按扫描范围清理面板日志";
        job.progress = {
          percent: 85,
          detail: "正在清理日志，单文件进度不可用",
          estimated: true,
        };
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
            cutoffMs:
              saved.scan.scannedAt - saved.context.retentionDays * 86400000,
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
        job.progress = {
          percent: 95,
          detail: "正在核对闲置升级临时文件",
          estimated: true,
        };
        const result = await runStorageWorker<{ bytesRemoved: number }>(
          { ...saved.context, mode: "temporary" },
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
      scans.clear();
      if (job.result) {
        try {
          const footprint = await runStorageWorker<{
            bytes: number;
            incomplete: boolean;
          }>({ ...saved.context, mode: "footprint" }, () => {}, 30000);
          const { identity, projectRoot, logPath } = saved.context;
          await setSetting(
            LAST_SCAN_KEY,
            JSON.stringify({
              identity,
              projectRoot,
              logPath,
              scan: {
                ...saved.scan,
                projectBytes: footprint.bytes,
                footprintIncomplete: footprint.incomplete,
              },
            }),
          );
        } catch (error) {
          console.warn(
            "[StorageMaintenance] Could not refresh directory size",
            error,
          );
        }
      }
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
export async function storageQuickStatus() {
  const ctx = await context();
  const disk = await fs.statfs(ctx.projectRoot);
  let database: {
    kind: string;
    bytes: number;
    walBytes: number;
    freeBytes: number | null;
  } = { kind: ctx.kind, bytes: 0, walBytes: 0, freeBytes: null };
  if (ctx.kind === "sqlite" && ctx.dbPath) {
    const sqlite = ctx.historyOnly ? getHistoryConnection() : getSqlite();
    const file = await fs.stat(ctx.dbPath);
    let walBytes = 0;
    try {
      walBytes = (await fs.stat(ctx.dbPath + "-wal")).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const pageSize = Number(sqlite?.pragma("page_size", { simple: true }));
    const freePages = Number(
      sqlite?.pragma("freelist_count", { simple: true }),
    );
    database = {
      kind: ctx.kind,
      bytes: file.size,
      walBytes,
      freeBytes:
        Number.isFinite(pageSize) && Number.isFinite(freePages)
          ? pageSize * freePages
          : null,
    };
  }
  const businessFile = getSqlite()?.name;
  const businessBytes =
    ctx.historyOnly &&
    getDatabaseKind() === "sqlite" &&
    businessFile &&
    businessFile !== ":memory:"
      ? (await fs.stat(businessFile)).size
      : null;
  let businessJournalBytes: number | null = null;
  if (businessBytes !== null) {
    try {
      businessJournalBytes = (await fs.stat(businessFile + "-wal")).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      businessJournalBytes = 0;
    }
  }
  return {
    businessBytes,
    businessJournalBytes,
    historySplit: ctx.historyOnly,
    businessKind: getDatabaseKind(),
    at: Date.now(),
    disk: {
      total: Number(disk.blocks) * Number(disk.bsize),
      available: Number(disk.bavail) * Number(disk.bsize),
    },
    database,
  };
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
    message: ctx.historyOnly
      ? "独立历史库的清理任务会在安全预算内增量回收空间；本检查仅展示状态，不执行整库压缩，也不压缩原业务库。"
      : "本页不在运行中的面板上执行整库压缩。请先备份到足够空间的独立位置，并安排离线维护；数据库文件、数据库预写日志和共享内存文件不属于可删除缓存。",
  };
}
