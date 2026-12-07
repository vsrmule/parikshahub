import { sha256 } from '../../shared/hash.js';

/**
 * Fingerprint of the scoreable sheets of a shift. Scanning announces it when it
 * closes a shift; scoring computes the same thing over its own copy to know it
 * has caught up with every scanning event (shared as a contract, not as data).
 */
export function scoreableFingerprint(rows: { sheetId: string; answers: string }[]) {
  return sha256(rows.map((r) => `${r.sheetId}:${r.answers}`).sort().join('\n'));
}
