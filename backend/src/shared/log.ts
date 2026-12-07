import pino from 'pino';
import { currentTraceId } from './trace.js';

export const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { role: process.env.ROLE ?? 'test' },
  mixin: () => ({ traceId: currentTraceId() }),
});
