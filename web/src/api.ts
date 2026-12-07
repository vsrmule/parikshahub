// Thin client for the gateway. The session (token + who) lives in localStorage.
export interface Session { token: string; role: string; name: string; applicantId?: string }

export const session = {
  get(): Session | null { const s = localStorage.getItem('ph.session'); return s ? JSON.parse(s) : null; },
  set(s: Session | null) { if (s) localStorage.setItem('ph.session', JSON.stringify(s)); else localStorage.removeItem('ph.session'); },
};

export class ApiError extends Error { constructor(public status: number, message: string, public body?: unknown) { super(message); } }

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const s = session.get();
  const headers: Record<string, string> = {};
  if (s) headers.authorization = `Bearer ${s.token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new ApiError(res.status, (data as any)?.error ?? `HTTP ${res.status}`, data);
  return data as T;
}

export async function download(path: string, filename: string) {
  const s = session.get();
  const res = await fetch(path, { headers: s ? { authorization: `Bearer ${s.token}` } : {} });
  if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
