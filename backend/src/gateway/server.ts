import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { signToken, requireRole, type Principal } from '../shared/auth.js';
import { HttpError, finishApp } from '../shared/http.js';
import type { Clock } from '../shared/clock.js';

export const SERVICES = ['registration', 'allocation', 'scanning', 'scoring', 'results', 'notification', 'audit'] as const;

export interface GatewayOptions {
  services: Record<string, string>;            // name -> base URL
  clock: Clock;
  setClockOffset?: (offsetMs: number) => Promise<void>;
  currentOffset?: () => Promise<number>;
  webDir?: string;
  demoPassword?: string;
}

/**
 * Demo staff accounts. Username encodes the role; for scoped roles the suffix is the scope:
 * hub-HUB01, centre-C0101, dept-DEPT01. One demo password (README). Never used in a real deployment.
 */
export function staffPrincipal(username: string): Principal | undefined {
  const fixed: Record<string, Principal['role']> = { admin: 'admin', controller: 'controller', finance: 'finance', expert: 'expert', reviewer: 'reviewer', helpdesk: 'helpdesk' };
  if (fixed[username]) return { sub: username, role: fixed[username] };
  const m = /^(hub|centre|dept)-([A-Z0-9]+)$/.exec(username);
  if (!m) return undefined;
  if (m[1] === 'hub') return { sub: username, role: 'hub', hubId: m[2] };
  if (m[1] === 'centre') return { sub: username, role: 'centre', centreId: m[2] };
  return { sub: username, role: 'department', departmentId: m[2] };
}

/**
 * Edge: one public origin. Proxies /api/<service>/* to the owning service
 * (no business logic here), mints trace ids, logs staff in, exposes the
 * time-control and cross-service views used by the scenario runner, and
 * serves the React app.
 */
export function gatewayApp(o: GatewayOptions) {
  const app = express();
  app.disable('x-powered-by');
  // Proxies in front of the gateway itself (a cloud load balancer = 1). Services trust one more hop (TRUST_PROXY_HOPS).
  app.set('trust proxy', Number(process.env.EDGE_PROXY_HOPS ?? 0) || false);
  app.use((req, res, next) => {
    const id = req.header('x-trace-id') || randomUUID();
    req.headers['x-trace-id'] = id;
    res.setHeader('x-trace-id', id);
    next();
  });
  app.get('/healthz', (_req, res) => { res.json({ ok: true, service: 'gateway' }); });

  // Pooled keep-alive connections to the services: without an agent every request opens a
  // new upstream socket and the upstream's `Connection: close` leaks back to the client.
  const upstream = new http.Agent({ keepAlive: true, maxSockets: 512, maxFreeSockets: 64 });
  for (const name of SERVICES) {
    app.use(`/api/${name}`, createProxyMiddleware({
      target: o.services[name], agent: upstream, changeOrigin: true, xfwd: true, proxyTimeout: 60_000,
      on: { error: (_err, _req, res: any) => { if (!res.headersSent) { res.statusCode = 503; res.setHeader('content-type', 'application/json'); } res.end(JSON.stringify({ error: `${name} unavailable` })); } },
    }));
  }

  const own = express.Router();
  own.use(express.json());
  own.post('/auth/staff', (req, res) => {
    const { username, password } = req.body ?? {};
    const p = staffPrincipal(String(username));
    if (!p || password !== (o.demoPassword ?? process.env.DEMO_PASSWORD ?? 'demo123')) throw new HttpError(401, 'invalid credentials');
    res.json({ token: signToken(p), principal: p });
  });

  // Time is something the platform can be told (only when ALLOW_CLOCK_CONTROL=true).
  own.get('/admin/clock', async (_req, res) => { res.json({ now: o.clock.now().toISOString(), offsetMs: (await o.currentOffset?.()) ?? 0 }); });
  own.post('/admin/clock', requireRole('admin'), async (req, res) => {
    if (!o.setClockOffset) throw new HttpError(403, 'clock control disabled');
    const cur = (await o.currentOffset?.()) ?? 0;
    let off = cur;
    if (req.body.reset) off = 0;
    if (typeof req.body.advanceMs === 'number') off = cur + req.body.advanceMs;
    if (req.body.set) off = new Date(req.body.set).getTime() - Date.now();
    await o.setClockOffset(off);
    res.json({ offsetMs: off, now: new Date(Date.now() + off).toISOString() });
  });

  async function fanout(path: string, auth: string | undefined) {
    return Promise.all(SERVICES.map(async (s) => {
      try {
        const r = await fetch(`${o.services[s]}${path}`, { headers: { authorization: auth ?? '' }, signal: AbortSignal.timeout(30_000) });
        return { service: s, status: r.status, body: await r.json() };
      } catch (e) { return { service: s, status: 503, body: { error: (e as Error).message } }; }
    }));
  }

  /** Every invariant check of every service, in one place. ok=false if any check fails or a service is down. */
  own.get('/admin/invariants', requireRole('admin'), async (req, res) => {
    const all = await fanout('/internal/invariants', req.header('authorization'));
    const checks = all.flatMap((x) => (x.status === 200 ? x.body.checks.map((c: any) => ({ service: x.service, ...c })) : [{ service: x.service, name: 'reachable', ok: false, detail: x.body }]));
    res.json({ ok: checks.every((c: any) => c.ok), checks });
  });

  /** One trace id across services: archived events + each service's outbox rows (events and jobs). */
  own.get('/admin/trace/:id', requireRole('admin', 'helpdesk'), async (req, res) => {
    const id = encodeURIComponent(String(req.params.id));
    const outbox = await fanout(`/internal/outbox?traceId=${id}`, req.header('authorization'));
    const ev = await fetch(`${o.services.audit}/trace/${id}`, { headers: { authorization: req.header('authorization') ?? '' } }).then((r) => r.json()).catch(() => []);
    res.json({ traceId: req.params.id, archivedEvents: ev, producedBy: Object.fromEntries(outbox.map((x) => [x.service, x.body])) });
  });
  app.use('/api', own);

  if (o.webDir && fs.existsSync(o.webDir)) {
    app.use(express.static(o.webDir, { maxAge: '1h', index: false }));
    app.get(/^\/(?!api\/).*/, (_req, res) => { res.sendFile(path.join(o.webDir!, 'index.html')); });
  }
  return finishApp(app);
}
