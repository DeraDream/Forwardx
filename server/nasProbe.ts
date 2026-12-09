import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { Router, json } from 'express';
import { z } from 'zod';
import { adminProcedure, router } from './_core/trpc';
import { getSetting, setSetting } from './repositories/settingsRepository';

const addresses = z.array(z.string().max(45).refine(ip => !!isIP(ip))).min(1).max(64);
const report = z.array(z.object({ ip: z.string().max(45), ms: z.number().finite().min(0).max(60000).nullable(), error: z.boolean() })).max(64);
type Config = { digest: string; ips: string[] };
const key = 'nasProbeConfig';
const load = async (): Promise<Config | null> => JSON.parse((await getSetting(key)) || 'null');
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
let latest: { digest: string; at: number; rows: z.infer<typeof report> } | undefined;

export const nasProbeRouter = router({
  status: adminProcedure.query(async () => {
    const config = await load();
    const sample = latest && latest.digest === config?.digest ? latest : undefined;
    return { ips: config?.ips || [], at: sample?.at || null, rows: sample?.rows || [] };
  }),
  enroll: adminProcedure.input(addresses).mutation(async ({ input }) => {
    const token = randomBytes(32).toString('hex');
    await setSetting(key, JSON.stringify({ digest: hash(token), ips: [...new Set(input)] }));
    return { token };
  }),
  revoke: adminProcedure.mutation(async () => { await setSetting(key, 'null'); latest = undefined; }),
});

export const nasProbeApi = Router();
nasProbeApi.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
nasProbeApi.use(async (req, res, next) => {
  try {
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.get('authorization') || '')?.[1];
    const config = token && await load();
    if (!config || !timingSafeEqual(Buffer.from(config.digest), Buffer.from(hash(token!)))) { res.sendStatus(401); return; }
    res.locals.config = config; next();
  } catch (err) { next(err); }
});
nasProbeApi.get('/targets', (_req, res) => res.json(res.locals.config.ips));
nasProbeApi.post('/report', json({limit:'16kb'}), (req, res) => {
  const config: Config = res.locals.config;
  const parsed = report.safeParse(req.body);
  if (!parsed.success || parsed.data.length !== config.ips.length || new Set(parsed.data.map(r => r.ip)).size !== config.ips.length || parsed.data.some(r => !config.ips.includes(r.ip))) { res.sendStatus(400); return; }
  latest = { digest: config.digest, at: Date.now(), rows: parsed.data }; res.sendStatus(204);
});
