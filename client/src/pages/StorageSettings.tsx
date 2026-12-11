import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import type { StorageCategory, StorageScan } from "../../../shared/storage";

function bytes(n?: number | null) {
  if (n == null) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)),
  );
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}
const policyLabel = (days?: number) =>
  days === 0 ? "清理全部" : days === 7 ? "保留近 7 天" : "旧版策略";

function summarize(scan: StorageScan) {
  const categories: StorageCategory[] = [];
  let estimate = scan.logs.expired + scan.temporary.bytes;
  let incomplete = false;
  if (scan.logs.expired) categories.push("logs");
  if (scan.temporary.count) categories.push("temporary");
  if (scan.geoCache.rows) {
    categories.push("geoCache");
    estimate += scan.geoCache.estimatedBytes ?? 0;
    incomplete ||= scan.geoCache.estimatedBytes == null;
  }
  const tables = scan.database.tables.filter((t) => t.expiredRows > 0);
  if (tables.length) categories.push("history");
  for (const table of tables) {
    estimate += table.estimatedBytes ?? 0;
    incomplete ||= table.estimatedBytes == null;
  }
  return { categories, estimate, incomplete };
}

export function StorageSettings() {
  const utils = trpc.useUtils();
  const [days, setDays] = useState<0 | 7>(7);
  const [jobId, setJobId] = useState("");
  const [confirm, setConfirm] = useState(false);
  const state = trpc.storage.state.useQuery(undefined, {
    refetchInterval: (q) =>
      q.state.data?.maintenanceBusy || jobId ? 3000 : 30000,
  });
  const quick = trpc.storage.quickStatus.useQuery(undefined, {
    refetchInterval: 30000,
  });
  const job = trpc.storage.job.useQuery(
    { id: jobId },
    {
      enabled: !!jobId,
      retry: false,
      refetchInterval: (q) =>
        q.state.data?.state === "running" ? 1000 : false,
    },
  );
  const scanAction = trpc.storage.scan.useMutation({
    onSuccess: (r) => setJobId(r.id),
  });
  const cleanup = trpc.storage.cleanup.useMutation({
    onSuccess: (r) => {
      setConfirm(false);
      setJobId(r.id);
    },
  });
  const current = job.data;
  useEffect(() => {
    if (!current || current.state === "running") return;
    void utils.storage.state.invalidate();
    if (current.kind === "cleanup") {
      void utils.storage.quickStatus.invalidate();
      void utils.system.panelLogs.invalidate();
    }
  }, [current?.id, current?.state, utils]);
  const busy =
    !!state.data?.maintenanceBusy ||
    scanAction.isPending ||
    cleanup.isPending ||
    (!!jobId && job.isLoading) ||
    current?.state === "running";
  const preview =
    current?.kind === "scan" &&
    current.state === "success" &&
    current.retentionDays === days
      ? current.scan
      : undefined;
  const valid =
    !!preview &&
    state.data?.scanId === jobId &&
    Date.now() - preview.scannedAt < 600000;
  const summary = preview && summarize(preview);
  const q = quick.data;
  const used = q && q.disk.total - q.disk.available;
  const footprint = state.data?.scan;
  const metrics = [
    ["服务器磁盘", q ? `${bytes(used)} / ${bytes(q.disk.total)}` : "—"],
    [
      "面板占用",
      footprint
        ? `${footprint.footprintIncomplete ? "≥ " : ""}${bytes(footprint.projectBytes)}`
        : "待扫描",
    ],
    [
      "历史库",
      !q ? "—" : q.historySplit ? bytes(q.database.bytes) : "与业务库共用",
    ],
    [
      "业务库",
      !q
        ? "—"
        : q.businessKind === "sqlite"
          ? bytes(q.historySplit ? q.businessBytes : q.database.bytes)
          : `外部数据库 · ${q.businessKind}`,
    ],
  ];
  const error =
    state.error ||
    quick.error ||
    scanAction.error ||
    cleanup.error ||
    job.error;
  const active =
    state.data?.active || (current?.state === "running" ? current : null);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">存储与清理</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          {metrics.map(([label, value], i) => (
            <div key={label}>
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className="mt-1 font-semibold tabular-nums">{value}</div>
              {i === 0 && q && (
                <progress
                  className="mt-2 h-1.5 w-full max-w-36 accent-primary"
                  aria-label="磁盘已用"
                  value={used}
                  max={q.disk.total}
                />
              )}
            </div>
          ))}
        </div>
        {state.data?.historyStore?.lastWriteError && (
          <p role="alert" className="text-sm text-destructive">
            历史库最近写入失败，请检查磁盘空间、权限和面板日志。
          </p>
        )}
        <section className="space-y-3 border-t pt-4">
          <h3 className="text-sm font-semibold">数据清理</h3>
          <div className="flex flex-wrap items-center gap-3">
            <label className="text-sm">
              保留策略{" "}
              <select
                className="rounded-md border bg-background px-2 py-1.5"
                value={days}
                disabled={busy}
                onChange={(e) => {
                  setDays(e.target.value === "0" ? 0 : 7);
                  setJobId("");
                  setConfirm(false);
                  cleanup.reset();
                  scanAction.reset();
                }}
              >
                <option value={7}>保留近 7 天</option>
                <option value={0}>清理全部（不保留）</option>
              </select>
            </label>
            <Button
              size="sm"
              variant="outline"
              className="ml-auto"
              disabled={busy}
              onClick={() => {
                setJobId("");
                cleanup.reset();
                scanAction.mutate({ retentionDays: days });
              }}
            >
              扫描
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {days
              ? "仅清理 7 天前的可清理数据。"
              : "清理所有符合条件的数据，包括今天的历史和日志。"}
            业务配置、当前状态和清理记录不受影响。
          </p>
          {active && (
            <div role="status" className="text-sm">
              {active.message}{" "}
              {active.progress && `${active.progress.percent}%`}
            </div>
          )}
          {(error || current?.state === "failed") && (
            <p role="alert" className="text-sm text-destructive">
              {error?.message || current?.message}
            </p>
          )}
          {preview && summary && (
            <div className="rounded-md bg-muted/50 p-3 text-sm" role="status">
              <div className="flex items-center justify-between gap-3">
                <span>
                  {!valid
                    ? "预览已失效或正在同步，请稍后查看或重新扫描。"
                    : summary.categories.length
                      ? `扫描完成 · 预计可清理 ${bytes(summary.estimate)}${summary.incomplete ? " + 未估算项" : ""}`
                      : "扫描完成 · 未发现可清理数据"}
                </span>
                {valid && summary.categories.length > 0 && (
                  <Button
                    size="sm"
                    variant={days ? "outline" : "destructive"}
                    disabled={busy}
                    onClick={() => setConfirm(true)}
                  >
                    清理
                  </Button>
                )}
              </div>
              {preview.warnings.map((w) => (
                <p className="mt-1 text-xs" key={w}>
                  {w}
                </p>
              ))}
            </div>
          )}
        </section>
        <section className="border-t pt-4">
          <h3 className="mb-2 text-sm font-semibold">最近清理记录</h3>
          {!state.data?.history.length ? (
            <p className="text-xs text-muted-foreground">
              {state.isLoading ? "加载中…" : "暂无清理记录"}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-muted-foreground">
                  <tr>
                    {["执行时间", "保留策略", "处理结果", "状态"].map((s) => (
                      <th className="py-2 pr-3" key={s}>
                        {s}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {state.data.history.map((r) => (
                    <tr key={r.id} className="border-t">
                      <td className="py-2 pr-3">
                        {new Date(r.startedAt).toLocaleString()}
                      </td>
                      <td className="pr-3">{policyLabel(r.retentionDays)}</td>
                      <td className="pr-3">
                        {r.result &&
                          `删除 ${r.result.rowsDeleted} 条记录，移除 ${bytes(r.result.fileBytesRemoved + r.result.logBytesRemoved)} 文件内容`}
                        {r.state === "failed" && (
                          <p className="text-destructive">{r.message}</p>
                        )}
                      </td>
                      <td>
                        {r.state === "success"
                          ? "成功"
                          : r.state === "failed"
                            ? "失败"
                            : "执行中"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </CardContent>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {days ? "确认清理 7 天前的数据？" : "确认清理全部可清理数据？"}
            </DialogTitle>
            <DialogDescription>
              {days
                ? "最近 7 天的历史和日志将保留。"
                : "扫描范围内的历史和日志将不会保留，包括今天的数据。"}
              此操作不可撤销，不会删除业务配置或清理记录。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={busy || !valid || !summary?.categories.length}
              onClick={() => {
                if (valid && summary)
                  cleanup.mutate({
                    scanId: jobId,
                    categories: summary.categories,
                    confirmed: true,
                  });
              }}
            >
              {days ? "确认清理" : "确认清理全部"}
            </Button>
          </DialogFooter>
          {cleanup.error && (
            <p role="alert" className="text-sm text-destructive">
              {cleanup.error.message}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
