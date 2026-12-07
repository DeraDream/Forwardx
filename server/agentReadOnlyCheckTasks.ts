import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { pushAgentReadOnlyCheck } from "./agentEvents";
import { requestExternalForwardPortCheck } from "./externalForwardPorts";
import {
  READ_ONLY_CHECK_LINES,
  type ReadOnlyCheckPreset,
  type ReadOnlyCheckResult,
  type ReadOnlyCheckSource,
} from "../shared/agentReadOnlyChecks";

export type ReadOnlyRuleCheck = {
  id: number;
  port: number;
  protocol: "tcp" | "udp" | "both";
  forwardType: "iptables" | "nftables" | "realm" | "socat" | "gost" | "nginx";
  enabled: boolean;
  targetIp: string;
  targetPort: number;
};

export type ReadOnlyCheckTask = {
  taskId: string;
  expiresAt: number;
} & (
  { preset: "verify_rule" | "port_conflict"; rule: ReadOnlyRuleCheck }
  | { preset: "service_status" | "service_errors"; service: { id: number; port: number; protocol: "ss" | "hy2"; enabled: boolean } }
);

const MAX_TASKS = 256;
const RUN_TTL_MS = 25_000;
const FINISHED_TTL_MS = 10 * 60_000;
const REPORT_LINE_LIMIT = 16;

type CheckJob = {
  hostId: number;
  operatorUserId: number;
  expiresAt: number;
  finishedAt: number | null;
  lastSequence: number;
  result: ReadOnlyCheckResult;
};

const jobs = new Map<string, CheckJob>();

function active(job: CheckJob) {
  return job.finishedAt === null;
}

function finish(job: CheckJob, status: ReadOnlyCheckResult["status"], lines: string[], observedAt: string | null, now = Date.now()) {
  job.result = { ...job.result, status, lines, observedAt };
  job.finishedAt = now;
}

function prune(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (active(job) && now >= job.expiresAt) finish(job, "timeout", [...job.result.lines, "未在限定时间内收到最终回报。"], job.result.observedAt, now);
    if (job.finishedAt !== null && now - job.finishedAt >= FINISHED_TTL_MS) jobs.delete(id);
  }
}

function createJob(input: { hostId: number; hostName: string; resourceLabel: string; userId: number }, preset: ReadOnlyCheckPreset, source: ReadOnlyCheckSource) {
  const now = Date.now();
  prune(now);
  if (Array.from(jobs.values()).some(job => job.hostId === input.hostId && active(job))) {
    throw new TRPCError({ code: "CONFLICT", message: "这台主机已有检查正在执行，请稍后再试。" });
  }
  if (jobs.size >= MAX_TASKS) {
    const expiredFirst = Array.from(jobs.entries()).find(([, job]) => !active(job));
    if (expiredFirst) jobs.delete(expiredFirst[0]);
    else throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "当前检查任务较多，请稍后再试。" });
  }
  const id = randomUUID();
  const job: CheckJob = {
    hostId: input.hostId,
    operatorUserId: input.userId,
    expiresAt: now + RUN_TTL_MS,
    finishedAt: null,
    lastSequence: 0,
    result: { id, preset, hostName: input.hostName, resourceLabel: input.resourceLabel, source, status: "pending", observedAt: null, lines: [] },
  };
  jobs.set(id, job);
  return job;
}

type CheckJobInput = Parameters<typeof createJob>[0];
type LiveCheck = Omit<Extract<ReadOnlyCheckTask, { rule: ReadOnlyRuleCheck }>, "taskId" | "expiresAt">
  | Omit<Extract<ReadOnlyCheckTask, { service: unknown }>, "taskId" | "expiresAt">;

export function startStandardReadOnlyCheck(input: CheckJobInput, check: LiveCheck) {
  const job = createJob(input, check.preset, "standard");
  const task = { ...check, taskId: job.result.id, expiresAt: job.expiresAt } as ReadOnlyCheckTask;
  if (!pushAgentReadOnlyCheck(input.hostId, task)) {
    finish(job, "error", ["Agent 没有可用的实时通道，检查没有下发，也不会在重连后补跑。"], null);
  }
  return job.result;
}

export function startLightweightConflictCheck(input: CheckJobInput, rule: ReadOnlyRuleCheck) {
  const job = createJob(input, "port_conflict", "lightweight");
  job.result = { ...job.result, lines: ["等待轻量 Agent 回报外部 DNAT 检查；不检查本机进程监听。"] };
  void requestExternalForwardPortCheck(input.hostId, rule.port, rule.protocol).then(result => {
    if (!active(job)) return;
    if (!result) finish(job, "success", [...job.result.lines, READ_ONLY_CHECK_LINES.no_external_dnat], new Date().toISOString());
    else if (result.startsWith("端口已被节点上的外部转发占用：")) finish(job, "warning", [...job.result.lines, READ_ONLY_CHECK_LINES.external_dnat], new Date().toISOString());
    else finish(job, "error", [...job.result.lines, "未能完成外部 DNAT 检查（检查失败、超时或实时通道不可用）。"], null);
  }).catch(() => {
    if (active(job)) finish(job, "error", [...job.result.lines, "外部 DNAT 检查失败。"], null);
  });
  return job.result;
}

export const readOnlyCheckReportSchema = z.object({
  taskId: z.string().uuid(),
  sequence: z.number().int().min(1).max(32),
  status: z.enum(["running", "success", "warning", "error", "timeout"]),
  lines: z.array(z.object({ code: z.string().max(32), value: z.number().int().min(0).max(2_147_483_647).optional() })).min(1).max(REPORT_LINE_LIMIT),
});

export function receiveReadOnlyCheckReport(hostId: number, payload: unknown) {
  const parsed = readOnlyCheckReportSchema.safeParse(payload);
  if (!parsed.success) return false;
  const report = parsed.data;
  const now = Date.now();
  prune(now);
  const job = jobs.get(report.taskId);
  if (!job || job.hostId !== hostId || job.result.source !== "standard") return false;
  if (!active(job) || report.sequence <= job.lastSequence) return true;
  const lines: string[] = [];
  for (const { code, value } of report.lines) {
    if (!Object.hasOwn(READ_ONLY_CHECK_LINES, code)) return false;
    const numeric = code === "local_target_port" || code === "service_pid" || code === "service_restarts";
    if (numeric !== (value !== undefined)) return false;
    lines.push(READ_ONLY_CHECK_LINES[code as keyof typeof READ_ONLY_CHECK_LINES] + (value === undefined ? "" : value));
  }
  job.lastSequence = report.sequence;
  const observedAt = new Date(now).toISOString();
  if (report.status === "running") job.result = { ...job.result, status: "running", lines, observedAt };
  else finish(job, report.status, lines, observedAt, now);
  return true;
}

export function getReadOnlyCheckResult(taskId: string, operatorUserId: number) {
  prune();
  const job = jobs.get(taskId);
  return job?.operatorUserId === operatorUserId ? job.result : null;
}
