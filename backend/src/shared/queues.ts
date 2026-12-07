/**
 * Work queues. Declared identically by producers and consumers (RabbitMQ
 * refuses mismatched arguments), so the definitions live here.
 */
export const JOBS = {
  allocation: { name: 'jobs.allocation', maxPriority: 0, maxAttempts: 3 },
  admitCard: { name: 'jobs.admitcard', maxPriority: 10, maxAttempts: 6 },
  ingest: { name: 'jobs.ingest', maxPriority: 0, maxAttempts: 5 },
  scoring: { name: 'jobs.scoring', maxPriority: 10, maxAttempts: 6 },
  refunds: { name: 'jobs.refunds', maxPriority: 0, maxAttempts: 10 },
  sms: { name: 'jobs.notify.sms', maxPriority: 10, maxAttempts: 8 },
  whatsapp: { name: 'jobs.notify.whatsapp', maxPriority: 10, maxAttempts: 8 },
  webhook: { name: 'jobs.notify.webhook', maxPriority: 0, maxAttempts: 40 },
} as const;

export const PRIORITY = { bulk: 1, urgent: 9 } as const;

export function jobQueueSpec(name: string) {
  return Object.values(JOBS).find((j) => j.name === name);
}
