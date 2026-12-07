import { useState } from 'react';
import { api, download } from '../api';
import { Action, Card, Field, Json, Table, useLoad } from '../ui';
import { ResultView } from './Public';

export function Candidate() {
  const me = useLoad<any>('/api/registration/applicants/me', [], 10000);
  const card = useLoad<any>('/api/results/admit-cards/me', [], 5000);
  const pays = useLoad<any[]>('/api/registration/payments/mine', [], 5000);
  const objs = useLoad<any[]>('/api/registration/objections/mine', [], 10000);
  const prov = useLoad<any[]>('/api/results/provisional/me', [], 15000);
  const result = useLoad<any>('/api/results/results/me', [], 15000);
  const [q, setQ] = useState('1');
  const [claim, setClaim] = useState('A');
  const m = me.data;
  return (
    <>
      <Card title="My application">
        {m ? (
          <table className="kv"><tbody>
            <tr><th>Application</th><td>{m.application_no} — {m.name}</td></tr>
            <tr><th>Exam fee</th><td>{m.fee_status}</td></tr>
            <tr><th>Roll number / shift</th><td>{m.roll_no ?? 'not allocated yet'} {m.shift ? `/ shift ${m.shift}` : ''}</td></tr>
            <tr><th>District preferences</th><td>{m.district_prefs?.join(', ')}</td></tr>
          </tbody></table>
        ) : <p>{me.error ?? 'Loading…'}</p>}
        {m?.fee_status === 'unpaid' && <Action label="Pay ₹500 exam fee" run={() => api('POST', '/api/registration/payments/exam-fee')} />}
        <Table rows={pays.data ?? []} cols={['purpose', 'amount_paise', 'status', 'created_at', 'refund_status', 'refund_reason']} />
      </Card>

      <Card title="Admit card">
        {card.data ? (
          <>
            <p><b>{card.data.state}</b> — {card.data.message ?? (card.data.card ? `Roll ${card.data.card.rollNo}, ${card.data.card.centreName} (${card.data.card.district}), shift ${card.data.card.shift}, seat ${card.data.card.seatNo}, card v${card.data.cardVersion}` : '')}</p>
            {card.data.run && <progress max={card.data.run.current_total} value={card.data.run.ready} />}
            {card.data.state === 'ready' && <>
              <Action label="Download PDF" run={() => download('/api/results/admit-cards/me/pdf', 'admit-card.pdf')} />
              <a href={card.data.card.verify} target="_blank" rel="noreferrer">Check validity (what the QR code shows)</a>
            </>}
          </>
        ) : <p className="muted">{card.error}</p>}
        <p>Update photo (a new card is issued and the old one becomes invalid):</p>
        <input type="file" accept="image/*" onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          const b64 = btoa(String.fromCharCode(...new Uint8Array(await f.arrayBuffer())));
          await api('PUT', '/api/registration/applicants/me/photo', { imageBase64: b64 });
          alert('Photo updated; your admit card is being re-issued.');
        }} />
      </Card>

      <Card title="Provisional score & answer-key objections">
        <Table rows={prov.data ?? []} cols={['keyVersion', 'keyStage', 'raw', 'correct', 'wrong', 'blank', 'dropped']} />
        <div className="row">
          <Field label="Question" value={q} onChange={setQ} />
          <Field label="Correct option should be" value={claim} onChange={setClaim} />
          <Action label="File objection (₹100)" run={() => api('POST', '/api/registration/objections', { questionNo: Number(q), claimedAnswer: claim })} />
        </div>
        <Table rows={objs.data ?? []} cols={['question_no', 'claimed_answer', 'status', 'refund_status']} />
      </Card>

      {result.data ? <ResultView r={result.data} /> : <Card title="Result"><p className="muted">{result.error}</p></Card>}
      <Card title="My answer sheet"><Action label="Show my scanned sheet" run={() => api('GET', '/api/scanning/sheets/mine').then((s) => ({ sheetId: s.sheetId, status: s.status, answers: s.answers }))} /></Card>
      {m && <details><summary>raw</summary><Json value={m} /></details>}
    </>
  );
}
