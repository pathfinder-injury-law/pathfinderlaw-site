#!/usr/bin/env node
// One-time Gmail sign-in for the website's lead emails (run by Bryn on his own Mac).
//
// What it does:
// 1. Asks for the OAuth client ID and secret from the Google Cloud console (input is hidden).
// 2. Opens Google's sign-in page in the browser. Sign in as admin@pathfinderlaw.com and allow
//    "Send email on your behalf" (gmail.send, the only permission asked for).
// 3. Saves the client ID, client secret and the refresh token in this Mac's Keychain under the
//    service name "Pathfinder Gmail OAuth". Nothing is printed, logged or written to a file.
//
// The browser comes back to this Mac only (127.0.0.1), and the server stops as soon as it is done.
// Usage: node scripts/gmail-consent.mjs
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const SERVICE = 'Pathfinder Gmail OAuth';
const SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const SENDER = 'admin@pathfinderlaw.com';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.startsWith(question)) process.stdout.write(question);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

// Saves a value in the login Keychain. The value goes through stdin (security -i), never the
// command line, so it does not show up in the process list.
function keychainSave(account, value) {
  const quoted = '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  execFileSync('security', ['-i'], {
    input: `add-generic-password -U -s "${SERVICE}" -a "${account}" -w ${quoted}\n`,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const clientId = await askHidden('Paste the OAuth Client ID, then press Return: ');
const clientSecret = await askHidden('Paste the OAuth Client secret, then press Return: ');
if (!clientId.endsWith('.apps.googleusercontent.com') || !clientSecret) {
  console.log('That does not look like an OAuth client ID and secret. Nothing was saved. Please start again.');
  process.exit(1);
}

const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash('sha256').update(verifier).digest());
const state = b64url(randomBytes(16));

const server = createServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const redirectUri = `http://127.0.0.1:${server.address().port}`;

const done = new Promise((resolve) => {
  server.on('request', async (req, res) => {
    const url = new URL(req.url, redirectUri);
    if (url.pathname !== '/') return res.writeHead(404).end();
    const finish = (ok, text) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(text);
      resolve(ok);
    };
    if (url.searchParams.get('state') !== state) return finish(false, 'This sign-in did not match. Close this tab and run the command again.');
    const code = url.searchParams.get('code');
    if (!code) return finish(false, 'Google did not give permission. Close this tab and run the command again.');
    try {
      const tokenRes = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: verifier }),
      });
      const body = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !body.refresh_token) return finish(false, 'Google did not return a sign-in token. Close this tab and run the command again.');
      if (typeof body.scope === 'string' && body.scope.split(' ').some((s) => s !== SCOPE)) {
        return finish(false, 'Google granted more than "send email". Nothing was saved. Close this tab and tell Claude.');
      }
      keychainSave('client_id', clientId);
      keychainSave('client_secret', clientSecret);
      keychainSave('refresh_token', body.refresh_token);
      finish(true, 'Done. You can close this tab and go back to Terminal.');
    } catch {
      finish(false, 'Something went wrong. Close this tab and run the command again.');
    }
  });
});

const auth = new URL(AUTH_URL);
auth.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: 'code',
  scope: SCOPE,
  access_type: 'offline',
  prompt: 'consent',
  login_hint: SENDER,
  state,
  code_challenge: challenge,
  code_challenge_method: 'S256',
}).toString();
console.log('Opening Google in your browser. Sign in as admin@pathfinderlaw.com and click Allow.');
spawn('open', [auth.toString()], { stdio: 'ignore', detached: true }).unref();

const ok = await Promise.race([done, new Promise((r) => setTimeout(() => r(null), 10 * 60_000))]);
server.close();
if (ok === true) console.log(`Saved in your Keychain as "${SERVICE}". Tell Claude it is done.`);
else if (ok === null) console.log('Timed out after 10 minutes. Nothing was saved. Run the command again when ready.');
else console.log('Nothing was saved. See the browser tab for what happened.');
process.exit(ok === true ? 0 : 1);
