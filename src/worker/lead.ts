import { alertThrottled, logCode } from './alerts.ts';
import type { Intake } from './intake.ts';
import type { Deps, Env } from './types.ts';

// Case app lead push: every real entry (it passed Turnstile with action "lead", the trap field and
// the fill time) also goes to the firm's case app, through its signed receiver.
// The agreement is the case app's "Website Lead Form Contract" v1.3 (12-14-26); the website's copy
// is docs/lead-contract.md. Change the master first (through Bryn), then that file, then this one.
//
// This path is EXTRA. The D1 log, the two emails, the email re-send and the daily check do not
// depend on it, so a failure here loses nothing: the lead is already in both inboxes.
//
// Off until both secrets are set (INTAKE_URL, INTAKE_SECRET) and never in preview mode.
//
// Envelope and signature (contract v1.3):
//   body = {"v":1,"ts":<unix seconds>,"payload":"<the fields as a JSON STRING>","sig":"<hex>"}
//   sig  = lowercase hex HMAC-SHA256(key = INTAKE_SECRET decoded from 64 hex characters to 32 bytes,
//          message = ts + "." + payload). A secret that is not 64 hex characters is a setup fault:
//          nothing is posted and the owner is alerted.
// The payload string is built once and signed and sent exactly as is. The receiver allows 300 s of
// clock difference. The visitor's IP is never sent; per-visitor limits stay in this Worker.
// The receiver saves each submissionId once and answers a repeat like a first save, so a retry can
// never add a second lead. That is why a 'pending' or 'sending' row is safe to retry.
//
// Success is 200 {"ok":true,"leadId":"<the same submissionId>"}. (409 is also taken as "already
// saved", though v1.3 no longer sends it.)

export const LEAD_AFTER_MINUTES = 5; // leave a lead alone while its own request may still be pushing it
export const LEAD_WINDOW_HOURS = 24;
export const LEAD_MAX_TRIES = 10; // the first push plus up to 9 retries, about 2 hours
export const LEAD_BATCH = 10; // pushes per cron run
export const LEAD_TIMEOUT_MS = 10_000;
const SCAN_LIMIT = 200;
const SETUP_ALERT_SECONDS = 6 * 3600;

// Codes that mean the setup or the contract is wrong (not a passing hiccup): these ping ALERT_URL,
// at most every 6 hours.
const SETUP_CODES = new Set(['bad_secret', 'not_json', 'wrong_lead', 'app_not_ok', 'redirect', 'http_400', 'http_401', 'http_403', 'http_404', 'http_405', 'http_413', 'http_415']);
// Contract faults: a retry would get the same answer, so the row gives up at once.
const NO_RETRY = new Set(['http_400', 'http_405', 'http_413', 'http_415']);
// A bad signature (401) may be a passing clock or key-rotation hiccup, so it is retried on the cron
// with a fresh timestamp and signature, but at most 3 times after the first try (contract v1.3). After that the row is left for a person (the daily check lists it).
export const LEAD_401_MAX_TRIES = 4;

export const leadEnabled = (env: Env) => !env.PREVIEW_MODE && !!env.INTAKE_URL && !!env.INTAKE_SECRET;

// What the push needs from an entry. The same shape comes from a fresh submission and from a D1 row.
export interface LeadRow {
  id: string;
  created_at: string;
  name: string;
  phone: string;
  email: string;
  message: string; // the logged message: answers one per line, then what the person typed
  answers: string | null; // JSON of the step-by-step picks, or null for a plain message
  route: string | null;
  outcome?: string | null; // 'screened' when the screening rules flagged it (still emailed, tagged)
}

// The logged message puts the answers first and what the person typed after this line. The
// receiver gets the answers as their own fields, so only the typed part goes in `message`.
const TYPED_MARK = 'What happened and when:\n';
export function typedMessage(r: Pick<LeadRow, 'message' | 'answers'>): string {
  if (!r.answers) return r.message;
  const at = r.message.indexOf(TYPED_MARK);
  return at < 0 ? '' : r.message.slice(at + TYPED_MARK.length);
}

const PICKS = ['how', 'when', 'work', 'surgery', 'missedWork'] as const;
const ROUTES = ['priority', 'possible', 'refer', 'unlikely'];

// Exactly the contract's keys, no others (the receiver refuses unknown keys). `acknowledged` is
// always true: an entry without the box ticked is refused before it is ever saved.
export function leadBody(r: LeadRow): Record<string, string | boolean> {
  let picks: Partial<Intake> = {};
  try {
    picks = r.answers ? (JSON.parse(r.answers) as Partial<Intake>) : {};
  } catch {
    picks = {};
  }
  const body: Record<string, string | boolean> = {
    submissionId: r.id,
    submittedAt: new Date(r.created_at).toISOString(), // ISO time, UTC
    name: r.name,
  };
  if (r.phone) body.phone = r.phone;
  if (r.email) body.email = r.email;
  const typed = typedMessage(r);
  if (typed) body.message = typed;
  for (const k of PICKS) {
    const v = picks[k];
    if (typeof v === 'string' && v) body[k] = v;
  }
  body.acknowledged = true;
  if (r.route && ROUTES.includes(r.route)) body.siteClass = r.route;
  if (r.outcome === 'screened') body.screened = true;
  return body;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export const SECRET_FORMAT = /^[0-9a-fA-F]{64}$/;
export class BadSecret extends Error {}

// The secret is 64 hex characters, used as the 32 bytes they spell (never as text).
export async function signLead(key: string, ts: number, payload: string): Promise<string> {
  if (!SECRET_FORMAT.test(key)) throw new BadSecret();
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(key.slice(i * 2, i * 2 + 2), 16);
  const k = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${ts}.${payload}`)));
}

// The whole request body: the envelope around the signed payload string.
export async function leadEnvelope(key: string, nowMs: number, r: LeadRow): Promise<string> {
  const ts = Math.floor(nowMs / 1000);
  const payload = JSON.stringify(leadBody(r)); // built once: this exact string is signed and sent
  return JSON.stringify({ v: 1, ts, payload, sig: await signLead(key, ts, payload) });
}

// One signed POST. Returns ok or a fixed error code; never the response text.
export async function postLead(env: Env, deps: Deps, r: LeadRow): Promise<{ ok: true } | { ok: false; code: string }> {
  let body: string;
  try {
    body = await leadEnvelope(env.INTAKE_SECRET!, deps.now().getTime(), r);
  } catch {
    return { ok: false, code: 'bad_secret' }; // the secret is not 64 hex characters: nothing is posted
  }
  try {
    const res = await deps.fetch(env.INTAKE_URL!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'manual', // v1.3 has no redirect; a redirect counts as a wrong setup
      signal: AbortSignal.timeout(LEAD_TIMEOUT_MS),
    });
    if (res.status === 409) return { ok: true }; // already saved: delivered
    if (res.status >= 300 && res.status < 400) return { ok: false, code: 'redirect' }; // never followed
    if (res.status !== 200) return { ok: false, code: `http_${res.status}` };
    let data: { ok?: unknown; leadId?: unknown };
    try {
      data = JSON.parse(await res.text());
    } catch {
      return { ok: false, code: 'not_json' }; // the reply was not JSON: a wrong address or setup
    }
    if (data?.ok !== true) return { ok: false, code: 'app_not_ok' };
    return data.leadId === r.id ? { ok: true } : { ok: false, code: 'wrong_lead' };
  } catch {
    return { ok: false, code: 'network' }; // includes the 10-second timeout
  }
}

// Push one entry and record the result in its own columns. Tracking is best effort: if the
// columns are missing (migration not applied) the push still happens once, untracked.
export async function pushLead(env: Env, deps: Deps, r: LeadRow): Promise<boolean> {
  if (!leadEnabled(env)) return false;
  const db = env.DB;
  let tries = 1;
  let claimed = false; // only a claimed row has its result written back
  if (db) {
    try {
      const row = await db
        .prepare(
          "UPDATE submissions SET lead_status = 'sending', lead_tries = lead_tries + 1 WHERE id = ? AND lead_status IN ('pending', 'sending', 'failed') RETURNING lead_tries",
        )
        .bind(r.id)
        .first<{ lead_tries: number }>();
      if (row) {
        tries = row.lead_tries;
        claimed = true;
      }
    } catch {
      logCode('lead_track_failed');
    }
  }
  const result = await postLead(env, deps, r);
  const status = result.ok
    ? 'sent'
    : NO_RETRY.has(result.code) || tries >= LEAD_MAX_TRIES || (result.code === 'http_401' && tries >= LEAD_401_MAX_TRIES)
      ? 'gave_up'
      : 'failed';
  // Written only while the row is still ours ('sending'), so a slow push can never overwrite a
  // newer result. Unclaimed (no columns yet, or tracking failed): the push happened, untracked.
  if (db && claimed) {
    await db
      .prepare("UPDATE submissions SET lead_status = ?, lead_at = ?, lead_detail = ? WHERE id = ? AND lead_status = 'sending'")
      .bind(status, deps.now().toISOString(), result.ok ? null : result.code, r.id)
      .run()
      .catch(() => logCode('lead_track_failed'));
  }
  if (result.ok) {
    logCode('lead_sent', { attempt: tries });
    return true;
  }
  logCode('lead_failed', { detail: result.code, attempt: tries });
  // A passing hiccup alerts nobody (the email already went). A setup problem does, at most every 6 hours.
  if (SETUP_CODES.has(result.code)) await alertThrottled(env, deps, 'lead_setup', SETUP_ALERT_SECONDS);
  return false;
}

// Every 15 minutes, after the email re-send: retry entries not yet in the case app.
export async function runLeadRetry(env: Env, deps: Deps): Promise<{ sent: number; failed: number }> {
  const out = { sent: 0, failed: 0 };
  if (!leadEnabled(env) || !env.DB) return out;
  const now = deps.now().getTime();
  const from = new Date(now - LEAD_WINDOW_HOURS * 3600_000).toISOString();
  const until = new Date(now - LEAD_AFTER_MINUTES * 60_000).toISOString();
  let rows: (LeadRow & { lead_tries: number })[];
  try {
    rows = (
      await env.DB.prepare(
        `SELECT id, created_at, name, phone, email, message, answers, route, outcome, lead_tries FROM submissions
         WHERE is_test = 0 AND lead_status IN ('pending', 'sending', 'failed') AND created_at >= ? AND created_at < ?
         ORDER BY created_at LIMIT ${SCAN_LIMIT}`,
      )
        .bind(from, until)
        .all<LeadRow & { lead_tries: number }>()
    ).results;
  } catch {
    logCode('lead_query_failed'); // includes "migration not applied"
    return out;
  }
  let pushes = 0;
  for (const r of rows) {
    if (pushes >= LEAD_BATCH) break;
    if (r.lead_tries >= LEAD_MAX_TRIES) {
      // Out of tries (a run stopped mid-push): give up; the daily check lists it.
      await env.DB.prepare("UPDATE submissions SET lead_status = 'gave_up' WHERE id = ?").bind(r.id).run().catch(() => logCode('lead_track_failed'));
      continue;
    }
    pushes++;
    if (await pushLead(env, deps, r)) out.sent++;
    else out.failed++;
  }
  return out;
}
