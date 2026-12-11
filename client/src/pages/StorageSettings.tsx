import { useState } from "react";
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
import type { StorageCategory } from "../../../shared/storage";

const bytes = (n: number | null | undefined) =>
  n == null
    ? "待分析"
    : n < 1024
      ? `${n} B`
      : n < 1024 ** 2
        ? `${(n / 1024).toFixed(1)} KiB`
        : n < 1024 ** 3
          ? `${(n / 1024 ** 2).toFixed(1)} MiB`
          : `${(n / 1024 ** 3).toFixed(2)} GiB`;
const labels: Record<StorageCategory, string> = {
  logs: "过期面板日志",
  temporary: "受管升级临时文件",
  history: "七天前的探测历史",
  geoCache: "过期地理位置缓存",
};
export function StorageSettings() {
  const state = trpc.storage.state.useQuery(undefined, {
    refetchInterval: 3000,
    refetchOnWindowFocus: false,
  });
  const quick = trpc.storage.quickStatus.useQuery(undefined, {
    refetchInterval: 30000,
    refetchOnWindowFocus: true,
  });
  const [jobId, setJobId] = useState("");
  const job = trpc.storage.job.useQuery(
    { id: jobId },
    {
      enabled: !!jobId,
      refetchInterval: (query) =>
        query.state.data?.state === "running" ? 1000 : false,
      retry: false,
    },
  );
  const scanAction = trpc.storage.scan.useMutation({
    onSuccess: (r) => {
      setJobId(r.id);
      void state.refetch();
    },
  });
  const cleanup = trpc.storage.cleanup.useMutation({
    onSuccess: (r) => {
      setJobId(r.id);
      setConfirm(false);
      setAcknowledged(false);
      void state.refetch();
    },
  });
  const reclaim = trpc.storage.reclaimCheck.useQuery(undefined, {
    enabled: false,
    retry: false,
  });
  const [selected, setSelected] = useState<StorageCategory[]>([
    "logs",
    "temporary",
  ]);
  const [confirm, setConfirm] = useState(false),
    [acknowledged, setAcknowledged] = useState(false);
  const scan = state.data?.scan;
  const split = quick.data?.historySplit ?? state.data?.historySplit ?? false;
  const categories: StorageCategory[] = split
    ? ["logs", "temporary", "history"]
    : ["logs", "temporary", "history", "geoCache"];
  const label = (key: StorageCategory) =>
    key === "history" && split ? "历史库中过期的探测数据" : labels[key];
  const busy =
    !!state.data?.maintenanceBusy ||
    !!state.data?.active ||
    scanAction.isPending ||
    cleanup.isPending ||
    job.data?.state === "running";
  const historyRows =
    scan?.database.tables.reduce((sum, t) => sum + t.expiredRows, 0) || 0;
  const historyBytes = scan?.database.tables.every(
    (t) => t.estimatedBytes !== null,
  )
    ? scan.database.tables.reduce((sum, t) => sum + (t.estimatedBytes || 0), 0)
    : null;
  const eligible: Record<StorageCategory, boolean> = {
    logs: !!scan?.logs.expired,
    temporary: !!scan?.temporary.count,
    history: !!historyRows,
    geoCache: !split && !!scan?.geoCache.rows,
  };
  const choices = selected.filter((key) => eligible[key]);
  const estimates: Record<StorageCategory, number | null> = {
    logs: scan?.logs.expired ?? null,
    temporary: scan?.temporary.bytes ?? null,
    history: historyBytes,
    geoCache: scan?.geoCache.estimatedBytes ?? null,
  };
  const selectedBytes = choices.every((key) => estimates[key] !== null)
    ? choices.reduce((sum, key) => sum + (estimates[key] || 0), 0)
    : null;
  const error =
    state.error ||
    quick.error ||
    scanAction.error ||
    cleanup.error ||
    job.error ||
    reclaim.error;
  const current = state.data?.active || job.data;
  const result = current?.kind === "cleanup" ? current.result : undefined;
  const stale =
    !state.data?.scanId ||
    (scan ? Date.now() - scan.scannedAt > 10 * 60000 : true);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">存储与清理</h2>
          <p className="text-xs text-muted-foreground">
            扫描只读；不删除业务配置、累计流量、计费数据和待执行任务。
          </p>
        </div>
        <Button disabled={busy} onClick={() => scanAction.mutate()}>
          {busy ? "任务执行中…" : "扫描占用"}
        </Button>
      </div>
      {state.data?.historyStore?.lastWriteError && (
        <div
          role="alert"
          className="rounded-lg border border-destructive p-3 text-sm text-destructive"
        >
          独立历史库最近一次写入失败，部分探测历史可能缺失；业务配置和当前状态不依赖该历史文件。请检查磁盘空间、权限和面板日志。
        </div>
      )}
      {scan && (
        <p className="text-xs text-muted-foreground">
          最近扫描：{new Date(scan.scannedAt).toLocaleString()} ·
          预览有效期10分钟。{stale && "已过期，请重新扫描。"}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">服务器磁盘</CardTitle>
          </CardHeader>
          <CardContent>
            <strong>
              {quick.data
                ? `${bytes(quick.data.disk.total - quick.data.disk.available)} / ${bytes(quick.data.disk.total)}`
                : quick.isLoading
                  ? "读取中…"
                  : "读取失败"}
            </strong>
            <p className="text-xs text-muted-foreground">
              {quick.data ? `剩余 ${bytes(quick.data.disk.available)}。` : ""}
              容器环境显示挂载文件系统，不一定代表宿主机所有磁盘。
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">面板目录占用</CardTitle>
          </CardHeader>
          <CardContent>
            <strong>{scan ? bytes(scan.projectBytes) : "—"}</strong>
            <p className="text-xs text-muted-foreground">
              {scan
                ? `上次扫描 ${new Date(scan.scannedAt).toLocaleString()}。`
                : "未扫描。"}
              包含子目录，不能与 data 再相加。
              {scan?.footprintIncomplete && "目录统计不完整。"}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">预计可清理</CardTitle>
          </CardHeader>
          <CardContent>
            <strong>
              {scan
                ? `≈ ${bytes((historyBytes || 0) + scan.logs.expired + scan.temporary.bytes + (scan.geoCache.estimatedBytes || 0))}${historyBytes === null || (scan.geoCache.rows > 0 && scan.geoCache.estimatedBytes === null) ? " + 未估算项" : ""}`
                : "—"}
            </strong>
            <p className="text-xs text-muted-foreground">
              {scan
                ? `上次扫描 ${new Date(scan.scannedAt).toLocaleString()}。`
                : "未扫描。"}
              是可删除内容/预计可复用页，不等于立即释放的磁盘空间。
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">
              {split ? "历史库" : "数据库"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <strong>
              {quick.data
                ? quick.data.database.kind === "sqlite"
                  ? bytes(quick.data.database.bytes)
                  : "外部数据库：未分析"
                : quick.isLoading
                  ? "读取中…"
                  : "读取失败"}
            </strong>
            <p className="text-xs text-muted-foreground">
              {quick.data
                ? `引擎：${quick.data.database.kind} · 数据库预写日志 ${bytes(quick.data.database.walBytes)} · 可复用空闲页 ${bytes(quick.data.database.freeBytes)}`
                : "正在读取基础信息"}
            </p>
          </CardContent>
        </Card>
        {split && (
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">业务库</CardTitle>
            </CardHeader>
            <CardContent>
              <strong>
                {quick.data
                  ? quick.data.businessKind === "sqlite"
                    ? bytes(quick.data.businessBytes)
                    : "外部数据库"
                  : "读取中…"}
              </strong>
              <p className="text-xs text-muted-foreground">
                引擎：{quick.data?.businessKind ?? "读取中"}
                {quick.data?.businessJournalBytes != null
                  ? ` · 数据库预写日志 ${bytes(quick.data.businessJournalBytes)}`
                  : ""}
                。保存配置、密钥、计费和当前状态，不参与普通清理和自动压缩。
              </p>
            </CardContent>
          </Card>
        )}
      </div>
      {split && (
        <div className="rounded-lg border p-3 text-xs text-muted-foreground">
          历史数据保留七天；后台每小时分批删除过期数据，然后有界回收历史库空间。数据库正忙或达到预算时，下个周期继续，不能保证刚满七天立即删除或一次释放全部空间。原业务库旧历史不在清理范围。
          {state.data?.automaticReclaim && (
            <p className="mt-1">
              最近自动回收：
              {new Date(state.data.automaticReclaim.at).toLocaleString()} ·{" "}
              {state.data.automaticReclaim.message}
            </p>
          )}
        </div>
      )}
      {current && (
        <div role="status" className="rounded-lg border p-3 text-sm">
          {current.state === "running"
            ? "正在执行"
            : current.state === "failed"
              ? "操作未完成"
              : "操作完成"}
          ：{current.message}
          {current.progress && (
            <div className="mt-2 space-y-1">
              <div className="flex justify-between text-xs">
                <span>
                  {current.progress.detail}
                  {current.progress.estimated && "（估算进度）"}
                </span>
                <span>{current.progress.percent}%</span>
              </div>
              <div
                role="progressbar"
                aria-label={current.kind === "scan" ? "扫描进度" : "清理进度"}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={current.progress.percent}
                className="h-2 overflow-hidden rounded bg-muted"
              >
                <div
                  className="h-full bg-primary transition-all"
                  style={{ width: `${current.progress.percent}%` }}
                />
              </div>
            </div>
          )}
          {current.kind === "cleanup" && current.state === "running" && (
            <span>
              {" "}
              · 已清理 {current.result?.rowsDeleted.toLocaleString() || 0} 条
            </span>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error.message}。操作中断后请重新扫描，不要重复点击。
        </p>
      )}
      {scan?.warnings.map((warning, i) => (
        <p key={i} className="text-xs text-amber-600">
          {warning}
        </p>
      ))}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="text-base">清理项目</CardTitle>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !scan}
            onClick={() => setSelected(["logs", "temporary"])}
          >
            选择安全项
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {categories.map((key) => (
            <label
              key={key}
              className="flex items-start gap-3 rounded-lg border p-3"
            >
              <input
                type="checkbox"
                className="mt-1"
                disabled={busy || !eligible[key] || stale}
                checked={choices.includes(key)}
                onChange={(e) =>
                  setSelected((old) =>
                    e.target.checked
                      ? [...new Set([...old, key])]
                      : old.filter((item) => item !== key),
                  )
                }
              />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap justify-between gap-2 font-medium">
                  <span>{label(key)}</span>
                  <span>
                    {scan
                      ? key === "history"
                        ? `约 ${bytes(historyBytes)} · ${historyRows.toLocaleString()} 条`
                        : key === "geoCache"
                          ? `${scan.geoCache.rows.toLocaleString()} 条 · 约 ${bytes(scan.geoCache.estimatedBytes)}`
                          : bytes(estimates[key])
                      : "—"}
                  </span>
                </span>
                <span className="block text-xs text-muted-foreground">
                  {key === "logs"
                    ? "仅当前实例日志目录，保留最近24小时；无法识别的内容不清理。其他旧目录及升级诊断日志不在本项处理。"
                    : key === "temporary"
                      ? "仅识别新版安装器登记、超过七天且安装进程已退出的私有临时目录。不按压缩包后缀盲删；旧版未登记残留不自动处理。"
                      : key === "history"
                        ? `仅清理${split ? "独立历史库中 " : ""}${scan ? new Date(scan.cutoff * 1000).toLocaleString() : "七天前"} 之前的探测历史。当前健康状态、故障事件和流量计费不清理。`
                        : "只清理已过期、可重新查询的 IP 地理缓存，不清 DNS、DDNS 或转发运行状态。"}
                </span>
              </span>
            </label>
          ))}
          <details className="text-xs">
            <summary className="cursor-pointer">查看历史明细与估算依据</summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr>
                    <th>表</th>
                    <th>当前占用（含索引）</th>
                    <th>七天前记录</th>
                    <th>预计可复用</th>
                  </tr>
                </thead>
                <tbody>
                  {scan?.database.tables.map((t) => (
                    <tr key={t.name}>
                      <td className="break-all py-1 pr-2">{t.name}</td>
                      <td>{bytes(t.bytes)}</td>
                      <td>
                        {t.expiredRows.toLocaleString()} /{" "}
                        {t.rows.toLocaleString()}
                      </td>
                      <td>≈ {bytes(t.estimatedBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p>
              按记录比例估算，已排除可确认的重复索引，实际页释放量可能不同。
            </p>
          </details>
          <div className="sticky bottom-2 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3 shadow-sm sm:static sm:border-0 sm:p-0 sm:shadow-none">
            <span className="text-sm">
              已选 {choices.length} 项 · 预计{" "}
              {selectedBytes === null
                ? "部分项目空间未知"
                : bytes(selectedBytes)}
            </span>
            <Button
              disabled={busy || stale || !choices.length || !state.data?.scanId}
              onClick={() => setConfirm(true)}
            >
              预览并确认清理
            </Button>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">索引健康与数据库空间回收</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p>
            索引重复占用：{scan ? bytes(scan.database.duplicateBytes) : "—"}
            。启动时自动修复完全重复的项目唯一索引，保留唯一性约束；不提供任意删索引入口。
          </p>
          <p className="text-muted-foreground">
            {quick.data?.historySplit
              ? "独立历史库清理后会在安全预算内增量回收空间；遇到活跃读取或预算限制可能无法一次回收完。原业务库不压缩。"
              : "删除记录通常先产生可复用空闲页，文件不会立即缩小。"}
            数据库、数据库预写日志、共享内存文件、备份和程序文件不属于垃圾文件。
          </p>
          <Button
            variant="outline"
            disabled={busy || reclaim.isFetching}
            onClick={() => void reclaim.refetch()}
          >
            检查空间回收条件
          </Button>
          {reclaim.data && (
            <p className="rounded border p-2">
              数据库 {bytes(reclaim.data.databaseBytes)} · 当前可用{" "}
              {bytes(reclaim.data.available)}。{reclaim.data.message}
            </p>
          )}
        </CardContent>
      </Card>
      {result && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">本次清理结果</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            <p>
              删除历史/缓存记录 {result.rowsDeleted.toLocaleString()}{" "}
              条；日志文件减少 {bytes(result.logBytesRemoved)}；临时文件删除{" "}
              {bytes(result.fileBytesRemoved)}。
            </p>
            <p>
              可复用空闲页（不是已释放磁盘空间）：
              {bytes(result.freeBytesBefore)} → {bytes(result.freeBytesAfter)}
              ；磁盘可用：
              {bytes(result.diskAvailableBefore)} →{" "}
              {bytes(result.diskAvailableAfter)}。
            </p>
            {result.historyReclaim && (
              <p>
                历史库主文件：{bytes(result.historyReclaim.fileBytesBefore)} →{" "}
                {bytes(result.historyReclaim.fileBytesAfter)}；数据库预写日志：
                {bytes(result.historyReclaim.journalBytesBefore)} →{" "}
                {bytes(result.historyReclaim.journalBytesAfter)}。
                {result.historyReclaim.deferredReason}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              并发写入可能影响磁盘变化；失败时已完成批次仍然有效，请重新扫描。
            </p>
            {result.errors.map((e, i) => (
              <p className="text-destructive" key={i}>
                {e}
              </p>
            ))}
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">最近清理记录</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          {!state.data?.history.length && (
            <p className="text-muted-foreground">暂无记录</p>
          )}
          {state.data?.history.map((record) => (
            <details key={record.id} className="rounded border p-2">
              <summary>
                {new Date(record.startedAt).toLocaleString()} ·{" "}
                {record.state === "success"
                  ? "完成"
                  : record.state === "running"
                    ? "执行中"
                    : "未完成"}
              </summary>
              <p>{record.message}</p>
              {record.result && (
                <p>
                  删除 {record.result.rowsDeleted.toLocaleString()}{" "}
                  条；文件/日志{" "}
                  {bytes(
                    record.result.fileBytesRemoved +
                      record.result.logBytesRemoved,
                  )}
                </p>
              )}
            </details>
          ))}
        </CardContent>
      </Card>
      <Dialog
        open={confirm}
        onOpenChange={(open) => {
          setConfirm(open);
          if (!open) setAcknowledged(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认清理非业务数据</DialogTitle>
            <DialogDescription>
              只执行以下固定范围，不清理配置、累计流量或计费。该操作不可撤销；数据库清理不保证立即释放磁盘空间。
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-2 text-sm">
            {choices.map((key) => (
              <li key={key}>
                {label(key)}：{bytes(estimates[key])}
              </li>
            ))}
          </ul>
          {choices.includes("history") && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
              />
              <span>
                我理解{" "}
                {scan ? new Date(scan.cutoff * 1000).toLocaleString() : ""}{" "}
                以前的探测历史将无法查询。
              </span>
            </label>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={
                busy ||
                !state.data?.scanId ||
                stale ||
                (choices.includes("history") && !acknowledged)
              }
              onClick={() => {
                if (state.data?.scanId)
                  cleanup.mutate({
                    scanId: state.data.scanId,
                    categories: choices,
                    confirmed: true,
                  });
              }}
            >
              确认清理
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
