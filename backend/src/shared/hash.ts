import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Canonical JSON: keys sorted, so equal data always hashes the same. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

export function hmacSign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function hmacVerify(secret: string, payload: string, sig: string): boolean {
  const expected = Buffer.from(hmacSign(secret, payload), 'hex');
  const got = Buffer.from(sig, 'hex');
  return expected.length === got.length && timingSafeEqual(expected, got);
}
