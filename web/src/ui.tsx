import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from './api';

export function useLoad<T>(path: string | null, deps: unknown[] = [], everyMs?: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!path) return;
    try { setData(await api<T>('GET', path)); setError(null); } catch (e) { setError((e as Error).message); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, ...deps]);
  useEffect(() => {
    void load();
    if (!everyMs) return;
    const t = setInterval(() => void load(), everyMs);
    return () => clearInterval(t);
  }, [load, everyMs]);
  return { data, error, reload: load };
}

/** A button that runs an action and shows its result or error underneath. */
export function Action({ label, run, confirm }: { label: string; run: () => Promise<unknown>; confirm?: string }) {
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <span className="action">
      <button disabled={busy} onClick={async () => {
        if (confirm && !window.confirm(confirm)) return;
        setBusy(true);
        try { const r = await run(); setOut({ ok: true, text: r === undefined ? 'done' : JSON.stringify(r, null, 1).slice(0, 400) }); }
        catch (e) { setOut({ ok: false, text: (e as Error).message }); }
        finally { setBusy(false); }
      }}>{busy ? '…' : label}</button>
      {out && <code className={out.ok ? 'ok' : 'err'}>{out.text}</code>}
    </span>
  );
}

export function Card({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return <section className="card"><header><h2>{title}</h2>{right}</header>{children}</section>;
}

export function Json({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

export function Table({ rows, cols }: { rows: any[]; cols?: string[] }) {
  if (!rows?.length) return <p className="muted">Nothing yet.</p>;
  const c = cols ?? Object.keys(rows[0]);
  return (
    <table>
      <thead><tr>{c.map((k) => <th key={k}>{k}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{c.map((k) => <td key={k}>{typeof r[k] === 'object' && r[k] !== null ? JSON.stringify(r[k]) : String(r[k] ?? '')}</td>)}</tr>)}</tbody>
    </table>
  );
}

export function Field({ label, value, onChange, type = 'text', placeholder }: { label: string; value: string; onChange: (v: string) => void; type?: string; placeholder?: string }) {
  return <label className="field"><span>{label}</span><input type={type} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} /></label>;
}
