import type { Request, Router } from "express";
import { TRPCError } from "@trpc/server";
import { claimAgentEnrollment, enrollmentClaimInput } from "./agentEnrollment";
import { getMigratedToPanelUrl } from "./panelMigrationAgentState";
import { resolvePanelUrl } from "./agentPanelUrl";
import { generateAgentEnrollmentScript } from "./agentEnrollmentScript";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";

function loopback(value: string) {
  return value === "localhost" || value === "::1" || value === "::ffff:127.0.0.1" || /^127\.\d+\.\d+\.\d+$/.test(value);
}
export function isSecureEnrollmentRequest(req: Request) {
  return req.secure || (loopback(req.hostname.replace(/^\[|\]$/g, "")) && loopback(req.ip || ""));
}

export function registerAgentEnrollmentRoutes(router: Router) {
  const attempts = new Map<string, { at: number; count: number }>();
  router.get("/api/agent/discovery.sh", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("text/plain");
    try {
      if (await getMigratedToPanelUrl()) { res.status(410).send("echo 'Panel migrated; use the new panel.' >&2\nexit 1\n"); return; }
      res.send(generateAgentEnrollmentScript(await resolvePanelUrl(req)));
    } catch {
      res.setHeader("Retry-After", "10");
      res.status(503).send("echo 'Enrollment installer unavailable; retry later.' >&2\nexit 1\n");
    }
  });
  // Deliberately outside Agent encryption middleware: this credential cannot
  // authenticate Agent APIs. Bootstrap uses HTTPS, then ordinary encrypted
  // Agent communication continues with a fresh independent runtime Token.
  router.post("/api/agent/enroll", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!isSecureEnrollmentRequest(req)) { res.status(403).json({ error: "自动接入必须使用 HTTPS（本机回环测试除外）" }); return; }
    const now = Date.now();
    pruneMapEntries(attempts, entry => now - entry.at >= 60_000);
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const attempt = attempts.get(ip) || { at: now, count: 0 };
    attempt.count++;
    setBoundedMapValue(attempts, ip, attempt, 10_000);
    if (attempt.count > 60) { res.setHeader("Retry-After", "60"); res.status(429).json({ error: "接入请求过多，请稍后重试" }); return; }
    const authorization = String(req.headers.authorization || "");
    const match = /^Bearer (fxe_[a-f0-9]{32}_[a-f0-9]{64})$/.exec(authorization);
    if (!match) { res.status(403).json({ error: "接入凭证无效" }); return; }
    const parsed = enrollmentClaimInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "安装实例标识或主机名称无效" }); return; }
    try {
      if (await getMigratedToPanelUrl()) { res.status(410).json({ error: "Panel migrated" }); return; }
      res.json(await claimAgentEnrollment(match[1], parsed.data));
    } catch (error) {
      if (error instanceof TRPCError) {
        res.status(error.code === "BAD_REQUEST" ? 400 : error.code === "NOT_FOUND" ? 404 : 403).json({ error: error.message });
      } else {
        // Do not expose database errors, bootstrap keys or generated Tokens.
        console.warn("[Agent Enrollment] enrollment transaction failed");
        res.status(503).json({ error: "自动接入暂时不可用，请保留本地身份后重试" });
      }
    }
  });
}
