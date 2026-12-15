import { GMAIL_SCOPE, GMAIL_SEND_URL, GOOGLE_TOKEN_URL, RECIPIENTS, SENDER } from './config.ts';
import { alertThrottled, logCode } from './alerts.ts';
import type { Deps, Env } from './types.ts';

// Two ways to get a Gmail access token. The Worker uses the first one that is set up:
// 1. OAuth (preferred, added Dec 13, 2026): admin@ signed in once and granted only gmail.send to the
//    firm's own Internal OAuth client. The Worker trades the stored refresh token for an access token.
//    If the secrets ever leaked, the most anyone could do is send as admin@.
//    Secrets: GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN (all three).
// 2. Service account with domain-wide delegation (the original path, GOOGLE_SA_KEY). Delegation cannot
//    be narrowed to one mailbox, so that key could send as anyone at the domain. It stays only until
//    the OAuth path has carried a test email and a real form notification; then Bryn deletes the
//    delegation, the key and this secret, and a later change removes this path.

// kind 'auth' = Google refused our permission (key revoked, delegation removed, etc.).
// kind 'revoked' = the OAuth refresh token no longer works (invalid_grant): usually admin@'s password
// was changed or its sessions were signed out. Re-consent is needed. Both drive the immediate alert.
type Kind = 'auth' | 'revoked' | 'http' | 'network' | 'config';
export class SendError extends Error {
  kind: Kind;
  status: number;
  constructor(kind: Kind, status = 0) {
    super(kind); // message is only a code; never include request or response text
    this.kind = kind;
    this.status = status;
  }
  get code() {
    return this.kind === 'http' ? `http_${this.status}` : this.kind;
  }
}

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const utf8 = (s: string) => new TextEncoder().encode(s);

async function signJwt(clientEmail: string, privateKeyPem: string, now: Date, tokenUrl: string) {
  const der = Uint8Array.from(atob(privateKeyPem.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const iat = Math.floor(now.getTime() / 1000);
  const header = b64url(utf8(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64url(
    utf8(JSON.stringify({ iss: clientEmail, sub: SENDER, scope: GMAIL_SCOPE, aud: tokenUrl, iat, exp: iat + 3600 })),
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8(`${header}.${claims}`));
  return `${header}.${claims}.${b64url(sig)}`;
}

// Google sometimes answers with a one-off server error (a 500 on Nov 9, 2026 lost one send
// while the sends 90 seconds before and after went through). A server error (5xx), a rate
// limit (429), or a dropped connection gets one more try after a short pause. A refusal
// (other 4xx) is not retried: it means a setup problem, and the alert should go out at once.
// A retried send could, rarely, deliver twice; a duplicate lead beats a lost one.
const RETRY_DELAY_MS = 1000;
const transient = (status: number) => status >= 500 || status === 429;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function fetchWithRetry(deps: Deps, url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let res: Response | null = null;
    try {
      res = await deps.fetch(url, init);
    } catch (e) {
      if (attempt >= 2) throw e;
    }
    if (res && (res.ok || !transient(res.status) || attempt >= 2)) return res;
    await (deps.sleep ?? wait)(RETRY_DELAY_MS);
  }
}

let cached: { token: string; expires: number; for: string } | null = null;
export const resetTokenCache = () => {
  cached = null;
};

export const oauthConfigured = (env: Env) => !!(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN);

// How often the "re-consent needed" alarm may ring while the token stays dead.
const REVOKED_ALERT_SECONDS = 6 * 3600;

async function accessToken(env: Env, deps: Deps): Promise<string> {
  const oauth = oauthConfigured(env);
  if (!oauth && !env.GOOGLE_SA_KEY) throw new SendError('config');
  const tokenUrl = env.GOOGLE_TOKEN_URL || GOOGLE_TOKEN_URL;
  const mode = oauth ? 'oauth' : 'sa';
  const nowMs = deps.now().getTime();
  if (cached && cached.for === `${mode}:${tokenUrl}` && cached.expires - 60_000 > nowMs) return cached.token;

  let form: URLSearchParams;
  if (oauth) {
    form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: env.GMAIL_CLIENT_ID!,
      client_secret: env.GMAIL_CLIENT_SECRET!,
      refresh_token: env.GMAIL_REFRESH_TOKEN!,
    });
  } else {
    try {
      const sa = JSON.parse(env.GOOGLE_SA_KEY!);
      form = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await signJwt(sa.client_email, sa.private_key, deps.now(), tokenUrl) });
    } catch {
      throw new SendError('config');
    }
  }
  let res: Response;
  try {
    res = await fetchWithRetry(deps, tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
  } catch {
    throw new SendError('network');
  }
  if (!res.ok) {
    if (oauth && res.status === 400) {
      // Only the error code is read, never logged with any other text.
      const err = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
      if (err === 'invalid_grant') {
        logCode('gmail_grant_revoked');
        await alertThrottled(env, deps, 'gmail_grant_revoked', REVOKED_ALERT_SECONDS);
        throw new SendError('revoked', 400);
      }
    }
    throw new SendError(res.status >= 400 && res.status < 500 ? 'auth' : 'http', res.status);
  }
  const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (!body?.access_token) throw new SendError('auth', res.status);
  cached = { token: body.access_token, expires: nowMs + (body.expires_in ?? 3600) * 1000, for: `${mode}:${tokenUrl}` };
  return body.access_token;
}

const wrap76 = (s: string) => s.match(/.{1,76}/g)?.join('\r\n') ?? '';
const header = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(String.fromCharCode(...utf8(s)))}?=`);

// Base64 in chunks, so a long body never overflows the argument list.
const b64 = (s: string) => {
  const bytes = utf8(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return wrap76(btoa(bin));
};

// Plain text always; with `html`, a styled copy too (mail apps show the styled one).
export function buildRawMessage(opts: { subject: string; body: string; html?: string; replyTo?: string; to?: string[] }): string {
  const head = [
    `From: Pathfinder Website <${SENDER}>`,
    `To: ${(opts.to ?? RECIPIENTS).join(', ')}`,
    ...(opts.replyTo ? [`Reply-To: ${opts.replyTo}`] : []),
    `Subject: ${header(opts.subject.replace(/[\r\n]+/g, ' '))}`,
    'MIME-Version: 1.0',
  ];
  const part = (type: string, content: string) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', b64(content)];
  if (!opts.html) return [...head, ...part('text/plain', opts.body)].join('\r\n');
  const boundary = 'pathfinder-alt-boundary';
  return [
    ...head,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    ...part('text/plain', opts.body),
    `--${boundary}`,
    ...part('text/html', opts.html),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

// Sends one email, to the two firm inboxes unless `to` says otherwise. Throws SendError on any failure.
export async function sendMail(env: Env, deps: Deps, opts: { subject: string; body: string; html?: string; replyTo?: string; to?: string[] }) {
  const token = await accessToken(env, deps);
  let res: Response;
  try {
    res = await fetchWithRetry(deps, env.GMAIL_SEND_URL || GMAIL_SEND_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw: b64url(utf8(buildRawMessage(opts))) }),
    });
  } catch {
    throw new SendError('network');
  }
  if (res.ok) return;
  if (res.status === 401) cached = null;
  throw new SendError(res.status === 401 || res.status === 403 ? 'auth' : 'http', res.status);
}
