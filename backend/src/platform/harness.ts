import type { Harness } from '../scenarios/ctx.js';
import type { InProcess } from './inprocess.js';
import { allocationFaults } from '../services/allocation/service.js';
import { faults as scoringFaults } from '../services/scoring/service.js';

const WORKER_QUEUES: Record<string, string[]> = {
  'admitcard-worker': ['jobs.admitcard'],
  'allocation-worker': ['jobs.allocation'],
  'scoring-worker': ['jobs.scoring'],
  'ingest-worker': ['jobs.ingest'],
  'refund-worker': ['jobs.refunds'],
  'notify-worker': ['jobs.notify.sms', 'jobs.notify.whatsapp'],
};

/**
 * Harness for the in-process platform. A stopped worker = its queues paused
 * (messages wait, nothing is lost). A killed worker = it crashes INSIDE the job
 * it is handling (after side effects, before commit/ack), then stays down.
 */
export function inProcessHarness(p: InProcess): Harness {
  const crashOnce = (component: string) => {
    const boom = () => { throw new Error(`${component} killed mid-job (simulated SIGKILL)`); };
    if (component === 'admitcard-worker') allocationFaults.afterPdfStored = () => { allocationFaults.afterPdfStored = undefined; boom(); };
    if (component === 'scoring-worker') scoringFaults.midBatch = () => { scoringFaults.midBatch = undefined; boom(); };
  };
  return {
    async stop(c) {
      if (c === 'scoring-worker-v1') { process.env.SHEET_SCORED_VERSION = '2'; return; }
      if (WORKER_QUEUES[c]) WORKER_QUEUES[c].forEach((q) => p.bus.pause(q, true));
      else p.stopService(c);
    },
    async kill(c) {
      if (!WORKER_QUEUES[c]) { p.stopService(c); return; }
      crashOnce(c);
      // the next job it picks up dies half-way; then the worker is down
      WORKER_QUEUES[c].forEach((q) => p.bus.allow(q, 1));
      await p.settle();
      allocationFaults.afterPdfStored = undefined;
      scoringFaults.midBatch = undefined;
    },
    async start(c, o) {
      if (c === 'scoring-worker-v1') { process.env.SHEET_SCORED_VERSION = 'mixed'; return; }
      if (WORKER_QUEUES[c]) WORKER_QUEUES[c].forEach((q) => (o?.budget ? p.bus.allow(q, o.budget) : p.bus.pause(q, false)));
      else p.startService(c);
    },
    settle: () => p.settle(),
  };
}
