import { describe, it, expect } from 'vitest';
import { SCENARIOS } from '../src/scenarios/scenarios.js';
import { platform } from './helpers.js';

/**
 * Every scenario from the brief, end to end through the public API against a
 * fresh in-process platform, with its faults injected, then every invariant
 * checked (each scenario ends with GET /api/admin/invariants).
 */
const only = process.env.SCENARIOS ? process.env.SCENARIOS.split(',').map(Number) : Object.keys(SCENARIOS).map(Number);

describe('scenarios', () => {
  for (const id of only) {
    it(`S${id}: ${SCENARIOS[id].title}`, { timeout: 600_000 }, async () => {
      const { p, ctx } = await platform({ seed: 100 + id });
      try {
        const out = await SCENARIOS[id].run(ctx);
        expect(out.invariants).toBeGreaterThan(0);
      } finally {
        await p.stop();
      }
    });
  }
});
