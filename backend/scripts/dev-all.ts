/**
 * Whole platform in ONE process, no containers: every service with its own
 * embedded Postgres (PGlite), an in-memory broker with RabbitMQ semantics, the
 * simulators and the gateway serving the React build on :8080, plus demo data.
 *   npm run dev:all            (then open http://localhost:8080)
 * The docker-compose setup is the real deployment shape; this is for quick look-arounds.
 */
import path from 'node:path';
import { startInProcess } from '../src/platform/inprocess.js';
import { seed, type SimUrls } from './seed.js';

const port = Number(process.env.PORT ?? 8080);
const p = await startInProcess({ port, webDir: path.resolve(process.cwd(), '../web/dist'), tuning: { smsReceiptTimeoutMs: 10 * 60_000 } });
console.log(`ParikshaHub (in-process) on http://localhost:${port}`);
await seed(`http://127.0.0.1:${port}`, Number(process.env.APPLICANTS ?? 600), process.env.STAGE ?? 'published', 42, p.sims.urls as SimUrls);
console.log('demo data ready');
