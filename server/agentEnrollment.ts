import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { desc, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { agentEnrollmentClaims, agentEnrollmentKeys, agentTokens, hosts } from "../drizzle/schema";
import { executeRaw, getDatabaseKind, getDb, insertAndGetId, rawAffectedRows, withDatabaseTransaction } from "./dbRuntime";
import { boolValue, quoteIdentifier } from "./dbCompat";
import { getSetting, setSetting } from "./repositories/settingsRepository";
import { getUserById } from "./repositories/userRepository";
import { createAgentToken, getAgentTokenById, invalidateAgentAuthTokenCandidates, markAgentTokenUsed } from "./repositories/tokenRepository";
import { createHost, getHostById } from "./repositories/hostRepository";
import { isHostStatusOnline } from "./hostStatusNotifier";

const ENABLED_SETTING = "agentEnrollmentEnabled";
export const enrollmentKeyInput = z.object({
  name: z.string().trim().min(1).max(128),
  maxHosts: z.number().int().min(1).max(10_000),
  expiresInHours: z.number().int().min(1).max(720),
});
export const enrollmentClaimInput = z.object({
  registrationId: z.string().regex(/^[a-f0-9]{64}$/),
  hostname: z.string().trim().min(1).max(128).refine(value => !/[\u0000-\u001f\u007f]/.test(value), "主机名称不能包含控制字符"),
}).strict();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const fail = (message: string, code: "FORBIDDEN" | "NOT_FOUND" | "BAD_REQUEST" = "FORBIDDEN"): never => { throw new TRPCError({ code, message }); };

async function database() {
  const connection = await getDb();
  if (!connection) throw new Error("Database unavailable");
  return connection;
}

async function requireOwner(userId: number) {
  const owner = await getUserById(userId);
  if (!owner || owner.role !== "admin" || owner.accountEnabled === false) fail("接入凭证所属管理员不可用");
}

export async function getAgentEnrollmentEnabled() {
  return (await getSetting(ENABLED_SETTING)) === "true";
}
export async function setAgentEnrollmentEnabled(enabled: boolean) {
  await setSetting(ENABLED_SETTING, String(enabled));
  return { enabled };
}

export type AgentEnrollmentKeySummary = { id: number; name: string; userId: number; isEnabled: boolean; maxHosts: number; usedCount: number; expiresAt: Date; createdAt: Date };
export type AgentEnrollmentMemberSummary = { claimId: number; createdAt: Date; hostId: number; name: string | null; ip: string | null; ipv4: string | null; ipv6: string | null; isOnline: boolean; lastHeartbeat: Date | null; deleted: boolean };

function publicKey(row: any): AgentEnrollmentKeySummary {
  return { id: Number(row.id), name: String(row.name), userId: Number(row.userId), isEnabled: row.isEnabled === true || row.isEnabled === 1,
    maxHosts: Number(row.maxHosts), usedCount: Number(row.usedCount), expiresAt: row.expiresAt, createdAt: row.createdAt };
}
function newSecret(publicId: string) { return `fxe_${publicId}_${randomBytes(32).toString("hex")}`; }

export async function listAgentEnrollmentKeys(page = 1, pageSize = 200) {
  const connection = await database();
  const rows = await connection.select().from(agentEnrollmentKeys).orderBy(desc(agentEnrollmentKeys.id)).limit(pageSize).offset((page - 1) * pageSize);
  return (rows as any[]).map(publicKey);
}

export async function countAgentEnrollmentKeys() {
  const rows = await (await database()).select({ count: sql<number>`count(*)` }).from(agentEnrollmentKeys);
  return Number(rows[0]?.count || 0);
}

export async function createAgentEnrollmentKey(userId: number, input: z.infer<typeof enrollmentKeyInput>) {
  const parsed = enrollmentKeyInput.parse(input);
  await requireOwner(userId);
  const publicId = randomBytes(16).toString("hex");
  const key = newSecret(publicId);
  const id = await insertAndGetId("agent_enrollment_keys", {
    publicId, secretHash: digest(key), name: parsed.name, userId, maxHosts: parsed.maxHosts,
    expiresAt: new Date(Date.now() + parsed.expiresInHours * 3_600_000),
  });
  return { id, key }; // Only creation/rotation returns the plaintext secret.
}

async function lockingRows(query: any) {
  return getDatabaseKind() === "sqlite" ? await query : await query.for("update");
}

async function lockedKey(id: number) {
  const connection = await database();
  const row = (await lockingRows(connection.select().from(agentEnrollmentKeys).where(eq(agentEnrollmentKeys.id, id)).limit(1)))[0];
  if (!row) fail("接入凭证不存在", "NOT_FOUND");
  return row;
}

export async function updateAgentEnrollmentKey(id: number, input: { isEnabled?: boolean; maxHosts?: number; expiresInHours?: number }) {
  return withDatabaseTransaction(async () => {
    const row = await lockedKey(id);
    if (input.maxHosts !== undefined && (!Number.isInteger(input.maxHosts) || input.maxHosts < Number(row.usedCount) || input.maxHosts < 1 || input.maxHosts > 10_000)) fail("数量上限不能小于已接入数量", "BAD_REQUEST");
    if (input.expiresInHours !== undefined && (!Number.isInteger(input.expiresInHours) || input.expiresInHours < 1 || input.expiresInHours > 720)) fail("有效期必须为 1-720 小时", "BAD_REQUEST");
    if (input.isEnabled === true) await requireOwner(Number(row.userId));
    const patch = { ...(input.isEnabled !== undefined ? { isEnabled: input.isEnabled } : {}),
      ...(input.maxHosts !== undefined ? { maxHosts: input.maxHosts } : {}),
      ...(input.expiresInHours !== undefined ? { expiresAt: new Date(Date.now() + input.expiresInHours * 3_600_000) } : {}) };
    if (Object.keys(patch).length) await (await database()).update(agentEnrollmentKeys).set(patch).where(eq(agentEnrollmentKeys.id, id));
    return { success: true };
  });
}

export async function rotateAgentEnrollmentKey(id: number) {
  return withDatabaseTransaction(async () => {
    const row = await lockedKey(id);
    await requireOwner(Number(row.userId));
    const key = newSecret(row.publicId);
    await (await database()).update(agentEnrollmentKeys).set({ secretHash: digest(key) }).where(eq(agentEnrollmentKeys.id, id));
    // Rotation does not reset quotas, extend expiry or silently re-enable a key.
    return { id, key };
  });
}

export async function claimAgentEnrollment(key: string, input: z.infer<typeof enrollmentClaimInput>) {
  const parsed = enrollmentClaimInput.parse(input);
  const match = /^fxe_([a-f0-9]{32})_([a-f0-9]{64})$/.exec(key);
  if (!match) fail("接入凭证无效");
  const result = await withDatabaseTransaction(async () => {
    const connection = await database();
    // Acquire the current-read row lock before ANY consistent reads. In MySQL
    // REPEATABLE READ, reading settings first would pin a pre-lock snapshot and
    // hide another request's just-committed identity/token on retry.
    const row = (await lockingRows(connection.select().from(agentEnrollmentKeys).where(eq(agentEnrollmentKeys.publicId, match![1])).limit(1)))[0];
    if (!row) fail("接入凭证无效");
    if (!(await getAgentEnrollmentEnabled())) fail("自动接入已关闭");
    const expected = Buffer.from(String(row.secretHash), "hex");
    const supplied = Buffer.from(digest(key), "hex");
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) fail("接入凭证无效");
    const expiry = new Date(row.expiresAt).getTime();
    if (!row.isEnabled || !Number.isFinite(expiry) || expiry <= Date.now()) fail("接入凭证已停用或过期");
    await requireOwner(Number(row.userId));
    // Local registrationId is a per-installation secret, not a public machine
    // ID. Only its key-scoped hash is stored or exposed to SQL queries.
    const identityHash = digest(`${row.publicId}:${parsed.registrationId}`);
    const existing = (await connection.select().from(agentEnrollmentClaims).where(eq(agentEnrollmentClaims.identityHash, identityHash)).limit(1))[0];
    if (existing) {
      const token = await getAgentTokenById(Number(existing.tokenId));
      const host = await getHostById(Number(existing.hostId));
      if (!token || !host || Number(token.userId) !== Number(row.userId) || Number(host.userId) !== Number(row.userId)
        || Number(token.hostId) !== Number(host.id) || host.agentToken !== token.token) fail("该安装实例的独立凭证已删除或解绑，请使用新的安装实例重新接入");
      return { token: token.token, hostId: Number(host.id), reused: true };
    }
    // The conditional update and row lock protect quotas across panel processes
    // as well as concurrent requests. Reservation + host/token creation roll back
    // together on failure. Quotas count lifetime enrollments, not online hosts.
    const q = quoteIdentifier;
    const updated = await executeRaw(`UPDATE ${q("agent_enrollment_keys")} SET ${q("usedCount")} = ${q("usedCount")} + 1 WHERE ${q("id")} = ? AND ${q("isEnabled")} = ? AND ${q("usedCount")} < ${q("maxHosts")}`, [row.id, boolValue(true)]);
    if (!rawAffectedRows(updated)) fail("接入数量已达上限");
    const token = randomBytes(32).toString("hex");
    const tokenId = await createAgentToken({ token, description: parsed.hostname, userId: Number(row.userId) });
    // Reserve an offline host atomically before the Agent's normal registration;
    // retries can never create duplicate hosts, even if the response is lost.
    const hostId = await createHost({ name: parsed.hostname, ip: "unknown", hostType: "slave", agentToken: token, userId: Number(row.userId), isOnline: false });
    await markAgentTokenUsed(token, hostId);
    await insertAndGetId("agent_enrollment_claims", { identityHash, keyId: Number(row.id), tokenId, hostId });
    return { token, hostId, reused: false };
  });
  invalidateAgentAuthTokenCandidates();
  return result;
}

export async function listAgentEnrollmentMembers(keyId: number, page = 1, pageSize = 50) {
  const connection = await database();
  const key = (await connection.select().from(agentEnrollmentKeys).where(eq(agentEnrollmentKeys.id, keyId)).limit(1))[0];
  if (!key) fail("接入凭证不存在", "NOT_FOUND");
  const rows = await connection.select({ claimId: agentEnrollmentClaims.id, createdAt: agentEnrollmentClaims.createdAt,
    hostId: agentEnrollmentClaims.hostId, name: hosts.name, ip: hosts.ip, ipv4: hosts.ipv4, ipv6: hosts.ipv6, isOnline: hosts.isOnline, lastHeartbeat: hosts.lastHeartbeat,
  }).from(agentEnrollmentClaims).leftJoin(hosts, eq(agentEnrollmentClaims.hostId, hosts.id))
    .where(eq(agentEnrollmentClaims.keyId, keyId)).orderBy(desc(agentEnrollmentClaims.id)).limit(pageSize).offset((page - 1) * pageSize);
  return { total: Number(key.usedCount), items: (rows as any[]).map((row: any): AgentEnrollmentMemberSummary => ({ ...row, isOnline: isHostStatusOnline(row), deleted: row.name === null })) };
}
