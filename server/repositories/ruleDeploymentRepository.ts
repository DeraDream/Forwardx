import { isIP } from "node:net";
import { logExtraChainEvent } from "../forwardChainExtraLog";
import { and, asc, desc, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { forwardRuleDeployments as runs, forwardRuleDeploymentTasks as tasks, hosts } from "../../drizzle/schema";
import {
  RULE_DEPLOYMENT_RETENTION_DAYS,
  type RuleDeployment,
  type RuleDeploymentEndpoint,
  type RuleDeploymentStep,
  type RuleDeploymentTaskKind,
} from "../../shared/ruleDeployment";
import { normalizeAgentStatusIssuedAt } from "../agentStatusOrdering";
import { latestConfigRevision, hashConfig } from "../configAudit";
import { executeRaw, getDb, insertAndGetId, rawAffectedRows, withDatabaseTransaction } from "../dbRuntime";
import { quoteIdentifier as q } from "../dbCompat";
import { withKeyedTaskLock } from "../keyedTaskLock";
import { parseAgentExecutionResult } from "./agentExecutionEventRepository";
import { isPortUsedOnHost } from "./tunnelRepository";

const MAX_ATTEMPTS = 8;
const MAX_SENDS_PER_ATTEMPT = 8;
const MAX_RESULTS_PER_ATTEMPT = 4;

type Listener = Record<string, any>;
type Plan = { endpoint: RuleDeploymentEndpoint; previous: RuleDeploymentEndpoint | null; desiredSignature: string };
type PlannedTask = Plan & { sourceId: number; hostId: number; kind: RuleDeploymentTaskKind };
type AttemptResult = RuleDeploymentStep & { kind: "succeeded" | "failed" | "skipped" };
type Attempt = { issuedAt: number; sends: RuleDeploymentStep[]; results: AttemptResult[] };
type Progress = { attempts: Attempt[]; earlierStepsOmitted?: boolean; verified?: RuleDeploymentStep; reservation?: RuleDeploymentStep };
type TaskRow = { id: number; deploymentId: number; sourceId: number; hostId: number; kind: RuleDeploymentTaskKind; planJson: string; progressJson: string; settled: boolean };
type Candidate = TaskRow & { savedAt: number; revision: number; supersededAt: number | null };

type RuleAction = {
  ruleId?: unknown; tunnelId?: unknown; statusType?: unknown; op?: unknown; issuedAt?: unknown;
  sourcePort?: unknown; targetIp?: unknown; targetPort?: unknown; protocol?: unknown; forwardType?: unknown;
};

const cutoff = (now: number) => now - RULE_DEPLOYMENT_RETENTION_DAYS * 86_400_000;
const bool = (value: unknown) => value === true || value === 1 || value === "1";
const numberId = (value: unknown) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const port = (value: unknown) => numberId(value) <= 65535 ? numberId(value) : 0;
const protocol = (value: unknown) => /^(tcp|udp|both)$/i.test(String(value ?? "")) ? String(value).toLowerCase() : "";
let stepOrder = 0;
export function nextRuleDeploymentStepOrder() { return ++stepOrder; }

export function withRuleDeploymentDelivery<T>(hostId: number, work: () => Promise<T>) {
  return withKeyedTaskLock(`rule-deployment-delivery:${hostId}`, work);
}

function safeAddress(value: unknown) {
  const address = String(value ?? "").trim().replace(/^\[(.*)\]$/, "$1");
  return address.length <= 253 && (isIP(address) || /^[a-zA-Z0-9._-]+$/.test(address)) ? address : "";
}
function safeTool(value: unknown) {
  const tool = String(value ?? "").trim().toLowerCase();
  return /^[a-z0-9-]{1,32}$/.test(tool) ? tool : "";
}
function endpointFor(value: RuleAction): RuleDeploymentEndpoint {
  return { sourcePort: port(value.sourcePort), targetIp: safeAddress(value.targetIp), targetPort: port(value.targetPort),
    protocol: protocol(value.protocol), forwardType: safeTool(value.forwardType) };
}

// Exclude status/metadata and use the configured next hop before DNS expansion.
function listenerSignature(rule: Listener) {
  return hashConfig({
    ...endpointFor({ ...rule, targetIp: rule._originalTargetIp ?? rule.targetIp }),
    enabled: bool(rule.isEnabled), pendingDelete: bool(rule.pendingDelete),
    groupId: numberId(rule.forwardGroupId), parentId: numberId(rule.forwardGroupRuleId),
    proxyProtocolReceive: bool(rule.proxyProtocolReceive), proxyProtocolSend: bool(rule.proxyProtocolSend),
    proxyProtocolVersion: Number(rule.proxyProtocolVersion || 1), tcpFastOpen: bool(rule.tcpFastOpen),
    zeroCopy: bool(rule.zeroCopy), udpOverTcp: bool(rule.udpOverTcp), udpOverTcpPort: port(rule.udpOverTcpPort),
  });
}

export function planRuleDeployment(previous: readonly Listener[], current: readonly Listener[]): PlannedTask[] {
  const liveBefore = previous.filter(rule => !bool(rule.pendingDelete));
  const before = new Map(liveBefore.map(rule => [Number(rule.id), rule]));
  const beforeByHost = new Map(liveBefore.map(rule => [Number(rule.hostId), rule]));
  const result: PlannedTask[] = [];
  for (const rule of current) {
    const sourceId = numberId(rule.id), hostId = numberId(rule.hostId);
    const endpoint = endpointFor(rule);
    if (!sourceId || !hostId || !endpoint.sourcePort || !endpoint.protocol) continue;
    const old = before.get(sourceId);
    const desiredSignature = listenerSignature(rule);
    if (bool(rule.pendingDelete)) {
      if (old) result.push({ sourceId, hostId, kind: "retire", endpoint, previous: null, desiredSignature });
      continue;
    }
    if (!bool(rule.isEnabled)) continue;
    const priorHop = old ?? beforeByHost.get(hostId);
    const kind = old && listenerSignature(old) === desiredSignature ? "retain" : priorHop ? "reapply" : "add";
    result.push({ sourceId, hostId, kind, endpoint, previous: priorHop && kind !== "retain" ? endpointFor(priorHop) : null, desiredSignature });
  }
  const rank = { retire: 0, reapply: 1, add: 1, retain: 2 };
  return result.sort((a, b) => rank[a.kind] - rank[b.kind] || a.hostId - b.hostId || a.sourceId - b.sourceId);
}

/** Called within the same transaction as the rule edit, after rebuilding its child rows. */
export async function createRuleDeployment(
  ruleId: number,
  userId: number,
  startedAt: number,
  previous: readonly Listener[],
  current: readonly Listener[],
) {
  const db = await getDb();
  const revision = await latestConfigRevision();
  const savedAt = Date.now();
  const newTasks = planRuleDeployment(previous, current);
  await db.update(runs).set({ supersededAt: savedAt }).where(and(eq(runs.ruleId, ruleId), eq(runs.userId, userId), isNull(runs.supersededAt)));
  const deploymentId = await insertAndGetId("forward_rule_deployments", { ruleId, userId, startedAt, savedAt, revision });
  if (!deploymentId) throw new Error("无法记录转发规则变更任务");
  // Stay below SQLite's parameter limit even for very large chains.
  for (let offset = 0; offset < newTasks.length; offset += 200) {
    await db.insert(tasks).values(newTasks.slice(offset, offset + 200).map(({ sourceId, hostId, kind, ...plan }) => ({
      deploymentId, sourceId, hostId, kind, planJson: JSON.stringify(plan), progressJson: JSON.stringify({ attempts: [] }), settled: kind === "retain",
    })));
  }
  return deploymentId;
}

function operationOf(kind: RuleDeploymentTaskKind) {
  return kind === "retire" ? "remove" : kind === "retain" ? null : "apply";
}
function parseProgress(row: TaskRow): Progress {
  return JSON.parse(row.progressJson) as Progress;
}
function parsePlan(row: TaskRow): Plan {
  return JSON.parse(row.planJson) as Plan;
}
const taskWithRun = {
  id: tasks.id, deploymentId: tasks.deploymentId, sourceId: tasks.sourceId, hostId: tasks.hostId,
  kind: tasks.kind, planJson: tasks.planJson, progressJson: tasks.progressJson, settled: tasks.settled,
  savedAt: runs.savedAt, revision: runs.revision, supersededAt: runs.supersededAt,
};

async function hostTasks(hostId: number, sourceIds: number[], now: number, activeOnly: boolean, includeSettled = false): Promise<Candidate[]> {
  if (!sourceIds.length) return [];
  const db = await getDb();
  const results: Candidate[] = [];
  for (let index = 0; index < sourceIds.length; index += 200) {
    results.push(...await db.select(taskWithRun).from(tasks).innerJoin(runs, eq(runs.id, tasks.deploymentId)).where(and(
      eq(tasks.hostId, hostId), inArray(tasks.sourceId, sourceIds.slice(index, index + 200)),
      includeSettled ? undefined : eq(tasks.settled, false), gte(runs.savedAt, cutoff(now)),
      activeOnly ? or(isNull(runs.supersededAt), eq(tasks.kind, "retire")) : undefined,
    )).orderBy(desc(tasks.deploymentId), asc(tasks.id)));
  }
  return results;
}

export async function getRuleDeploymentDispatchGeneration(hostId: number, sourceIds: number[], now = Date.now()) {
  if (!sourceIds.length) return 0;
  const db = await getDb();
  let latest = 0;
  for (let offset = 0; offset < sourceIds.length; offset += 200) {
    const rows = await db.select({ id: tasks.deploymentId }).from(tasks).innerJoin(runs, eq(runs.id, tasks.deploymentId)).where(and(
      eq(tasks.hostId, hostId), inArray(tasks.sourceId, sourceIds.slice(offset, offset + 200)), gte(runs.savedAt, cutoff(now)),
      or(isNull(runs.supersededAt), and(eq(tasks.kind, "retire"), eq(tasks.settled, false))),
    )).orderBy(desc(tasks.deploymentId)).limit(1);
    latest = Math.max(latest, Number(rows[0]?.id || 0));
  }
  return latest;
}

async function updateTask(
  id: number,
  patch: (progress: Progress, current: Candidate) => boolean | undefined,
) {
  return withKeyedTaskLock(`rule-deployment-task:${id}`, async () => {
    const db = await getDb();
    const [row]: Candidate[] = await db.select(taskWithRun).from(tasks).innerJoin(runs, eq(runs.id, tasks.deploymentId))
      .where(and(eq(tasks.id, id), eq(tasks.settled, false))).limit(1);
    if (!row) return;
    const progress = parseProgress(row);
    const settled = patch(progress, row);
    if (settled === undefined) return;
    await db.update(tasks).set({ progressJson: JSON.stringify(progress), settled }).where(eq(tasks.id, id));
  });
}

export async function isEarlierRuleDeploymentApply(hostId: number, rule: Listener, issuedAtValue: unknown, now = Date.now()) {
  const issuedAt = normalizeAgentStatusIssuedAt(issuedAtValue, now);
  if (!issuedAt || !bool(rule.isEnabled) || bool(rule.pendingDelete)) return false;
  // In particular, the Agent protocol does not report target IP. Protect a
  // newer target-IP edit even before the next action has reached this Agent.
  const candidates = await hostTasks(hostId, [Number(rule.id)], now, false, true);
  const active = candidates.find(task => task.supersededAt == null && operationOf(task.kind) === "apply"
    && parsePlan(task).desiredSignature === listenerSignature(rule));
  if (!active) return false;
  return candidates.some(task => task.deploymentId < active.deploymentId && operationOf(task.kind) === "apply"
    && parseProgress(task).attempts.some(attempt => attempt.issuedAt === issuedAt))
    || issuedAt <= Number(active.savedAt);
}

function matchesReportedEndpoint(endpoint: RuleDeploymentEndpoint | undefined, payload: Record<string, any>) {
  return !!endpoint && endpoint.sourcePort === port(payload.sourcePort) && endpoint.protocol === protocol(payload.protocol)
    && endpoint.targetPort === port(payload.targetPort) && (!payload.forwardType || endpoint.forwardType === safeTool(payload.forwardType))
    && (!payload.targetIp || endpoint.targetIp === safeAddress(payload.targetIp));
}

function matchesDispatch(task: Candidate, plan: Plan, action: RuleAction, rule: Listener | undefined, revision: number, now: number) {
  if (!rule || (task.supersededAt != null && task.kind !== "retire") || revision < Number(task.revision)) return false;
  if (normalizeAgentStatusIssuedAt(action.issuedAt, now) < Number(task.savedAt)) return false;
  if (operationOf(task.kind) !== action.op || plan.endpoint.sourcePort !== port(action.sourcePort)
    || plan.endpoint.protocol !== protocol(action.protocol)) return false;
  if (action.op === "apply" && plan.endpoint.targetPort !== port(action.targetPort)) return false;
  return plan.desiredSignature === listenerSignature(rule);
}

/** Record the panel's send, not the Agent's receipt. The caller holds the delivery lock. */
export async function recordRuleDeploymentDispatch(
  hostId: number,
  actions: readonly RuleAction[],
  byRuleId: ReadonlyMap<number, Listener>,
  revision: number,
  now: number,
) {
  const bySource = new Map<number, RuleAction[]>();
  for (const action of actions) {
    const id = numberId(action.ruleId);
    if (!id || !byRuleId.has(id) || numberId(action.tunnelId) || action.statusType !== "rule"
      || (action.op !== "apply" && action.op !== "remove")) continue;
    const list = bySource.get(id) || [];
    list.push(action);
    bySource.set(id, list);
  }
  const orderByAction = new Map(actions.map(action => [action, nextRuleDeploymentStepOrder()]));
  const candidates = await hostTasks(hostId, [...bySource.keys()], now, true);
  for (const candidate of candidates) {
    const plan = parsePlan(candidate);
    const rule = byRuleId.get(candidate.sourceId);
    const action = bySource.get(candidate.sourceId)?.find(item => matchesDispatch(candidate, plan, item, rule, revision, now));
    if (!action) continue;
    const issuedAt = Number(action.issuedAt);
    let firstSend = false;
    await updateTask(candidate.id, (progress, row) => {
      if (row.supersededAt != null && row.kind !== "retire") return;
      const existing = progress.attempts.find(item => item.issuedAt === issuedAt);
      const send: RuleDeploymentStep = { kind: existing ? "resend" : "dispatch", at: now, order: orderByAction.get(action)!, endpoint: endpointFor(action) };
      if (existing) {
        existing.sends.push(send);
        if (existing.sends.length > MAX_SENDS_PER_ATTEMPT) {
          existing.sends.splice(1, 1); // Keep the original dispatch for correlation.
          progress.earlierStepsOmitted = true;
        }
      } else {
        firstSend = true;
        progress.attempts.push({ issuedAt, sends: [send], results: [] });
      }
      if (progress.attempts.length > MAX_ATTEMPTS) {
        progress.attempts.shift();
        progress.earlierStepsOmitted = true;
      }
      return false;
    });
    if (firstSend) logExtraChainEvent("info", "agent_send", { deploymentId: candidate.deploymentId, hostId, listenerId: candidate.sourceId, operation: String(action.op), issuedAt });
  }
}

export async function recordRuleDeploymentResult(input: {
  hostId: number;
  payload: Record<string, any>;
  releasedReservation?: boolean;
  ignoredForRuntime?: boolean;
  now?: number;
  order?: number;
}) {
  const { hostId, payload, now = Date.now() } = input;
  const order = input.order ?? nextRuleDeploymentStepOrder();
  const sourceId = numberId(payload.ruleId);
  const issuedAt = normalizeAgentStatusIssuedAt(payload.issuedAt, now);
  const sourcePort = port(payload.sourcePort);
  if (!sourceId || !sourcePort || !issuedAt || numberId(payload.tunnelId)
    || (payload.statusType && payload.statusType !== "rule")) return;
  const action = parseAgentExecutionResult(payload);
  if (!action) return;
  if (action.outcome !== "failed" && (action.operation === "apply" ? payload.isRunning !== true : payload.isRunning !== false)) return;
  const candidates = await hostTasks(hostId, [sourceId], now, false);
  for (const candidate of candidates) {
    if (operationOf(candidate.kind) !== action.operation) continue;
    const sent = parseProgress(candidate).attempts.find(attempt => attempt.issuedAt === issuedAt)?.sends[0]?.endpoint;
    // Do not infer an operation's identity from the last heartbeat/host ACK.
    if (!sent || !matchesReportedEndpoint(sent, payload)) continue;
    const reservation = candidate.kind === "retire" && input.releasedReservation && action.outcome !== "failed"
      ? await reservationStep(hostId, sent, action.outcome === "skipped") : undefined;
    let recorded = false;
    await updateTask(candidate.id, progress => {
      const attempt = progress.attempts.find(item => item.issuedAt === issuedAt);
      if (!attempt) return;
      const adopted = action.operation === "apply" && action.outcome === "succeeded"
        && String(payload.message || "").trim() === "local runtime already matches desired state";
      const reason = adopted ? "Agent 沿用已匹配的本机状态，未报告重新执行" : action.detail
        ?? (action.outcome === "failed" ? "失败原因未能安全归类，未保存原文" : undefined);
      const detail = [reason, input.ignoredForRuntime ? "迟到回报，未修改当前运行状态" : undefined].filter(Boolean).join("；") || undefined;
      if (attempt.results.some(item => item.kind === action.outcome
        && (item.detail || "").replace(/；?迟到回报，未修改当前运行状态$/, "") === (reason || ""))) return;
      recorded = true;
      attempt.results.push({ kind: action.outcome, detail, at: now, order, endpoint: sent });
      if (attempt.results.length > MAX_RESULTS_PER_ATTEMPT) {
        attempt.results.shift();
        progress.earlierStepsOmitted = true;
      }
      if (reservation) progress.reservation = reservation;
      if (candidate.kind === "retire") return !!reservation;
      return action.outcome !== "failed" && progress.attempts.at(-1) === attempt;
    });
    if (recorded) logExtraChainEvent(action.outcome === "failed" ? "warn" : "info", "agent_result", {
      deploymentId: candidate.deploymentId, hostId, listenerId: candidate.sourceId, operation: action.operation,
      outcome: action.outcome, issuedAt, ignoredForRuntime: !!input.ignoredForRuntime, releasedReservation: !!reservation,
    });
    return;
  }
}

async function reservationStep(hostId: number, endpoint: RuleDeploymentEndpoint, takenOver: boolean): Promise<RuleDeploymentStep> {
  const occupied = takenOver || await isPortUsedOnHost(hostId, endpoint.sourcePort, undefined, endpoint.protocol);
  return {
    kind: occupied ? "reassigned" : "released", at: Date.now(), order: nextRuleDeploymentStepOrder(),
    detail: occupied && !takenOver ? "面板仍有其他资源占用该端口" : undefined,
  };
}

/** Report what reconciliation observed, never manufacture a remove/apply execution ACK. */
export async function recordRuleDeploymentSnapshotCleanup(input: {
  hostId: number; rule: Listener; observedAt: number; revision: number; occupied: boolean;
}) {
  const { hostId, rule, observedAt, revision, occupied } = input;
  const id = numberId(rule.id);
  if (!id) return;
  for (const task of await hostTasks(hostId, [id], observedAt, true)) {
    const plan = parsePlan(task);
    if (task.kind !== "retire" || Number(task.revision) > revision || Number(task.savedAt) > observedAt
      || plan.desiredSignature !== listenerSignature(rule)) continue;
    const verified: RuleDeploymentStep = { kind: "snapshot", at: Date.now(), order: nextRuleDeploymentStepOrder(),
      detail: occupied ? "Agent 快照中同端口已有其他监听记录；未收到旧规则清理回报"
        : "Agent 运行快照未见旧规则及端口；不是清理执行回报" };
    // The caller has actually dropped the pending-delete row. A local state
    // entry alone does not prove the replacement is ready or reachable.
    const reservation = await reservationStep(hostId, plan.endpoint, occupied);
    if (occupied) reservation.detail = "Agent 快照中同端口已有其他监听记录";
    await updateTask(task.id, progress => {
      progress.verified = verified;
      progress.reservation = reservation;
      return true;
    });
  }
}

export async function getRuleDeployment(ruleId: number, userId: number, id?: number, now = Date.now()): Promise<RuleDeployment | null> {
  const db = await getDb();
  const [run] = await db.select().from(runs).where(and(eq(runs.ruleId, ruleId), eq(runs.userId, userId),
    gte(runs.savedAt, cutoff(now)), id !== undefined ? eq(runs.id, id) : undefined)).orderBy(desc(runs.id)).limit(1);
  if (!run) return null;
  const rows: Array<TaskRow & { hostName: string | null }> = await db.select({
    id: tasks.id, deploymentId: tasks.deploymentId, hostId: tasks.hostId, sourceId: tasks.sourceId, kind: tasks.kind,
    planJson: tasks.planJson, progressJson: tasks.progressJson, settled: tasks.settled, hostName: hosts.name,
  }).from(tasks).leftJoin(hosts, eq(hosts.id, tasks.hostId)).where(eq(tasks.deploymentId, Number(run.id))).orderBy(asc(tasks.id));
  return {
    id: Number(run.id), startedAt: Number(run.startedAt), savedAt: Number(run.savedAt), supersededAt: Number(run.supersededAt) || null,
    tasks: rows.map(row => {
      const plan = parsePlan(row);
      const progress = parseProgress(row);
      const attempt = progress.attempts.at(-1);
      const result = attempt?.results.at(-1)?.kind;
      const state = row.kind === "retain" ? "retained" : progress.verified ? "snapshot"
        : row.kind === "retire" && !progress.reservation && (result === "succeeded" || result === "skipped") ? "awaiting_release"
          : result ?? (attempt ? "dispatched" : "queued");
      const steps = progress.attempts.flatMap(item => [...item.sends, ...item.results]);
      if (progress.verified) steps.push(progress.verified);
      if (progress.reservation) steps.push(progress.reservation);
      steps.sort((a, b) => a.at - b.at || a.order - b.order);
      const hostName = String(row.hostName || "").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 128) || `主机 #${row.hostId}`;
      return { id: row.id, sourceId: row.sourceId, hostId: row.hostId, hostName, kind: row.kind, endpoint: plan.endpoint,
        previous: plan.previous, state, steps, earlierStepsOmitted: !!progress.earlierStepsOmitted };
    }),
  };
}

export async function cleanOldRuleDeployments(now = Date.now()) {
  return withDatabaseTransaction(async () => {
    const runTable = q("forward_rule_deployments");
    const redirects = q("forward_rule_traffic_redirects");
    await executeRaw(`DELETE FROM ${redirects} WHERE NOT EXISTS (SELECT 1 FROM ${q("forward_rules")} WHERE ${q("forward_rules")}.${q("id")} = ${redirects}.${q("parentRuleId")})`);
    await executeRaw(`DELETE FROM ${q("forward_rule_deployment_tasks")} WHERE ${q("deploymentId")} IN (SELECT ${q("id")} FROM ${runTable} WHERE ${q("savedAt")} < ?)`, [cutoff(now)]);
    return rawAffectedRows(await executeRaw(`DELETE FROM ${runTable} WHERE ${q("savedAt")} < ?`, [cutoff(now)]));
  });
}
