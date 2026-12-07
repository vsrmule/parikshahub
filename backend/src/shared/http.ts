import express, { type Request, type Response, type NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { withTrace } from './trace.js';
import { log } from './log.js';

export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}

export function createApp(service: string) {
  const app = express();
  app.disable('x-powered-by');
  // Services sit behind the gateway, which appends the client address to X-Forwarded-For.
  // Trust exactly that many hops (1 = the gateway; 2 if a load balancer is in front of it),
  // so req.ip is the real client and a caller cannot spoof it to dodge rate limits.
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
  app.use(express.json({ limit: '5mb' }));
  // Trace id: accepted from the caller or minted here, echoed back, carried into every event and job.
  app.use((req, res, next) => {
    const traceId = req.header('x-trace-id') || randomUUID();
    res.setHeader('x-trace-id', traceId);
    withTrace(traceId, () => next());
  });
  app.get('/healthz', (_req, res) => { res.json({ ok: true, service }); });
  return app;
}

export function finishApp(app: express.Express) {
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, details: err.details });
      return;
    }
    if (err?.type === 'entity.parse.failed') { res.status(400).json({ error: 'invalid json' }); return; }
    if (err?.name === 'ZodError') { res.status(400).json({ error: 'validation failed', details: err.issues }); return; }
    log.error({ err, path: req.path }, 'unhandled error');
    res.status(500).json({ error: 'internal error' });
  });
  return app;
}
