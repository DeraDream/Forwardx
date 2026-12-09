import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { Router, json } from 'express';
import { z } from 'zod';
import { protectedProcedure, router } from './_core/trpc';
import { getSetting, setSetting } from './repositories/settingsRepository';
import { getHostOptions } from './repositories/hostRepository';
import { getUserById } from './repositories/userRepository';
import { visibleHostQueryScope } from './routers/hosts';

// Observer identities are deliberately separate from deployable host identities.
type Config = { name: string; hostIds: number[]; digest: string };
type Target = { id: number; ip: string; label: string };
const report = z.array(z.object({ ip: z.string().max(45), ms: z.number().finite().min(0).max(60000).nullable(), error: z.boolean() })).max(64);
const key = (id: number) => `nasProbeHost:${id}`;
const load = async (id: number): Promise<Config | null> => JSON.parse((await getSetting(key(id))) || 'null');
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const latest = new Map<number, { digest: string; at: number; rows: z.infer<typeof report> }>();
async function targets(user: {id:number; role:string}, ids: number[]): Promise<Target[]> {
  const scope = await visibleHostQueryScope(user);
  const hosts: {id:number; name:string; ip?:string|null; entryIp?:string|null; ipv4?:string|null; ipv6?:string|null}[] = await getHostOptions(scope.ownerUserId, scope.allowedHostIds, scope.sortUserId);
  return hosts.filter(h => ids.includes(h.id)).map(h => ({id:h.id, label:h.name, ip:String(h.entryIp || h.ipv4 || h.ip || h.ipv6 || '').trim()})).filter(h => isIP(h.ip));
}
export const nasProbeRouter = router({
  status: protectedProcedure.query(async ({ctx}) => {
    const config = await load(ctx.user.id);
    const sample = latest.get(ctx.user.id);
    const current = config && sample?.digest === config.digest ? sample : undefined;
    const entries = config ? await targets(ctx.user, config.hostIds) : [];
    return { name: config?.name || null, entries, at: current?.at || null, rows: current?.rows.filter(r => entries.some(e=>e.ip===r.ip)) || [] };
  }),
  enroll: protectedProcedure.input(z.object({ name: z.string().trim().min(1).max(64), hostIds: z.array(z.number().int().positive()).min(1).max(64) })).mutation(async ({ input, ctx }) => {
    const hostIds = [...new Set(input.hostIds)];
    if ((await targets(ctx.user, hostIds)).length !== hostIds.length) throw new Error('请选择有 IP 且有权限访问的入口主机');
    const token = ctx.user.id.toString(16).padStart(8,'0') + randomBytes(28).toString('hex');
    await setSetting(key(ctx.user.id), JSON.stringify({ name:input.name, hostIds, digest:hash(token) }));
    latest.delete(ctx.user.id);
    return { token };
  }),
  revoke: protectedProcedure.mutation(async ({ctx}) => { await setSetting(key(ctx.user.id), 'null'); latest.delete(ctx.user.id); }),
});

export const nasProbeApi = Router();
nasProbeApi.use(async (req, res, next) => {
  res.set('Cache-Control','no-store');
  try {
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.get('authorization') || '')?.[1];
    const id = token ? parseInt(token.slice(0,8),16) : 0;
    const config = id ? await load(id) : null;
    if (!token || !config || !timingSafeEqual(Buffer.from(config.digest), Buffer.from(hash(token)))) { res.sendStatus(401); return; }
    const user = await getUserById(id);
    if (!user || user.accountEnabled === false) { res.sendStatus(401); return; }
    res.locals.id = id; res.locals.config = config;
    res.locals.ips = [...new Set((await targets(user,config.hostIds)).map(t=>t.ip))]; next();
  } catch (err) { next(err); }
});
nasProbeApi.get('/targets', (_req, res) => res.json(res.locals.ips));
nasProbeApi.post('/report', json({limit:'16kb'}), (req, res) => {
  const ips: string[] = res.locals.ips;
  const parsed = report.safeParse(req.body);
  if (!parsed.success || parsed.data.length !== ips.length || new Set(parsed.data.map(r => r.ip)).size !== ips.length || parsed.data.some(r => !ips.includes(r.ip))) { res.sendStatus(400); return; }
  latest.set(res.locals.id,{ digest: res.locals.config.digest, at: Date.now(), rows: parsed.data }); res.sendStatus(204);
});
