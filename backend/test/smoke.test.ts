import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startInProcess, type InProcess } from '../src/platform/inprocess.js';
import { Api, eventually } from '../src/client/api.js';

let p: InProcess;
beforeAll(async () => { p = await startInProcess(); });
afterAll(async () => { await p?.stop(); });

describe('smoke', () => {
  it('registers and pays', async () => {
    const api = new Api(p.url);
    const reg = await api.ok('POST', '/api/registration/applicants', {
      name: 'Asha Rao', dob: '2000-01-02', phone: '9000000001', email: 'a@example.test', districtPrefs: ['D01', 'D02', 'D03'], password: 'pw1234',
    });
    api.tokens.c = reg.token;
    const pay = await api.ok('POST', '/api/registration/payments/exam-fee', undefined, { as: 'c' });
    expect(pay.status).toBe('pending');
    const me = await eventually('fee paid', async () => {
      const m = await api.ok('GET', '/api/registration/applicants/me', undefined, { as: 'c' });
      return m.fee_status === 'paid' && m;
    }, 10_000);
    expect(me.fee_status).toBe('paid');
    await p.settle();
    const [c] = await p.dbs.allocation.query(`SELECT fee_ok FROM candidates`);
    expect(c.fee_ok).toBe(true);
  });
});
