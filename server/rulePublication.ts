import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { getLandingGroup } from "./repositories/landingGroupRepository";
import * as db from "./db";
import { getAllSettings, getSetting, setSetting } from "./repositories/settingsRepository";
import { requestSublinkPublication, SublinkSSIdentityConflict, SublinkSSAdoptionRequired, SublinkSSAdoptionChanged } from "./sublinkService";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { rulePublicationSchema, publicationAdoptionSchema, type PublicationAdoption, type RulePublicationInput, type PublicationTarget } from "../shared/rulePublication";
import { resolveForwardChainRange } from "../shared/forwardChainRange";

const PREFIX = "rulePublication:v1:";
export type PublicationRecord = RulePublicationInput & { ruleId: number; bindingId: string; ruleCreatedAt: string; membershipsPending: boolean; status: "pending" | "synced" | "error"; detachPending?: boolean; nodeId?: number; error?: string; conflictNodeIds?: number[]; adoptionRequired?: PublicationAdoption; awaitingAdoption?: boolean };
export type PublicationNodeState = { nodeId: number; name: string; subscriptionKeys: string[] } | null;
const publicationMetadataSchema = z.object({ ruleId: z.number().int().positive(), bindingId: z.string().uuid(), ruleCreatedAt: z.string(), membershipsPending: z.boolean(), status: z.enum(["pending", "synced", "error"]), detachPending: z.boolean().optional(), nodeId: z.number().int().positive().optional(), error: z.string().optional(), conflictNodeIds: z.array(z.number().int().positive()).max(20).optional(), adoptionRequired: publicationAdoptionSchema.optional(), awaitingAdoption:z.boolean().optional() });
function parsePublicationRecord(text: string): PublicationRecord {
  const value = JSON.parse(text);
  return { ...rulePublicationSchema.parse(value), ...publicationMetadataSchema.parse(value) };
}

export function publicationRuleIdentity(value: unknown): string {
  if (value instanceof Date) return String(value.getTime());
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) {
    const number = Number(value);
    return String(number < 100_000_000_000 ? number * 1000 : number);
  }
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? String(parsed) : String(value ?? "");
}

export function publicationEntryHost(host: any): string {
  const manual = String(host?.entryIp || "").trim();
  if (manual && !isIP(manual)) return manual;
  return String((host?.ddnsEnabled && host?.ddnsDomain) || manual || host?.ipv4 || host?.ipv6 || host?.ip || "").trim();
}

export function buildPublishedSsUri(service: any, entry: string, port: number, name: string): string {
  if (!entry || /[\s/?#@]/.test(entry) || (!isIP(entry) && !/^[a-z0-9_.-]+$/i.test(entry))) throw new Error("转发入口地址不可用");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("转发入口监听端口尚未确定");
  if (service?.protocol === "hy2") throw new Error("Hysteria2 暂不支持通过 SS 规则自动发布，请手动添加 HY2 节点");
  if (!service?.method || !service?.password) throw new Error("最终落地 SS 配置不完整");
  const authority = isIP(entry) === 6 ? `[${entry}]` : entry;
  const auth = Buffer.from(`${service.method}:${service.password}`, "utf8").toString("base64url");
  return `ss://${auth}@${authority}:${port}#${encodeURIComponent(name)}`;
}

async function finalService(rule: any, visited = new Set<number>()): Promise<any> {
  if (!rule || rule.pendingDelete) throw new Error("关联转发不存在或正在删除");
  const id = Number(rule.id || 0);
  if (id && visited.has(id)) throw new Error("关联转发存在循环引用");
  if (id) visited.add(id);
  if (rule.targetLandingServiceId) {
    const landingGroup = rule.targetLandingGroupId ? await getLandingGroup(Number(rule.targetLandingGroupId)) : null;
    const service = await db.getLandingServiceById(Number(landingGroup?.activeServiceId || rule.targetLandingServiceId), true) as any;
    if (!service || service.isFullChainManaged || service.status === "removing") throw new Error("最终落地 SS 不可用");
    return { ...service, publicationUpstreamDisabled: rule.isEnabled === false || rule.isEnabled === 0 };
  }
  if (rule.targetRuleId) {
    const service = await finalService(await db.getForwardRuleById(Number(rule.targetRuleId)), visited);
    return { ...service, publicationUpstreamDisabled: service.publicationUpstreamDisabled || rule.isEnabled === false || rule.isEnabled === 0 };
  }
  throw new Error("当前转发尚未关联可生成 SS 的最终落地服务");
}

export async function resolvePublicationMaterial(rule: any, nameOverride = "", preview = false) {
  let group: any = null;
  let entryGroup: any = null;
  let hostId = Number(rule.hostId || 0);
  let kind: "port" | "chain" = "port";
  if (rule.tunnelId) throw new Error("订阅发布当前仅支持端口转发和转发链");
  if (rule.forwardGroupId) {
    group = await db.getForwardGroupById(Number(rule.forwardGroupId)) as any;
    if (!group || !["port", "chain"].includes(String(group.groupMode))) throw new Error("当前转发类型不支持订阅发布");
    kind = group.groupMode;
    const path = kind === "chain" && (rule.chainStartMemberId || rule.chainEndMemberId) ? resolveForwardChainRange(group, rule) : null;
    if (path?.error) throw new Error(path.error);
    const entryGroupId = path?.entryGroupId ?? Number(group.entryGroupId || 0);
    if (entryGroupId) entryGroup = await db.getForwardGroupById(entryGroupId);
    const entrance = (entryGroup?.members || path?.members || group.members)?.find((m: any) => m.isEnabled !== false && m.isEnabled !== 0 && Number(m.hostId) > 0);
    if (path && (!entrance || (entryGroupId && !entryGroup))) throw new Error("转发入口地址不可用");
    hostId = Number(entrance?.hostId || hostId);
  }
  const host = await db.getHostById(hostId);
  const entry = String(entryGroup?.domain || publicationEntryHost(host)).trim();
  const service = await finalService(rule);
  const name = nameOverride.trim() || String(rule.name || "").trim();
  if (!name) throw new Error("请填写转发名称");
  const port = Number(rule.sourcePort || 0);
  const link = buildPublishedSsUri(service, entry, preview && port === 0 ? 1 : port, name);
  return {
    name, entry, port, method: String(service.method), serviceName: String(service.name || "最终落地 SS"),
    ruleName: String(rule.name), ruleKind: kind, groupName: String(group?.name || ""),
    disabled: !!service.publicationUpstreamDisabled || rule.isEnabled === false || rule.isEnabled === 0 || group?.isEnabled === false || group?.isEnabled === 0 || entryGroup?.isEnabled === false || entryGroup?.isEnabled === 0 || service.isEnabled === false || service.isEnabled === 0,
    link,
  };
}

export async function getRulePublication(ruleId: number): Promise<PublicationRecord | null> {
  const text = await getSetting(`${PREFIX}${ruleId}`);
  if (!text) return null;
  try { const record = parsePublicationRecord(text); return record.ruleId === ruleId ? record : null; } catch { return null; }
}

export async function validatePublicationInput(input: RulePublicationInput, rule?: any) {
  rulePublicationSchema.parse(input);
  if (!input.enabled) return;
  const targets = await requestSublinkPublication<PublicationTarget[]>("options");
  const valid = new Set(targets.map(t => t.key));
  if (input.subscriptionKeys.some(key => !valid.has(key))) throw new Error("所选订阅已不存在，请重新选择");
  if (rule) {
    const material=await resolvePublicationMaterial(rule, input.nameOverride, true);
    if (Number(rule.sourcePort)>0) {
      const decision=await checkRulePublicationAdoption(rule,input,material);
      if (decision.adoption&&!decision.accepted) throw new TRPCError({ code:"PRECONDITION_FAILED", message:"检测到已有 SS 节点或其状态已变化，请重新保存并确认关联" });
    }
  }
}

export async function checkRulePublicationAdoption(rule: any, input: Pick<RulePublicationInput,"nameOverride"|"adoptionToken"|"subscriptionKeys">, resolved?:Awaited<ReturnType<typeof resolvePublicationMaterial>>) {
  if (!Number(rule.sourcePort)) return { adoption:null,accepted:false };
  const material=resolved??await resolvePublicationMaterial(rule,input.nameOverride);
  const record=rule.id ? await getRulePublication(Number(rule.id)) : null;
  const bindingId=record?.ruleCreatedAt===publicationRuleIdentity(rule.createdAt) ? record.bindingId : "";
  const result=await requestSublinkPublication<{adoption:PublicationAdoption|null;accepted:boolean}>("check-adoption",{
    ...material,bindingId,subscriptionKeys:input.subscriptionKeys,adoptionToken:input.adoptionToken,preserveExistingName:!input.nameOverride,
  });
  return { adoption:result.adoption ? publicationAdoptionSchema.parse(result.adoption) : null, accepted:result.accepted===true };
}

async function reconcileLocked(record: PublicationRecord, updateMemberships = false): Promise<PublicationRecord & { adopted?: boolean }> {
  const previous = JSON.stringify(record);
  let adopted = false;
  try {
    const rule = await db.getForwardRuleById(record.ruleId) as any;
    const removed = !rule || rule.pendingDelete || publicationRuleIdentity(rule.createdAt) !== record.ruleCreatedAt;
    if (record.detachPending) {
      await requestSublinkPublication("sync", { ruleId: record.ruleId, bindingId: record.bindingId, detach: true, nodeId: record.nodeId });
      record = { ...record, enabled: false, detachPending: false, nodeId: undefined, membershipsPending: false, status: "synced", error: undefined };
    } else if (!record.enabled || removed) {
      await requestSublinkPublication("sync", { ruleId: record.ruleId, bindingId: record.bindingId, remove: true });
      record = { ...record, enabled: false, nodeId: undefined, membershipsPending: false, status: "synced", error: undefined, conflictNodeIds: undefined, adoptionRequired:undefined, adoptionToken:undefined, awaitingAdoption:undefined };
    } else {
      // An unconfirmed takeover is never approved by a timer/retry.
      if (record.awaitingAdoption&&!record.adoptionToken) return record;
      const material = await resolvePublicationMaterial(rule, record.nameOverride);
      const decision=await checkRulePublicationAdoption(rule,record,material);
      if (decision.adoption&&!decision.accepted) throw new SublinkSSAdoptionRequired(decision.adoption);
      const result = await requestSublinkPublication<{ nodeId: number; adopted?: boolean; name?: string; subscriptionKeys?: string[] }>("sync", {
        ...material, ruleId: record.ruleId, bindingId: record.bindingId, subscriptionKeys: record.subscriptionKeys,
        updateMemberships: updateMemberships || record.membershipsPending,
        initialPublish: !record.nodeId, preserveExistingName: !record.nameOverride, adoptionToken:record.adoptionToken,
      });
      if (!Number.isSafeInteger(result.nodeId) || result.nodeId < 1) throw new Error("订阅服务返回无效节点 ID");
      if (result.adopted) {
        adopted = true;
        const adoptedRecord = { ...record,
          nameOverride: !record.nameOverride && result.name && result.name !== material.name ? result.name : record.nameOverride,
          subscriptionKeys: result.subscriptionKeys ? [...new Set(result.subscriptionKeys)] : record.subscriptionKeys,
        };
        record = { ...adoptedRecord, ...rulePublicationSchema.parse(adoptedRecord) };
      }
      record = { ...record, nodeId: result.nodeId, membershipsPending: false, status: "synced", error: undefined, conflictNodeIds: undefined, adoptionRequired:undefined, adoptionToken:undefined, awaitingAdoption:undefined };
    }
  } catch (error) {
    // Only the sanitized, ID-only identity-conflict message may cross this boundary.
    record = { ...record, status: "error", error: error instanceof SublinkSSAdoptionRequired || error instanceof SublinkSSAdoptionChanged ? error.message : error instanceof SublinkSSIdentityConflict ? error.message : "订阅同步失败，请检查最终落地、入口及所选订阅；系统将自动重试", conflictNodeIds: error instanceof SublinkSSIdentityConflict ? error.nodeIds : undefined,
      nodeId:error instanceof SublinkSSAdoptionRequired||error instanceof SublinkSSAdoptionChanged ? undefined : record.nodeId,
      adoptionRequired:error instanceof SublinkSSAdoptionRequired ? error.adoption : undefined,
      adoptionToken:error instanceof SublinkSSAdoptionRequired||error instanceof SublinkSSAdoptionChanged ? undefined : record.adoptionToken,
      awaitingAdoption:error instanceof SublinkSSAdoptionRequired||error instanceof SublinkSSAdoptionChanged ? true : undefined,
    };
    if (!record.detachPending && !(error instanceof SublinkSSAdoptionRequired)&&!(error instanceof SublinkSSAdoptionChanged)) {
      try { await requestSublinkPublication("sync", { ruleId: record.ruleId, bindingId: record.bindingId, pause: true }); } catch { /* retried by the worker */ }
    }
  }
  const serialized = JSON.stringify(record);
  if (serialized !== previous) await setSetting(`${PREFIX}${record.ruleId}`, serialized);
  return adopted ? { ...record, adopted: true } : record;
}

export async function saveRulePublication(ruleId: number, input: RulePublicationInput): Promise<PublicationRecord> {
  return withKeyedTaskLock(`rule-publication:${ruleId}`, () => saveRulePublicationLocked(ruleId,input));
}

async function saveRulePublicationLocked(ruleId:number,input:RulePublicationInput):Promise<PublicationRecord> {
    const rule = await db.getForwardRuleById(ruleId) as any;
    if (!rule) throw new Error("转发规则不存在");
    const previous = await getRulePublication(ruleId);
    const identity = publicationRuleIdentity(rule.createdAt);
    if (previous && previous.ruleCreatedAt !== identity) {
      await requestSublinkPublication("sync", { ruleId, bindingId: previous.bindingId, remove: true });
    }
    const record: PublicationRecord = { ...rulePublicationSchema.parse(input), subscriptionKeys: [...new Set(input.subscriptionKeys)], ruleId, bindingId: previous?.ruleCreatedAt === identity ? previous.bindingId : randomUUID(), ruleCreatedAt: identity, nodeId: previous?.ruleCreatedAt === identity ? previous.nodeId : undefined, membershipsPending: true, status: "pending" };
    // Durable intent precedes the service call. Failed synchronization survives
    // restart and is retried without creating another forwarding rule/node.
    if (!await db.getDb()) throw new Error("数据库尚未就绪");
    await setSetting(`${PREFIX}${ruleId}`, JSON.stringify(record));
    return reconcileLocked(record, true);
}

export async function pendingRulePublicationAdoption(ruleId:number) {
  const record=await getRulePublication(ruleId);
  if (!record?.enabled||!record.awaitingAdoption) return null;
  const rule=await db.getForwardRuleById(ruleId);
  if (!rule||publicationRuleIdentity(rule.createdAt)!==record.ruleCreatedAt) throw new Error("源规则已变化，请重新保存");
  const decision=await checkRulePublicationAdoption(rule,{...record,adoptionToken:undefined});
  return decision.adoption ? { adoption:decision.adoption, sourceName:rule.name, nameOverride:record.nameOverride, publication:{enabled:record.enabled,nameOverride:record.nameOverride,subscriptionKeys:record.subscriptionKeys} } : null;
}

export async function confirmRulePublicationAdoption(ruleId:number,token:string) {
  return withKeyedTaskLock(`rule-publication:${ruleId}`,async()=>{
    const record=await getRulePublication(ruleId);
    if (!record?.enabled||!record.awaitingAdoption) throw new Error("关联状态已变化，请刷新后再操作");
    const rule=await db.getForwardRuleById(ruleId);
    if (!rule||publicationRuleIdentity(rule.createdAt)!==record.ruleCreatedAt) throw new Error("源规则已变化，请重新保存");
    const input={...rulePublicationSchema.parse(record),adoptionToken:token};
    await validatePublicationInput(input,rule);
    return saveRulePublicationLocked(ruleId,input);
  });
}

export async function cancelRulePublicationAdoption(ruleId:number) {
  return withKeyedTaskLock(`rule-publication:${ruleId}`,async()=>{
    const record=await getRulePublication(ruleId);
    if (!record?.awaitingAdoption) return {cancelled:false};
    const node=await requestSublinkPublication<PublicationNodeState>("state",undefined,ruleId,record.bindingId);
    if (node) throw new Error("节点关联状态已变化，请刷新后再操作");
    // Only disable the uncommitted publication intent. Never remove a node.
    await setSetting(`${PREFIX}${ruleId}`,JSON.stringify({...record,enabled:false,status:"synced",membershipsPending:false,error:undefined,adoptionRequired:undefined,adoptionToken:undefined,conflictNodeIds:undefined,awaitingAdoption:undefined}));
    return {cancelled:true};
  });
}

export async function detachRulePublication(ruleId: number, nodeId: number) {
  return withKeyedTaskLock(`rule-publication:${ruleId}`, async () => {
    const record = await getRulePublication(ruleId);
    if (!record || record.nodeId !== nodeId || (!record.enabled && !record.detachPending)) throw new Error("节点关联状态已变化，请刷新后重试");
    const pending: PublicationRecord = { ...record, enabled: false, detachPending: true, status: "pending" };
    await setSetting(`${PREFIX}${ruleId}`, JSON.stringify(pending));
    const result = await reconcileLocked(pending);
    if (result.detachPending) throw new Error("取消关联失败，系统将自动重试");
    return result;
  });
}

export async function retryRulePublication(ruleId: number) {
  return withKeyedTaskLock(`rule-publication:${ruleId}`, async () => {
    const record = await getRulePublication(ruleId);
    if (!record) throw new Error("尚未配置订阅发布");
    return reconcileLocked(record);
  });
}

/** Source mutations must not fail merely because the subscription service is down. */
export async function refreshConfiguredRulePublication(ruleId: number) {
  try { if (await getRulePublication(ruleId)) await retryRulePublication(ruleId); }
  catch { console.warn("[RulePublication] source saved; subscription refresh deferred"); }
}

export async function reconcileRulePublications() {
  if (!await db.getDb()) return;
  const settings = await getAllSettings();
  for (const [key, text] of Object.entries(settings)) {
    if (!key.startsWith(PREFIX) || !text) continue;
    let record: PublicationRecord;
    try { record = parsePublicationRecord(text); if (key !== `${PREFIX}${record.ruleId}`) continue; } catch { continue; }
    if (!record.enabled && !record.detachPending && record.status === "synced") continue;
    await withKeyedTaskLock(`rule-publication:${record.ruleId}`, async () => {
      const latest = await getRulePublication(record.ruleId);
      if (latest) await reconcileLocked(latest);
    });
  }
}

let worker: ReturnType<typeof setInterval> | null = null;
let running = false;
export function startRulePublicationWorker() {
  if (worker) return;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await reconcileRulePublications(); } catch { console.warn("[RulePublication] reconciliation deferred"); }
    finally { running = false; }
  };
  worker = setInterval(() => void tick(), 30_000);
  worker.unref();
  void tick();
}
