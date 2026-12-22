import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleContact } from '../src/worker/contact.ts';
import { resetTokenCache } from '../src/worker/google.ts';
import { runScheduled } from '../src/worker/index.ts';
import { buildDailyCheck, runSelfTest } from '../src/worker/scheduled.ts';
import { LEAD_401_MAX_TRIES, LEAD_MAX_TRIES, runLeadRetry, signLead } from '../src/worker/lead.ts';
import { goodInput, liveEnv, makeDb, makeWorld, post } from './helpers.ts';

// Made-up values only. The repo is public: no real person's details, address or key in tests.
const URL_ = 'https://receiver.example/lead';
const KEY = 'ab'.repeat(32); // made up: 64 hex characters, like the real secret's format
const on = (extra = {}) => liveEnv({ INTAKE_URL: URL_, INTAKE_SECRET: KEY, ...extra });
// The envelope {v, ts, payload, sig} and the fields inside its payload string.
const envOf = (post: { body: string }) => JSON.parse(post.body) as { v: number; ts: number; payload: string; sig: string };
const pl = (post: { body: string }) => JSON.parse(envOf(post).payload);

beforeEach(() => resetTokenCache());

type Reply = 'ok' | 'down' | 'html' | 'wrong' | 'not_ok' | 'redirect' | number;
// makeWorld plus a scripted case app receiver. Replies are used one per call; the last one repeats.
function world(opts: Parameters<typeof makeWorld>[0] & { app?: Reply | Reply[] } = {}) {
  const w = makeWorld(opts);
  const replies = Array.isArray(opts.app) ? opts.app : [opts.app ?? 'ok'];
  const posts: { body: string; headers: Record<string, string> }[] = [];
  const inner = w.deps.fetch;
  w.deps.fetch = (async (url: string, init: RequestInit = {}) => {
    if (String(url) !== URL_) return inner(url, init);
    const body = String(init.body);
    posts.push({ body, headers: init.headers as Record<string, string> });
    const r = replies[Math.min(posts.length - 1, replies.length - 1)];
    const leadId = JSON.parse(JSON.parse(body).payload).submissionId;
    if (r === 'down') throw new Error('network');
    if (r === 409) return Response.json({ ok: true, leadId }, { status: 409 });
    if (r === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } });
    if (typeof r === 'number') return Response.json({ ok: false, error: 'server_error' }, { status: r });
    if (r === 'html') return new Response('<html>Error</html>', { status: 200 });
    if (r === 'wrong') return Response.json({ ok: true, leadId: 'someone-else' });
    if (r === 'not_ok') return Response.json({ ok: false });
    return Response.json({ ok: true, leadId });
  }) as typeof fetch;
  return { ...w, posts };
}

const rows = (env: ReturnType<typeof liveEnv>) => env.sqlite.prepare('SELECT * FROM submissions ORDER BY created_at').all() as Record<string, any>[];
const gmail = (calls: { url: string }[]) => calls.filter((c) => c.url.includes('gmail.googleapis.com'));
const alerts = (calls: { url: string }[]) => calls.filter((c) => c.url === 'https://hb.example/fail').length;
const quiet = async <T>(f: () => Promise<T>) => { const o = console.error; console.error = () => {}; try { return await f(); } finally { console.error = o; } };
const intake = { how: 'accident', when: 'sixMonths', work: 'virginia', surgery: 'yes', missedWork: 'yes' };
const send = (env: ReturnType<typeof liveEnv>, w: ReturnType<typeof world>, o: Record<string, unknown> = {}) =>
  quiet(() => handleContact(post(goodInput(o)), env, w.deps));

test('lead: off by default; with no secrets nothing is posted and the row is not marked for the case app', async () => {
  const env = liveEnv();
  const w = world();
  const res = await send(env, w, { intake, message: '' });
  assert.equal(res.status, 200);
  assert.equal(w.posts.length, 0);
  assert.equal(gmail(w.calls).length, 1);
  const [row] = rows(env);
  assert.equal(row.lead_status, null);
  assert.equal(row.route, 'priority'); // the sorting tag is kept either way
  assert.deepEqual(JSON.parse(row.answers), intake);
  assert.deepEqual(await runLeadRetry(env, world({ now: '2026-11-03T16:00:00Z' }).deps), { sent: 0, failed: 0 });
});

test('lead: an entry is emailed as before, then posted once in the signed envelope with exactly the contract keys', async () => {
  const env = on();
  const w = world();
  const res = await send(env, w, { intake, message: 'Fell off a ladder.' });
  assert.equal(res.status, 200);
  assert.equal(gmail(w.calls).length, 1);
  assert.equal(w.posts.length, 1);
  const { headers } = w.posts[0];
  assert.deepEqual(Object.keys(headers), ['content-type']); // no signature headers, no visitor IP
  assert.equal(headers['content-type'], 'application/json');
  const e = envOf(w.posts[0]);
  assert.deepEqual(Object.keys(e), ['v', 'ts', 'payload', 'sig']);
  assert.equal(e.v, 1);
  assert.equal(e.ts, Date.parse('2026-11-03T15:00:00Z') / 1000); // unix seconds
  assert.equal(typeof e.payload, 'string');
  assert.equal(e.sig, createHmac('sha256', Buffer.from(KEY, 'hex')).update(`${e.ts}.${e.payload}`).digest('hex'));
  const p = pl(w.posts[0]);
  const [row] = rows(env);
  assert.deepEqual(Object.keys(p), ['submissionId', 'submittedAt', 'name', 'phone', 'email', 'message', 'how', 'when', 'work', 'surgery', 'missedWork', 'acknowledged', 'siteClass']);
  assert.equal(p.submissionId, row.id);
  assert.equal(p.submittedAt, '2026-11-03T15:00:00.000Z');
  assert.equal(p.name, 'Pat Example');
  assert.equal(p.phone, '(804) 555-0100');
  assert.equal(p.email, 'pat@example.com');
  assert.equal(p.message, 'Fell off a ladder.'); // only what was typed; the picks go as their own keys
  assert.deepEqual([p.how, p.when, p.work, p.surgery, p.missedWork], ['accident', 'sixMonths', 'virginia', 'yes', 'yes']);
  assert.equal(p.acknowledged, true);
  assert.equal(p.siteClass, 'priority');
  for (const k of ['turnstile', 'turnstileToken', 'company', 'website', 'fillMs', 'form']) assert.equal(k in p, false, k);
  assert.equal(row.lead_status, 'sent');
  assert.equal(row.lead_tries, 1);
  assert.equal(row.lead_detail, null);
  assert.equal(row.delivery_status, 'sent'); // the email record is untouched
});

test('lead: a refer-out entry sends only the picks that were asked, and a blank story sends no message key', async () => {
  const env = on();
  const w = world();
  await send(env, w, { intake: { how: 'sick', when: 'year' }, message: '' });
  const p = pl(w.posts[0]);
  assert.equal(p.how, 'sick');
  assert.equal(p.when, 'year');
  assert.equal(p.siteClass, 'refer');
  for (const k of ['work', 'surgery', 'missedWork', 'message']) assert.equal(k in p, false, k);
});

test('lead: a plain message (no step-by-step answers) sends the message and no picks or class', async () => {
  const env = on();
  const w = world();
  await send(env, w);
  const p = pl(w.posts[0]);
  assert.equal(p.message, 'I hurt my back at work in Richmond and my claim was denied.');
  for (const k of ['how', 'when', 'siteClass']) assert.equal(k in p, false, k);
});

test('lead: a 5,000-character story goes whole', async () => {
  const env = on();
  const w = world();
  const long = 'a'.repeat(5000);
  await send(env, w, { intake, message: long });
  assert.equal(pl(w.posts[0]).message, long);
});

test('lead: only entries that passed all three bot checks go; screening-rule flags still go', async () => {
  const env = on();
  const w = world();
  await send(env, w, { message: 'We are an SEO agency and can grow your rankings. Book a call.' }); // flagged by rules: still goes
  await send(env, w, { fillMs: 500, email: 'a@example.com' }); // too fast
  await send(env, w, { company: 'bot', email: 'b@example.com' }); // trap field
  await send(env, world({ turnstile: 'fail' }), { email: 'c@example.com' }); // not human
  await send(env, world({ turnstile: 'down' }), { email: 'd@example.com' }); // check down: emailed, not forwarded
  await send(env, world({ action: '' }), { email: 'e@example.com' }); // an old page with no action: emailed, not forwarded
  await quiet(() => runSelfTest(env, w.deps));
  assert.equal(w.posts.length, 1);
  assert.deepEqual(rows(env).map((r) => r.lead_status).filter(Boolean), ['sent']);
});

test('lead: preview mode posts nothing even if the secrets were present', async () => {
  const env = on({ PREVIEW_MODE: '1' });
  const w = world();
  const res = await send(env, w);
  assert.equal(res.status, 200);
  assert.equal(w.posts.length, 0);
  assert.equal(rows(env).length, 0);
});

test('lead: in the Worker the push runs after the answer (waitUntil), not before it', async () => {
  const env = on();
  const w = world();
  const waits: Promise<unknown>[] = [];
  const res = await quiet(() => handleContact(post(goodInput()), env, w.deps, { waitUntil: (p) => void waits.push(p) }));
  assert.equal(res.status, 200);
  assert.equal(waits.length, 1);
  await waits[0];
  assert.equal(rows(env)[0].lead_status, 'sent');
});

test('lead: if the receiver is down the visitor and the email are unaffected, nobody is paged, and the cron retries it', async () => {
  const env = on();
  const w = world({ app: 'down' });
  const res = await send(env, w);
  assert.equal(res.status, 200);
  assert.equal(gmail(w.calls).length, 1);
  assert.equal(alerts(w.calls), 0);
  assert.equal(rows(env)[0].lead_status, 'failed');
  assert.equal(rows(env)[0].lead_detail, 'network');
  // Too soon (under 5 minutes): left alone.
  const early = world({ now: '2026-11-03T15:03:00Z' });
  await quiet(() => runLeadRetry(env, early.deps));
  assert.equal(early.posts.length, 0);
  // The 15-minute cron picks it up and it lands; the email is not sent again.
  const later = world({ now: '2026-11-03T15:15:00Z' });
  await quiet(() => runScheduled('*/15 * * * *', env, later.deps));
  assert.equal(later.posts.length, 1);
  assert.equal(gmail(later.calls).length, 0);
  const [row] = rows(env);
  assert.equal(row.lead_status, 'sent');
  assert.equal(row.lead_tries, 2);
  // Same id, body and true submit time on the retry; a new timestamp and signature.
  const p = pl(later.posts[0]);
  assert.equal(p.submissionId, row.id);
  assert.equal(p.submittedAt, '2026-11-03T15:00:00.000Z');
  const e = envOf(later.posts[0]);
  assert.equal(e.ts, Date.parse('2026-11-03T15:15:00Z') / 1000);
  assert.equal(e.sig, createHmac('sha256', Buffer.from(KEY, 'hex')).update(`${e.ts}.${e.payload}`).digest('hex'));
  assert.equal(e.payload, envOf(w.posts[0]).payload); // the same fields, re-signed
});

test('lead: a flagged entry that was still emailed carries screened: true; a clean one carries no screened key', async () => {
  const env = on();
  const w = world();
  await send(env, w, { message: 'We are an SEO agency and can grow your rankings. Book a call.' });
  await send(env, w, { email: 'sam@example.com', name: 'Sam Example' });
  assert.equal(rows(env)[0].outcome, 'screened');
  assert.equal(pl(w.posts[0]).screened, true);
  assert.equal('screened' in pl(w.posts[1]), false);
});

test('lead: a redirect is never followed; it is a setup problem, paged and retried', async () => {
  const env = on();
  const w = world({ app: 'redirect' });
  await send(env, w);
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'redirect']);
  assert.equal(w.calls.filter((c) => c.url.includes('elsewhere.example')).length, 0);
  assert.equal(alerts(w.calls), 1);
});

test('lead: the contract v1.3 worked example signs to the agreed signature (64-hex secret used as 32 bytes)', async () => {
  const ex = '{"submissionId":"test-0001","submittedAt":"2026-12-13T15:00:00.000Z","name":"Test Person","phone":"555-555-0100","email":"test@example.com","acknowledged":true}';
  assert.equal(await signLead('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 1797264000, ex), '75e9d73f8d45f436c9373afa4758e0ca4aa1efd12f5b3e3134ed52ee88b5ee42');
});

test('lead: a secret that is not 64 hex characters posts nothing and alerts as a setup problem', async () => {
  const env = on({ INTAKE_SECRET: 'not-a-hex-secret' });
  const w = world();
  const res = await send(env, w);
  assert.equal(res.status, 200); // the visitor and the email are unaffected
  assert.equal(w.posts.length, 0);
  assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', 'bad_secret']);
  assert.equal(alerts(w.calls), 1);
});

test('lead: 409 (already saved) counts as delivered', async () => {
  const env = on();
  const w = world({ app: 409 });
  await send(env, w);
  assert.equal(rows(env)[0].lead_status, 'sent');
  assert.equal(alerts(w.calls), 0);
});

test('lead: 429 and 503 are retried on the cron and page nobody', async () => {
  for (const code of [429, 503]) {
    const env = on();
    const w = world({ app: code });
    await send(env, w);
    assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', `http_${code}`]);
    assert.equal(alerts(w.calls), 0);
  }
});

test('lead: contract faults (400, 413, 405, 415) give up at once and page the alarm at most every 6 hours', async () => {
  for (const code of [400, 413, 405, 415]) {
    const env = on();
    const w = world({ app: code });
    await send(env, w);
    await send(env, w, { email: 'sam@example.com', name: 'Sam Example' });
    assert.deepEqual(rows(env).map((r) => [r.lead_status, r.lead_detail]), [['gave_up', `http_${code}`], ['gave_up', `http_${code}`]], String(code));
    assert.equal(alerts(w.calls), 1, `${code}: one ping for two failures`);
    const later = world({ now: '2026-11-03T15:15:00Z' });
    await quiet(() => runLeadRetry(env, later.deps));
    assert.equal(later.posts.length, 0, `${code}: never retried`);
  }
});

test('lead: a bad signature (401), an HTML page or the wrong id is a setup problem: paged, and retried with a fresh signature', async () => {
  for (const [reply, code] of [[401, 'http_401'], ['html', 'not_json'], ['wrong', 'wrong_lead']] as const) {
    const env = on();
    const w = world({ app: reply });
    await send(env, w);
    assert.deepEqual([rows(env)[0].lead_status, rows(env)[0].lead_detail], ['failed', code], String(reply));
    assert.equal(alerts(w.calls), 1, String(reply));
  }
});

test('lead: a 401 is retried on the cron at most 3 times, each with a fresh signature, then left for a person', async () => {
  const env = on();
  const first = world({ app: 401, now: '2026-11-03T15:00:00Z' });
  await send(env, first);
  assert.equal(alerts(first.calls), 1);
  const sigs = [envOf(first.posts[0]).sig];
  for (let i = 1; i <= 6; i++) {
    const at = new Date(Date.parse('2026-11-03T15:00:00Z') + i * 15 * 60_000).toISOString();
    const w = world({ app: 401, now: at });
    await quiet(() => runLeadRetry(env, w.deps));
    sigs.push(...w.posts.map((p) => envOf(p).sig));
  }
  assert.equal(sigs.length, LEAD_401_MAX_TRIES); // the first try plus 3 retries
  assert.equal(new Set(sigs).size, sigs.length); // never the same signature twice
  const [row] = rows(env);
  assert.deepEqual([row.lead_status, row.lead_detail, row.lead_tries], ['gave_up', 'http_401', LEAD_401_MAX_TRIES]);
});

test('lead: after the last try the row is given up and the daily check asks for it to be added by hand', async () => {
  const env = on();
  await send(env, world({ app: 'down', now: '2026-11-03T15:00:00Z' }));
  for (let i = 1; i < LEAD_MAX_TRIES + 2; i++) {
    const at = new Date(Date.parse('2026-11-03T15:00:00Z') + i * 15 * 60_000).toISOString();
    await quiet(() => runLeadRetry(env, world({ app: 'down', now: at }).deps));
  }
  const [row] = rows(env);
  assert.equal(row.lead_status, 'gave_up');
  assert.equal(row.lead_tries, LEAD_MAX_TRIES);
  const after = world({ now: '2026-11-03T20:00:00Z' });
  await quiet(() => runLeadRetry(env, after.deps));
  assert.equal(after.posts.length, 0);
  const email = await buildDailyCheck(env, world({ now: '2026-11-04T12:30:00Z' }).deps);
  assert.ok(email);
  assert.equal(email.subject, 'Website form: messages did not reach the case app');
  assert.match(email.body, /One website message from yesterday did not reach the case app\. It still reached your inbox by email\./);
  assert.match(email.body, /- Pat Example \(sent Nov 3, 2026, 10:00 AM\)/);
  assert.doesNotMatch(email.body, /pat@example\.com|555-0100/); // the inbox already has the details
});

test('lead: a normal day with every entry delivered sends no daily email', async () => {
  const env = on();
  await send(env, world());
  assert.equal(await buildDailyCheck(env, world({ now: '2026-11-04T12:30:00Z' }).deps), null);
});

test('lead: before migration 0002 is applied, email and daily check work as before and the push happens once, untracked', async () => {
  const db = makeDb('0001_create_submissions.sql');
  const env = on({ DB: db, sqlite: db.sqlite });
  const w = world();
  const res = await send(env, w, { intake, message: '' });
  assert.equal(res.status, 200);
  assert.equal(gmail(w.calls).length, 1);
  assert.equal(w.posts.length, 1);
  const [row] = rows(env);
  assert.equal(row.delivery_status, 'sent');
  assert.equal('lead_status' in row, false);
  assert.deepEqual(await quiet(() => runLeadRetry(env, world({ now: '2026-11-03T16:00:00Z' }).deps)), { sent: 0, failed: 0 });
  assert.equal(await buildDailyCheck(env, world({ now: '2026-11-04T12:30:00Z' }).deps), null);
});

test('lead: no personal data, key, address or response text reaches the logs on any path', async () => {
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a) => void logged.push(a.join(' '));
  try {
    for (const reply of ['ok', 'down', 'html', 'wrong', 'not_ok', 400, 401, 503] as const) {
      const env = on();
      await handleContact(post(goodInput({ intake, message: 'Fell off a ladder.' })), env, world({ app: reply }).deps);
      await runLeadRetry(env, world({ app: reply, now: '2026-11-03T15:20:00Z' }).deps);
    }
  } finally {
    console.error = orig;
  }
  const all = logged.join('\n');
  assert.ok(all.includes('lead_'));
  for (const s of ['Pat Example', 'pat@example.com', '555-0100', 'ladder', '<html>', KEY, 'receiver.example']) assert.equal(all.includes(s), false, s);
});
