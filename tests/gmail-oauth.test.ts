import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleContact } from '../src/worker/contact.ts';
import { oauthConfigured, resetTokenCache } from '../src/worker/google.ts';
import { runSelfTest } from '../src/worker/scheduled.ts';
import { goodInput, liveEnv, makeWorld, post } from './helpers.ts';

// Made-up values only. The repo is public: no real client id, secret or token here.
const OAUTH = { GMAIL_CLIENT_ID: 'client-id-not-real', GMAIL_CLIENT_SECRET: 'client-secret-not-real', GMAIL_REFRESH_TOKEN: 'refresh-token-not-real' };

beforeEach(() => resetTokenCache());

const rows = (env: ReturnType<typeof liveEnv>) => env.sqlite.prepare('SELECT * FROM submissions ORDER BY created_at').all() as Record<string, any>[];
const tokenCalls = (calls: { url: string }[]) => calls.filter((c) => c.url.includes('oauth2.googleapis.com'));
const gmail = (calls: { url: string }[]) => calls.filter((c) => c.url.includes('gmail.googleapis.com'));
const alerts = (calls: { url: string }[]) => calls.filter((c) => c.url === 'https://hb.example/fail').length;
const quiet = async <T>(f: () => Promise<T>) => { const o = console.error; console.error = () => {}; try { return await f(); } finally { console.error = o; } };

// makeWorld, but the token endpoint answers 400 invalid_grant (a revoked refresh token).
function revokedWorld() {
  const w = makeWorld();
  const inner = w.deps.fetch;
  w.deps.fetch = (async (url: string, init: RequestInit = {}) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      w.calls.push({ url: String(url), method: 'POST', body: String(init.body ?? '') });
      return new Response('{"error":"invalid_grant","error_description":"Token has been expired or revoked."}', { status: 400 });
    }
    return inner(url, init);
  }) as typeof fetch;
  return w;
}

test('gmail oauth: off unless all three secrets are set', () => {
  assert.equal(oauthConfigured(liveEnv()), false);
  assert.equal(oauthConfigured(liveEnv({ GMAIL_CLIENT_ID: 'a', GMAIL_CLIENT_SECRET: 'b' })), false);
  assert.equal(oauthConfigured(liveEnv(OAUTH)), true);
});

test('gmail oauth: with the secrets set, the Worker trades the refresh token and never signs with the service account', async () => {
  const env = liveEnv(OAUTH); // GOOGLE_SA_KEY is also present: OAuth wins
  const { deps, calls } = makeWorld();
  const res = await quiet(() => handleContact(post(goodInput()), env, deps));
  assert.equal(res.status, 200);
  const [t] = tokenCalls(calls);
  const form = new URLSearchParams(t.body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('client_id'), OAUTH.GMAIL_CLIENT_ID);
  assert.equal(form.get('client_secret'), OAUTH.GMAIL_CLIENT_SECRET);
  assert.equal(form.get('refresh_token'), OAUTH.GMAIL_REFRESH_TOKEN);
  assert.equal(form.get('assertion'), null);
  assert.equal(gmail(calls).length, 1);
  assert.equal(rows(env)[0].delivery_status, 'sent');
});

test('gmail oauth: works with no service account key at all (after the old key is deleted)', async () => {
  const env = liveEnv({ ...OAUTH, GOOGLE_SA_KEY: undefined });
  const { deps, calls } = makeWorld();
  assert.equal(await quiet(() => runSelfTest(env, deps)), true);
  assert.equal(gmail(calls).length, 1);
});

test('gmail: with neither OAuth nor a service account key, sending fails as a setup problem', async () => {
  const env = liveEnv({ GOOGLE_SA_KEY: undefined });
  const { deps } = makeWorld();
  const res = await quiet(() => handleContact(post(goodInput()), env, deps));
  assert.equal(res.status, 502);
  assert.equal(rows(env)[0].delivery_detail, 'config');
});

test('gmail oauth: a revoked token (invalid_grant) is recorded as "revoked", alarms the owner, and the lead stays saved', async () => {
  const env = liveEnv(OAUTH);
  const w = revokedWorld();
  const res = await quiet(() => handleContact(post(goodInput()), env, w.deps));
  assert.equal(res.status, 502); // the visitor sees the phone number, as for any failed send
  const [row] = rows(env);
  assert.equal(row.delivery_status, 'failed');
  assert.equal(row.delivery_detail, 'revoked');
  assert.equal(row.name, 'Pat Example'); // the lead is safe in the database
  assert.ok(alerts(w.calls) >= 1);
  assert.equal(gmail(w.calls).length, 0);
});

test('gmail oauth: no client id, secret, token or Google error text reaches the logs', async () => {
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a) => void logged.push(a.join(' '));
  try {
    await handleContact(post(goodInput()), liveEnv(OAUTH), revokedWorld().deps);
    resetTokenCache();
    await handleContact(post(goodInput()), liveEnv(OAUTH), makeWorld({ token: 401 }).deps);
  } finally {
    console.error = orig;
  }
  const all = logged.join('\n');
  assert.ok(all.includes('gmail_grant_revoked'));
  for (const s of [...Object.values(OAUTH), 'expired or revoked', 'Pat Example', 'pat@example.com']) assert.equal(all.includes(s), false, s);
});
