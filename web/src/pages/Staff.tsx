import { useState } from 'react';
import { api } from '../api';
import { Action, Card, Field, Json, Table, useLoad } from '../ui';

/** One operations console; panels show what the logged-in role may do (the API enforces it). */
export function Staff({ role }: { role: string }) {
  const admin = role === 'admin';
  return (
    <>
      {(admin || role === 'controller') && <Operations />}
      {(admin || role === 'controller' || role === 'expert') && <Scoring role={role} />}
      {(admin || role === 'finance') && <Finance />}
      {(admin || role === 'helpdesk') && <Helpdesk />}
      {admin && <Platform />}
      {role === 'centre' && <Roster />}
      {role === 'hub' && <Card title="Scanning hub"><p>Hubs upload through the API (see docs/openapi.yaml, /api/scanning/hub/*) or the hub simulator.</p></Card>}
    </>
  );
}

function Operations() {
  const progress = useLoad<any>('/api/allocation/admin/admit-cards/progress', [], 3000);
  const centres = useLoad<any[]>('/api/allocation/admin/centres', [], 10000);
  const scan = useLoad<any>('/api/scanning/admin/scanning/status', [], 5000);
  const [centre, setCentre] = useState('');
  const [runId, setRunId] = useState('');
  return (
    <>
      <Card title="Allocation & admit cards">
        <div className="row">
          <Action label="Run allocation" run={async () => { const r = await api('POST', '/api/allocation/admin/allocation/runs', { mode: 'commit' }); setRunId(r.runId); return r; }} />
          <Action label="Re-run (verify identical)" run={async () => { const r = await api('POST', '/api/allocation/admin/allocation/runs', { mode: 'verify' }); setRunId(r.runId); return r; }} />
          {runId && <Action label="Run status" run={() => api('GET', `/api/allocation/admin/allocation/runs/${runId}`)} />}
          <Action label="Release admit cards" run={() => api('POST', '/api/allocation/admin/admit-cards/release', {})} />
        </div>
        {progress.data && <p>Cards: {progress.data.ready} ready, {progress.data.pending} pending ({progress.data.urgent_pending} urgent), {progress.data.revoked} revoked</p>}
        <div className="row">
          <Field label="Cancel centre" value={centre} onChange={setCentre} placeholder="C0101" />
          <Action label="Cancel centre & move candidates" confirm={`Cancel centre ${centre}?`} run={() => api('POST', `/api/allocation/admin/centres/${centre}/cancel`, { reason: 'Cancelled by controller' })} />
        </div>
        <details><summary>Centres ({centres.data?.length ?? 0})</summary><Table rows={centres.data ?? []} cols={['id', 'district', 'capacity', 'ground_floor_seats', 'scribe_seats', 'status', 'occupancy']} /></details>
      </Card>
      <Card title="Scanning">
        {scan.data && <><Table rows={scan.data.sheets} /><Table rows={scan.data.shifts} /></>}
      </Card>
    </>
  );
}

function Scoring({ role }: { role: string }) {
  const st = useLoad<any>('/api/scoring/admin/scoring/status', [], 4000);
  const [shift, setShift] = useState('1');
  const [answers, setAnswers] = useState('');
  const [dropped, setDropped] = useState('');
  const [stage, setStage] = useState('provisional');
  const [deadline, setDeadline] = useState('');
  const [publishAt, setPublishAt] = useState('');
  const [reason, setReason] = useState('Final result');
  const key = () => ({
    shift: Number(shift), stage, reason: stage === 'provisional' ? 'provisional key' : 'final key after objections',
    objectionDeadline: deadline ? new Date(deadline).toISOString() : undefined,
    questions: Array.from({ length: 150 }, (_, i) => ({ q: i + 1, accept: [answers[i] ?? 'A'], dropped: dropped.split(',').map(Number).includes(i + 1) })),
  });
  return (
    <Card title="Answer keys, scoring & publication">
      {st.data && <Table rows={st.data.shifts.map((s: any) => ({ shift: s.shift, ready: s.ready, scored: `${s.scored}/${s.scoreable}`, problems: s.problems.join('; ') }))} />}
      <h3>Publish a key ({role})</h3>
      <div className="row">
        <Field label="Shift" value={shift} onChange={setShift} />
        <label className="field"><span>Stage</span><select value={stage} onChange={(e) => setStage(e.target.value)}><option>provisional</option><option>final</option></select></label>
        <Field label="Objections close (provisional)" type="datetime-local" value={deadline} onChange={setDeadline} />
        <Field label="Dropped questions (comma)" value={dropped} onChange={setDropped} />
      </div>
      <Field label="150 answers, e.g. ABCD…" value={answers} onChange={(v) => setAnswers(v.toUpperCase().replace(/[^ABCD]/g, ''))} />
      <Action label={`Publish ${stage} key (${answers.length}/150)`} run={() => api('POST', '/api/scoring/expert/keys', key())} />
      {role !== 'expert' && <>
        <h3>Publish results</h3>
        <div className="row">
          <Field label="Go live at (whole minute)" type="datetime-local" value={publishAt} onChange={setPublishAt} />
          <Field label="Reason" value={reason} onChange={setReason} />
          <Action label="Schedule revision" run={() => api('POST', '/api/scoring/admin/results/revisions', { publishAt: new Date(publishAt).toISOString(), reason })} />
        </div>
        <Table rows={st.data?.revisions ?? []} cols={['number', 'status', 'publish_at', 'reason', 'ranked', 'blocked_reason']} />
        <details><summary>Normalisation versions</summary><Json value={st.data?.normalisations} /></details>
      </>}
    </Card>
  );
}

function Finance() {
  const s = useLoad<any>('/api/registration/admin/finance/summary', [], 5000);
  return <Card title="Finance">{s.data && <Json value={s.data} />}</Card>;
}

function Helpdesk() {
  const [no, setNo] = useState('');
  const [out, setOut] = useState<any>(null);
  return (
    <Card title="Helpdesk">
      <div className="row">
        <Field label="Application number" value={no} onChange={setNo} />
        <Action label="Look up" run={async () => setOut(await api('GET', `/api/results/helpdesk/candidates/${no}`))} />
      </div>
      {out && <Json value={out} />}
    </Card>
  );
}

function Platform() {
  const inv = useLoad<any>('/api/admin/invariants', [], 10000);
  const alerts = useLoad<any[]>('/api/notification/admin/alerts', [], 5000);
  const notif = useLoad<any>('/api/notification/admin/notifications/summary', [], 5000);
  const clock = useLoad<any>('/api/admin/clock', [], 2000);
  const [trace, setTrace] = useState('');
  const [traceOut, setTraceOut] = useState<any>(null);
  return (
    <>
      <Card title="Invariants" right={inv.data && <b className={inv.data.ok ? 'ok' : 'err'}>{inv.data.ok ? 'ALL HOLD' : 'VIOLATED'}</b>}>
        <Table rows={(inv.data?.checks ?? []).map((c: any) => ({ service: c.service, check: c.name, ok: c.ok ? '✓' : '✗', detail: c.ok ? '' : c.detail }))} />
      </Card>
      <Card title="Platform clock" right={<span>{clock.data?.now}</span>}>
        <div className="row">
          <Action label="+10 min" run={() => api('POST', '/api/admin/clock', { advanceMs: 600_000 })} />
          <Action label="+1 hour" run={() => api('POST', '/api/admin/clock', { advanceMs: 3_600_000 })} />
          <Action label="+1 day" run={() => api('POST', '/api/admin/clock', { advanceMs: 86_400_000 })} />
          <Action label="Reset" run={() => api('POST', '/api/admin/clock', { reset: true })} />
        </div>
      </Card>
      <Card title="Alerts"><Table rows={alerts.data ?? []} cols={['raised_at', 'severity', 'code', 'message']} /></Card>
      <Card title="Notifications">{notif.data && <><Table rows={notif.data.deliveries} /><Table rows={notif.data.departments} /></>}</Card>
      <Card title="Trace a request / job / event">
        <div className="row"><Field label="Trace id (x-trace-id header)" value={trace} onChange={setTrace} /><Action label="Trace" run={async () => setTraceOut(await api('GET', `/api/admin/trace/${trace}`))} /></div>
        {traceOut && <Json value={traceOut} />}
      </Card>
    </>
  );
}

function Roster() {
  const [shift, setShift] = useState('1');
  const r = useLoad<any[]>(`/api/allocation/centre/roster?shift=${shift}`, [shift]);
  return <Card title="Centre roster"><Field label="Shift" value={shift} onChange={setShift} /><Table rows={r.data ?? []} /></Card>;
}

export function Department() {
  const feed = useLoad<any[]>('/api/notification/departments/me/feed?afterSeq=0', [], 10000);
  return (
    <Card title="Selections for my department (signed feed; same items are pushed to our webhook)">
      {(feed.data ?? []).map((f) => (
        <details key={f.seq}><summary>#{f.seq} {f.type} — revision {f.payload.revision}: {f.payload.reason} ({f.payload.selected.length} selected, +{f.payload.added.length} / −{f.payload.removed.length}) — {f.status}</summary>
          <Table rows={f.payload.selected} />
        </details>
      ))}
    </Card>
  );
}

export function Review() {
  const [task, setTask] = useState<any>(null);
  const [answers, setAnswers] = useState('');
  const [roll, setRoll] = useState('');
  const summary = useLoad<any[]>('/api/scanning/review/summary', [task], 5000);
  return (
    <Card title="Sheets needing a person">
      <Table rows={summary.data ?? []} />
      <Action label="Take next sheet" run={async () => {
        const r = await api('POST', '/api/scanning/review/claim', {});
        setTask(r.task); setAnswers(r.task?.omrAnswers ?? ''); setRoll(r.task?.rollNo ?? '');
        return r.task ? r.task.sheetId : 'queue empty';
      }} />
      {task && (
        <>
          <p>Sheet {task.sheetId} — {task.reason}; ambiguous questions: {task.ambiguous.join(', ') || 'none'}</p>
          <div className="bubbles">
            {task.bubbles.map((q: number[], i: number) => (
              <div key={i} className={task.ambiguous.includes(i + 1) ? 'q amb' : 'q'}>
                <span>{i + 1}</span>{q.map((v, j) => <i key={j} title={`${'ABCD'[j]}: ${v}`} style={{ background: `rgb(${255 - v},${255 - v},${255 - v})` }}>{'ABCD'[j]}</i>)}
              </div>
            ))}
          </div>
          <Field label="Roll number" value={roll} onChange={setRoll} />
          <Field label="Answers (150 chars: A-D, - blank, * multiple; replace each ?)" value={answers} onChange={setAnswers} />
          <Action label="Submit reading" run={async () => { await api('POST', `/api/scanning/review/tasks/${task.sheetId}`, { rollNo: roll, answers }); setTask(null); }} />
        </>
      )}
    </Card>
  );
}
