// End-to-end over real HTTP: the Worker's lead push against the local mock receiver
// (scripts/mock-lead-receiver.mjs), which enforces docs/lead-contract.md (contract v1.3).
// It follows the contract's own test list. Made-up people only, bound to 127.0.0.1, nothing kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleContact } from '../src/worker/contact.ts';
import { resetTokenCache } from '../src/worker/google.ts';
import { LEAD_TIMEOUT_MS, leadBody, leadEnvelope, postLead, pushLead, runLeadRetry, type LeadRow } from '../src/worker/lead.ts';
import { goodInput, liveEnv, makeWorld, post } from './helpers.ts';
// @ts-ignore plain .mjs helper
import { startMock } from '../scripts/mock-lead-receiver.mjs';

const KEY = 'cd'.repeat(32); // made up, 64 hex characters
const OTHER = 'ef'.repeat(32);
const T0 = Date.parse('2026-11-03T15:00:00Z');
let clock = T0;
let mock: { url: string; store: { leads: Map<string, any>; mode: string }; close: () => Promise<void> };

before(async () => {
  mock = await startMock({ key: KEY, clock: () => clock });
});
after(async () => {
  await mock.close();
});

const quiet = async <T>(f: () => Promise<T>) => { const o = console.error; console.error = () => {}; try { return await f(); } finally { console.error = o; } };
const rows = (env: ReturnType<typeof liveEnv>) => env.sqlite.prepare('SELECT * FROM submissions ORDER BY created_at').all() as Record<string, any>[];
const alerts = (calls: { url: string }[]) => calls.filter((c) => c.url === 'https://hb.example/fail').length;
const gmail = (calls: { url: string }[]) => calls.filter((c) => c.url.includes('gmail.googleapis.com'));
const intake = { how: 'accident', when: 'sixMonths', work: 'virginia', surgery: 'yes', missedWork: 'yes' };
const sample = (o: Partial<LeadRow> = {}): LeadRow => ({ id: 'mock-lead-0001', created_at: new Date(T0).toISOString(), name: 'Sam Example', phone: '(804) 555-0101', email: 'sam@example.com', message: 'x', answers: JSON.stringify(intake), route: 'priority', ...o });

// makeWorld's stand-ins for Google and Turnstile, but real HTTP to the mock receiver.
function world(at: number, url?: string) {
  const w = makeWorld({ now: new Date(at).toISOString() });
  const inner = w.deps.fetch;
  w.deps.fetch = ((u: string, init?: RequestInit) => (String(u).startsWith('http://127.0.0.1') ? fetch(u, init) : inner(u, init))) as typeof fetch;
  return { ...w, env: (key = KEY) => liveEnv({ INTAKE_URL: url ?? mock.url, INTAKE_SECRET: key }) };
}
function fresh() {
  mock.store.leads.clear();
  mock.store.mode = '';
  clock = T0;
  resetTokenCache();
}
// A hand-built post, for the cases the Worker itself would never send.
async function raw(body: string) {
  const res = await fetch(mock.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return [res.status, await res.json()] as const;
}
const sign = (ts: number, payload: string, key = KEY) => createHmac('sha256', Buffer.from(key, 'hex')).update(`${ts}.${payload}`).digest('hex');
const envelope = (payload: string, ts = Math.floor(clock / 1000)) => JSON.stringify({ v: 1, ts, payload, sig: sign(ts, payload) });

test('mock: a good post is saved once with the contract fields and answers ok with the same id', async () => {
  fresh();
  const w = world(T0);
  const env = w.env();
  const res = await quiet(() => handleContact(post(goodInput({ intake, message: 'Fell off a ladder.' })), env, w.deps));
  assert.equal(res.status, 200);
  const [row] = rows(env);
  assert.equal(row.lead_status, 'sent');
  assert.equal(mock.store.leads.size, 1);
  const saved = mock.store.leads.get(row.id);
  assert.equal(saved.siteClass, 'priority');
  assert.equal(saved.submittedAt, '2026-11-03T15:00:00.000Z');
  assert.equal(saved.message, 'Fell off a ladder.');
});

test('mock: the same submissionId again with a new ts and sig answers 200 ok and there is still one lead', async () => {
  fresh();
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  const [row] = rows(env);
  env.sqlite.prepare("UPDATE submissions SET lead_status = 'failed' WHERE id = ?").run(row.id);
  clock = T0 + 60_000;
  assert.equal(await quiet(() => pushLead(env, world(clock).deps, row as LeadRow)), true);
  assert.equal(rows(env)[0].lead_status, 'sent');
  assert.equal(mock.store.leads.size, 1);
});

test('mock: a wrong secret is refused 401 bad_signature, and the Worker alarms', async () => {
  fresh();
  const w = world(T0);
  const env = w.env(OTHER);
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'http_401']);
  assert.equal(alerts(w.calls), 1);
  assert.equal(mock.store.leads.size, 0);
  assert.deepEqual(await raw(await leadEnvelope(OTHER, clock, sample())), [401, { ok: false, error: 'bad_signature' }]);
});

test('mock: a ts 10 minutes old is refused 401 stale', async () => {
  fresh();
  clock = T0 + 10 * 60_000; // the receiver's clock is 10 minutes ahead of the Worker's
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.equal(rows(env)[0].lead_detail, 'http_401');
  assert.equal(mock.store.leads.size, 0);
  assert.deepEqual(await raw(await leadEnvelope(KEY, T0, sample())), [401, { ok: false, error: 'stale' }]);
});

test('mock: a payload re-serialized after signing is refused 401 bad_signature', async () => {
  fresh();
  const e = JSON.parse(await leadEnvelope(KEY, clock, sample()));
  e.payload = JSON.stringify(JSON.parse(e.payload), null, 1); // same fields, different bytes
  assert.deepEqual(await raw(JSON.stringify(e)), [401, { ok: false, error: 'bad_signature' }]);
});

test('mock: an extra key, a missing acknowledged, or an unknown pick-list value is refused 400 bad_payload', async () => {
  fresh();
  const base = leadBody(sample());
  const { acknowledged: _a, ...noAck } = base;
  for (const fields of [{ ...base, employer: 'x' }, noAck, { ...base, when: 'lastWeek' }]) {
    assert.deepEqual(await raw(envelope(JSON.stringify(fields))), [400, { ok: false, error: 'bad_payload' }]);
  }
  assert.equal(mock.store.leads.size, 0);
  // The Worker gives a 400 up at once (no retry).
  const w = world(T0);
  assert.deepEqual(await postLead(w.env(), w.deps, sample({ answers: '{"how":"bogus"}' })), { ok: false, code: 'http_400' });
});

test('mock: a body over 32,000 bytes is refused 413', async () => {
  fresh();
  assert.deepEqual(await raw(envelope(JSON.stringify({ ...leadBody(sample()), message: 'a'.repeat(32_100) }))), [413, { ok: false, error: 'bad_payload' }]);
});

test('mock: a broken envelope is refused 401 bad_signature (nothing in it can be trusted)', async () => {
  fresh();
  assert.deepEqual(await raw('not json'), [401, { ok: false, error: 'bad_signature' }]);
  assert.deepEqual(await raw(JSON.stringify({ v: 2, ts: 1, payload: '{}', sig: 'x' })), [401, { ok: false, error: 'bad_signature' }]);
});

test('mock: a worst-case 5,000-character message (all quote marks) fits under the 32,000-byte cap', async () => {
  fresh();
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput({ intake, message: '"'.repeat(5000) })), env, w.deps));
  assert.equal(rows(env)[0].lead_status, 'sent');
});

test('mock: a 5,000-character message is saved whole', async () => {
  fresh();
  const long = 'a'.repeat(5000);
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput({ intake, message: long })), env, w.deps));
  assert.equal(mock.store.leads.get(rows(env)[0].id).message, long);
});

test('mock: a wrong URL still thanks the visitor, keeps the row, sends the email, and the retry delivers once fixed', async () => {
  fresh();
  const w = world(T0, mock.url.replace('/lead', '/wrong'));
  const env = w.env();
  const res = await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.equal(res.status, 200);
  assert.equal(gmail(w.calls).length, 1);
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'http_404']);
  (env as any).INTAKE_URL = mock.url; // the setting is corrected
  clock = T0 + 15 * 60_000;
  assert.deepEqual(await quiet(() => runLeadRetry(env, world(clock).deps)), { sent: 1, failed: 0 });
  assert.equal(mock.store.leads.size, 1);
});

test('mock: no answer within the time limit is a network failure, retried later', { timeout: LEAD_TIMEOUT_MS + 10_000 }, async () => {
  fresh();
  mock.store.mode = 'slow';
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'network']);
  mock.store.mode = '';
});

test('mock: rate_limited (429) and server_error (503) wait 5 minutes, then deliver on the 15-minute cron with a fresh ts and sig', async () => {
  for (const mode of ['busy', 'down']) {
    fresh();
    mock.store.mode = mode;
    const w = world(T0);
    const env = w.env();
    await quiet(() => handleContact(post(goodInput()), env, w.deps));
    assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', mode === 'busy' ? 'http_429' : 'http_503']);
    assert.equal(alerts(w.calls), 0, mode);
    mock.store.mode = '';
    clock = T0 + 3 * 60_000; // too soon: left alone
    assert.deepEqual(await quiet(() => runLeadRetry(env, world(clock).deps)), { sent: 0, failed: 0 });
    clock = T0 + 15 * 60_000; // delivered, inside the receiver's window
    assert.deepEqual(await quiet(() => runLeadRetry(env, world(clock).deps)), { sent: 1, failed: 0 });
    const [row] = rows(env);
    assert.deepEqual([row.lead_status, row.lead_tries], ['sent', 2]);
    assert.equal(mock.store.leads.get(row.id).submittedAt, '2026-11-03T15:00:00.000Z'); // the true submit time survives
  }
});
