/**
 * Small HTTP client for the platform's public interface (the gateway). The
 * scenario runner, the hub simulator, the seeder and the load test all go
 * through this: they exercise the documented interfaces, nothing internal.
 */
export interface Res<T = any> { status: number; body: T; headers: Headers }

export class Api {
  tokens: Record<string, string> = {};
  constructor(public base: string, public traceId?: string) {}

  async req<T = any>(method: string, path: string, body?: unknown, o: { as?: string; token?: string; raw?: Buffer; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Res<T>> {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    const token = o.token ?? (o.as ? this.tokens[o.as] : undefined);
    if (token) headers.authorization = `Bearer ${token}`;
    if (this.traceId) headers['x-trace-id'] = this.traceId;
    let payload: any;
    if (o.raw) { payload = o.raw; headers['content-type'] = 'application/octet-stream'; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    const res = await fetch(`${this.base}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(o.timeoutMs ?? 60_000) });
    const ct = res.headers.get('content-type') ?? '';
    const out = ct.includes('json') ? await res.json() : ct.includes('pdf') ? Buffer.from(await res.arrayBuffer()) : await res.text();
    return { status: res.status, body: out as T, headers: res.headers };
  }

  async ok<T = any>(method: string, path: string, body?: unknown, o: Parameters<Api['req']>[3] = {}): Promise<T> {
    const r = await this.req<T>(method, path, body, o);
    if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }

  async loginStaff(username: string, password: string) {
    const r = await this.ok('POST', '/api/auth/staff', { username, password });
    this.tokens[username] = r.token;
    return r.token as string;
  }

  async loginCandidate(applicationNo: string, password: string) {
    const r = await this.ok('POST', '/api/registration/auth/login', { applicationNo, password });
    this.tokens[applicationNo] = r.token;
    return r.token as string;
  }
}

export async function eventually<T>(what: string, fn: () => Promise<T | undefined | false>, timeoutMs = 60_000, everyMs = 100): Promise<T> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) { last = e; }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}${last ? ` (last error: ${(last as Error).message})` : ''}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
