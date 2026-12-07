import type { Redis } from 'ioredis';
import type { Deps, ServiceModule } from './shared/module.js';
import { registrationModule } from './services/registration/service.js';
import { allocationModule } from './services/allocation/service.js';
import { scanningModule } from './services/scanning/service.js';
import { scoringModule } from './services/scoring/service.js';
import { resultsModule, type HistorySource } from './services/results/service.js';
import { notificationModule } from './services/notification/service.js';
import { auditModule } from './services/audit/service.js';
import { httpGateway, httpMessageVendor } from './shared/vendors.js';

/** URLs a module needs. Getters, because in-process the ports are only known after listen(). */
export interface Endpoints {
  publicUrl: () => string;
  paymentSim: () => string;
  smsSim: () => string;
  whatsappSim: () => string;
  paymentCallback: () => string;
  gatewaySecret: string;
}

export interface Tuning {
  smsReceiptTimeoutMs: number;
  whatsappReceiptTimeoutMs: number;
  smsPerSecond: number;
}

export const DEFAULT_TUNING: Tuning = { smsReceiptTimeoutMs: 10 * 60_000, whatsappReceiptTimeoutMs: 60 * 60_000, smsPerSecond: 100 };

const lazy = <T extends object>(make: () => T): T => new Proxy({} as T, { get: (_t, p) => (make() as any)[p] });

export function buildModule(name: string, deps: Deps, ep: Endpoints, extra: { redis?: Redis; history?: HistorySource; tuning?: Tuning; post?: any } = {}): ServiceModule {
  const tuning = extra.tuning ?? DEFAULT_TUNING;
  switch (name) {
    case 'registration':
      return registrationModule(deps, lazy(() => httpGateway(ep.paymentSim())), {
        get callbackUrl() { return ep.paymentCallback(); }, gatewaySecret: ep.gatewaySecret,
      });
    case 'allocation':
      return allocationModule(deps, { get publicUrl() { return ep.publicUrl(); } });
    case 'scanning':
      return scanningModule(deps);
    case 'scoring':
      return scoringModule(deps);
    case 'results':
      return resultsModule(deps, { cache: extra.redis, history: extra.history });
    case 'notification':
      return notificationModule(deps, {
        sms: lazy(() => httpMessageVendor(ep.smsSim())), whatsapp: lazy(() => httpMessageVendor(ep.whatsappSim())),
        smsReceiptTimeoutMs: tuning.smsReceiptTimeoutMs, whatsappReceiptTimeoutMs: tuning.whatsappReceiptTimeoutMs,
        smsPerSecond: tuning.smsPerSecond, get publicUrl() { return ep.publicUrl(); }, redis: extra.redis, post: extra.post,
      });
    case 'audit':
      return auditModule(deps);
    default:
      throw new Error(`unknown service ${name}`);
  }
}

/** Process roles. A service role runs the API + event consumers + sweepers; a worker role runs job queues only. */
export const ROLES: Record<string, { service: string; kind: 'service' | 'worker'; queues?: string[] }> = {
  registration: { service: 'registration', kind: 'service' },
  'refund-worker': { service: 'registration', kind: 'worker', queues: ['jobs.refunds'] },
  allocation: { service: 'allocation', kind: 'service' },
  'allocation-worker': { service: 'allocation', kind: 'worker', queues: ['jobs.allocation'] },
  'admitcard-worker': { service: 'allocation', kind: 'worker', queues: ['jobs.admitcard'] },
  scanning: { service: 'scanning', kind: 'service' },
  'ingest-worker': { service: 'scanning', kind: 'worker', queues: ['jobs.ingest'] },
  scoring: { service: 'scoring', kind: 'service' },
  'scoring-worker': { service: 'scoring', kind: 'worker', queues: ['jobs.scoring'] },
  results: { service: 'results', kind: 'service' },
  notification: { service: 'notification', kind: 'service' },
  'notify-worker': { service: 'notification', kind: 'worker', queues: ['jobs.notify.sms', 'jobs.notify.whatsapp'] },
  audit: { service: 'audit', kind: 'service' },
};
