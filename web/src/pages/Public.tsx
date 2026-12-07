import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, session } from '../api';
import { Card, Field, Json, useLoad } from '../ui';

export function Login() {
  const nav = useNavigate();
  const [appNo, setAppNo] = useState('');
  const [pw, setPw] = useState('');
  const [user, setUser] = useState('admin');
  const [spw, setSpw] = useState('');
  const [err, setErr] = useState('');
  return (
    <div className="grid2">
      <Card title="Candidate login">
        <Field label="Application number" value={appNo} onChange={setAppNo} placeholder="APP420000001" />
        <Field label="Password" type="password" value={pw} onChange={setPw} />
        <button onClick={async () => {
          try {
            const r = await api('POST', '/api/registration/auth/login', { applicationNo: appNo, password: pw });
            session.set({ token: r.token, role: 'candidate', name: appNo, applicantId: r.applicantId });
            nav('/candidate');
          } catch (e) { setErr((e as Error).message); }
        }}>Log in</button>
        <p className="muted">New applicant? <a href="/apply">Apply here</a>.</p>
      </Card>
      <Card title="Staff login">
        <label className="field"><span>User</span>
          <select value={user} onChange={(e) => setUser(e.target.value)}>
            {['admin', 'controller', 'finance', 'expert', 'reviewer', 'helpdesk', 'hub-HUB01', 'centre-C0101', 'dept-DEPT01'].map((u) => <option key={u}>{u}</option>)}
          </select>
        </label>
        <Field label="Password" type="password" value={spw} onChange={setSpw} />
        <button onClick={async () => {
          try {
            const r = await api('POST', '/api/auth/staff', { username: user, password: spw });
            session.set({ token: r.token, role: r.principal.role, name: user });
            nav(`/${r.principal.role === 'department' ? 'department' : r.principal.role === 'reviewer' ? 'review' : 'staff'}`);
          } catch (e) { setErr((e as Error).message); }
        }}>Log in</button>
      </Card>
      {err && <p className="err">{err}</p>}
    </div>
  );
}

export function Apply() {
  const nav = useNavigate();
  const [f, setF] = useState({ name: '', dob: '', phone: '', email: '', d1: 'D01', d2: 'D02', d3: 'D03', password: '', category: 'GEN', groundFloor: false, scribe: false });
  const [err, setErr] = useState('');
  const set = (k: string) => (v: string) => setF({ ...f, [k]: v });
  return (
    <Card title="Apply for the 2026 Combined Written Examination">
      <div className="grid2">
        <Field label="Full name" value={f.name} onChange={set('name')} />
        <Field label="Date of birth" type="date" value={f.dob} onChange={set('dob')} />
        <Field label="Mobile" value={f.phone} onChange={set('phone')} />
        <Field label="Email" value={f.email} onChange={set('email')} />
        <Field label="District preference 1" value={f.d1} onChange={set('d1')} />
        <Field label="District preference 2" value={f.d2} onChange={set('d2')} />
        <Field label="District preference 3" value={f.d3} onChange={set('d3')} />
        <Field label="Category (GEN / SC / ST / EWS / PWD)" value={f.category} onChange={set('category')} />
        <label className="field"><span>Needs a ground-floor seat</span><input type="checkbox" checked={f.groundFloor} onChange={(e) => setF({ ...f, groundFloor: e.target.checked })} /></label>
        <label className="field"><span>Needs a scribe</span><input type="checkbox" checked={f.scribe} onChange={(e) => setF({ ...f, scribe: e.target.checked })} /></label>
        <Field label="Choose a password" type="password" value={f.password} onChange={set('password')} />
      </div>
      <button onClick={async () => {
        try {
          const r = await api('POST', '/api/registration/applicants', {
            name: f.name, dob: f.dob, phone: f.phone, email: f.email, category: f.category, districtPrefs: [f.d1, f.d2, f.d3],
            groundFloor: f.groundFloor, scribe: f.scribe, password: f.password,
          });
          session.set({ token: r.token, role: 'candidate', name: r.applicationNo, applicantId: r.id });
          alert(`Your application number is ${r.applicationNo}. Keep it safe.`);
          nav('/candidate');
        } catch (e) { setErr(JSON.stringify((e as any).body ?? (e as Error).message)); }
      }}>Submit application</button>
      {err && <p className="err">{err}</p>}
    </Card>
  );
}

export function ResultLookup() {
  const [roll, setRoll] = useState('');
  const [dob, setDob] = useState('');
  const [res, setRes] = useState<any>(null);
  const [err, setErr] = useState('');
  const meta = useLoad<any>('/api/results/results/meta', [], 15000);
  return (
    <>
      <Card title="Results">
        {meta.data?.current
          ? <p>Published: revision {meta.data.current.revision} at {new Date(meta.data.current.publishedAt).toLocaleString()} — {meta.data.current.reason}</p>
          : <p className="muted">{meta.data?.next ? `Results will be published at ${new Date(meta.data.next.publishAt).toLocaleString()}.` : 'Results are not published yet.'}</p>}
        <div className="row">
          <Field label="Roll number" value={roll} onChange={setRoll} />
          <Field label="Date of birth" type="date" value={dob} onChange={setDob} />
          <button onClick={async () => {
            setErr(''); setRes(null);
            try { setRes(await api('POST', '/api/results/results/lookup', { rollNo: roll, dob })); } catch (e) { setErr((e as Error).message); }
          }}>Check result</button>
        </div>
        {err && <p className="err">{err}</p>}
      </Card>
      {res && <ResultView r={res} />}
    </>
  );
}

export function ResultView({ r }: { r: any }) {
  const x = r.result;
  return (
    <Card title={`Result — revision ${r.revision}`}>
      <table className="kv"><tbody>
        <tr><th>Status</th><td>{x.status}{x.flagReason ? ` (${x.flagReason})` : ''}</td></tr>
        <tr><th>Raw marks</th><td>{x.raw ?? '—'} ({x.correct} correct, {x.wrong} wrong, {x.blank} blank, {x.dropped} dropped)</td></tr>
        <tr><th>Normalised</th><td>{x.normalised ?? '—'}</td></tr>
        <tr><th>Rank</th><td>{x.rank ?? '—'}</td></tr>
        <tr><th>Selected for</th><td>{x.selectedDepartment ?? 'not selected'}</td></tr>
        <tr><th>Trace</th><td>sheet {x.trace.sheetId} · answer key v{x.trace.answerKeyVersion} · normalisation v{x.trace.normalisationVersion}</td></tr>
      </tbody></table>
      {x.whyMarksChanged && (
        <>
          <h3>Why your marks changed since the provisional key</h3>
          <p>Provisional key v{x.whyMarksChanged.provisionalKeyVersion}: {x.whyMarksChanged.provisionalRaw} → final key v{x.whyMarksChanged.finalKeyVersion}: {x.whyMarksChanged.finalRaw}</p>
          {x.whyMarksChanged.questions.length === 0 ? <p className="muted">No question that you answered changed.</p> : (
            <table><thead><tr><th>Q</th><th>Your answer</th><th>What changed</th><th>Marks</th></tr></thead>
              <tbody>{x.whyMarksChanged.questions.map((q: any) => <tr key={q.question}><td>{q.question}</td><td>{q.yourAnswer}</td><td>{q.change}</td><td>{q.marksDelta > 0 ? '+' : ''}{q.marksDelta}</td></tr>)}</tbody></table>
          )}
        </>
      )}
      {r.history.length > 1 && (
        <>
          <h3>Revisions of this result</h3>
          <table><thead><tr><th>Revision</th><th>Published</th><th>Reason</th><th>Normalised</th><th>Rank</th></tr></thead>
            <tbody>{r.history.map((h: any) => <tr key={h.revision}><td>{h.revision}</td><td>{new Date(h.publishedAt).toLocaleString()}</td><td>{h.reason}</td><td>{h.normalised}</td><td>{h.rank}</td></tr>)}</tbody></table>
        </>
      )}
    </Card>
  );
}

export function Verify() {
  const { token } = useParams();
  const v = useLoad<any>(`/api/results/verify/${token}`);
  if (v.error) return <Card title="Admit card check"><p className="err big">INVALID — {v.error}</p></Card>;
  if (!v.data) return <p>Checking…</p>;
  return (
    <Card title="Admit card check">
      <p className={v.data.valid ? 'ok big' : 'err big'}>{v.data.status}{v.data.reason ? ` — ${v.data.reason}` : ''}</p>
      {v.data.card && <Json value={v.data.card} />}
    </Card>
  );
}
