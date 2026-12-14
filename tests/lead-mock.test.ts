// End-to-end over real HTTP: the Worker's lead push against the local mock receiver
// (scripts/mock-lead-receiver.mjs), which enforces docs/lead-contract.md. Made-up people only,
// bound to 127.0.0.1, nothing kept after the test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { handleContact } from '../src/worker/contact.ts';
import { resetTokenCache } from '../src/worker/google.ts';
import { LEAD_TIMEOUT_MS, postLead, pushLead, runLeadRetry, type LeadRow } from '../src/worker/lead.ts';
import { goodInput, liveEnv, makeWorld, post } from './helpers.ts';
// @ts-ignore plain .mjs helper
import { startMock } from '../scripts/mock-lead-receiver.mjs';

const KEY = 'mock-key-not-real';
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

// makeWorld's stand-ins for Google and Turnstile, but real HTTP to the mock receiver.
function world(at: number, key = KEY) {
  const w = makeWorld({ now: new Date(at).toISOString() });
  const inner = w.deps.fetch;
  w.deps.fetch = ((url: string, init?: RequestInit) => (String(url).startsWith(mock.url) ? fetch(url, init) : inner(url, init))) as typeof fetch;
  return { ...w, env: () => liveEnv({ LEAD_ENDPOINT: mock.url, LEAD_KEY: key }) };
}
function fresh() {
  mock.store.leads.clear();
  mock.store.mode = '';
  clock = T0;
  resetTokenCache();
}

test('mock receiver: a good lead is saved once with the contract fields', async () => {
  fresh();
  const w = world(T0);
  const env = w.env();
  const res = await quiet(() => handleContact(post(goodInput({ intake: { how: 'accident', when: 'sixMonths', work: 'virginia', surgery: 'yes', missedWork: 'yes' }, message: 'Fell off a ladder.' })), env, w.deps));
  assert.equal(res.status, 200);
  const [row] = rows(env);
  assert.equal(row.lead_status, 'sent');
  assert.equal(mock.store.leads.size, 1);
  const saved = mock.store.leads.get(row.id);
  assert.equal(saved.siteClass, 'priority');
  assert.equal(saved.message, 'Fell off a ladder.');
});

test('mock receiver: a duplicate (same submissionId, new signature) answers 409, counts as delivered, and saves nothing new', async () => {
  fresh();
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  const [row] = rows(env);
  env.sqlite.prepare("UPDATE submissions SET lead_status = 'failed' WHERE id = ?").run(row.id);
  clock = T0 + 60_000;
  const again = world(T0 + 60_000);
  assert.equal(await quiet(() => pushLead(env, again.deps, row as LeadRow)), true);
  assert.equal(rows(env)[0].lead_status, 'sent');
  assert.equal(mock.store.leads.size, 1);
});

test('mock receiver: a wrong key is refused (401) and alarms', async () => {
  fresh();
  const w = world(T0, 'some-other-key');
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'http_401']);
  assert.equal(alerts(w.calls), 1);
  assert.equal(mock.store.leads.size, 0);
});

test('mock receiver: a timestamp more than 300 seconds off is refused (401)', async () => {
  fresh();
  clock = T0 + 10 * 60_000; // the receiver's clock is 10 minutes ahead of the Worker's
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.equal(rows(env)[0].lead_detail, 'http_401');
  assert.equal(mock.store.leads.size, 0);
});

test('mock receiver: a bad payload is refused (400) and given up at once', async () => {
  fresh();
  const w = world(T0);
  const env = w.env();
  const bad: LeadRow = { id: 'bad-payload-0001', created_at: new Date(T0).toISOString(), name: 'Sam Example', phone: '(804) 555-0101', email: 'sam@example.com', message: 'x', answers: '{"how":"bogus"}', route: null };
  assert.deepEqual(await postLead(env, w.deps, bad), { ok: false, code: 'http_400' });
  assert.equal(mock.store.leads.size, 0);
});

test('mock receiver: no answer within the time limit is a network failure, retried later', { timeout: LEAD_TIMEOUT_MS + 10_000 }, async () => {
  fresh();
  mock.store.mode = 'slow';
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'network']);
  mock.store.mode = '';
});

test('mock receiver: the retry schedule waits 5 minutes, then delivers on the 15-minute cron with a fresh signature', async () => {
  fresh();
  mock.store.mode = 'down';
  const w = world(T0);
  const env = w.env();
  await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'http_503']);
  mock.store.mode = '';
  // 3 minutes later: too soon, left alone.
  clock = T0 + 3 * 60_000;
  assert.deepEqual(await quiet(() => runLeadRetry(env, world(clock).deps)), { sent: 0, failed: 0 });
  // 15 minutes later: delivered, the signature is new and inside the receiver's window.
  clock = T0 + 15 * 60_000;
  assert.deepEqual(await quiet(() => runLeadRetry(env, world(clock).deps)), { sent: 1, failed: 0 });
  const [row] = rows(env);
  assert.deepEqual([row.lead_status, row.lead_tries], ['sent', 2]);
  assert.equal(mock.store.leads.get(row.id).submittedAt, T0); // the true submit time survives the retry
});
