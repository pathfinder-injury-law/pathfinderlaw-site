import { alertThrottled, logCode } from './alerts.ts';
import type { Intake } from './intake.ts';
import type { Deps, Env } from './types.ts';

// Case app lead push: every real entry (it passed Turnstile with action "lead", the trap field and
// the fill time) also goes to the firm's case app, through its signed receiver.
// The agreement is the case app's "Website Lead Form Contract" v1.2 (12-13-26). Change that page
// first (through Bryn), then this file.
//
// This path is EXTRA. The D1 log, the two emails, the email re-send and the daily check do not
// depend on it, so a failure here loses nothing: the lead is already in both inboxes.
//
// Off until both secrets are set (LEAD_ENDPOINT, LEAD_KEY) and never in preview mode.
//
// Signing (contract "Proving the Post Is Real"):
//   x-pf-timestamp = Worker clock in milliseconds (receiver allows 300 s of skew)
//   x-pf-signature = lowercase hex HMAC-SHA256(key = LEAD_KEY, message = ts + "." + ip + "." + body)
//   x-pf-client-ip = not sent. The visitor's IP is optional in v1.2, so the site never shares it and
//                    signs the empty string in its place. Per-visitor limits stay in this Worker.
// The receiver saves each submissionId once (409 on a repeat), so a retry can never add a second
// lead. That is why a 'pending' or 'sending' row is safe to retry.
//
// Success is 200 {"ok":true,"submissionId":"<the same id>"} or 409 (already saved).

export const LEAD_AFTER_MINUTES = 5; // leave a lead alone while its own request may still be pushing it
export const LEAD_WINDOW_HOURS = 24;
export const LEAD_MAX_TRIES = 10; // the first push plus up to 9 retries, about 2 hours
export const LEAD_BATCH = 10; // pushes per cron run
export const LEAD_TIMEOUT_MS = 10_000;
const SCAN_LIMIT = 200;
const SETUP_ALERT_SECONDS = 6 * 3600;

// Codes that mean the setup or the contract is wrong (not a passing hiccup): these ping ALERT_URL,
// at most every 6 hours.
const SETUP_CODES = new Set(['not_json', 'wrong_lead', 'http_400', 'http_401', 'http_403', 'http_404', 'http_405', 'http_413', 'http_415']);
// Contract faults: a retry would get the same answer, so the row gives up at once.
const NO_RETRY = new Set(['http_400', 'http_405', 'http_413', 'http_415']);
// A bad signature (401) may be a passing clock or key-rotation hiccup, so it is retried on the cron
// with a fresh timestamp and signature, but at most 3 times after the first try (contract v1.2,
// clarified 12-13). After that the row is left for a person (the daily check lists it).
export const LEAD_401_MAX_TRIES = 4;

export const leadEnabled = (env: Env) => !env.PREVIEW_MODE && !!env.LEAD_ENDPOINT && !!env.LEAD_KEY;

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
export function leadBody(r: LeadRow): Record<string, string | number | boolean> {
  let picks: Partial<Intake> = {};
  try {
    picks = r.answers ? (JSON.parse(r.answers) as Partial<Intake>) : {};
  } catch {
    picks = {};
  }
  const body: Record<string, string | number | boolean> = {
    submissionId: r.id,
    submittedAt: Date.parse(r.created_at),
    name: r.name,
    phone: r.phone,
    email: r.email,
  };
  const typed = typedMessage(r);
  if (typed) body.message = typed;
  for (const k of PICKS) {
    const v = picks[k];
    if (typeof v === 'string' && v) body[k] = v;
  }
  body.acknowledged = true;
  if (r.route && ROUTES.includes(r.route)) body.siteClass = r.route;
  return body;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function signLead(key: string, ts: number, ip: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${ts}.${ip}.${body}`)));
}

// One signed POST. Returns ok or a fixed error code; never the response text.
export async function postLead(env: Env, deps: Deps, r: LeadRow): Promise<{ ok: true } | { ok: false; code: string }> {
  try {
    const ts = deps.now().getTime();
    const body = JSON.stringify(leadBody(r)); // built once: these exact bytes are signed and sent
    const sig = await signLead(env.LEAD_KEY!, ts, '', body);
    const res = await deps.fetch(env.LEAD_ENDPOINT!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pf-timestamp': String(ts), 'x-pf-signature': sig },
      body,
      signal: AbortSignal.timeout(LEAD_TIMEOUT_MS),
    });
    if (res.status === 409) return { ok: true }; // already saved: delivered
    if (!res.ok) return { ok: false, code: `http_${res.status}` };
    let data: { ok?: unknown; submissionId?: unknown };
    try {
      data = JSON.parse(await res.text());
    } catch {
      return { ok: false, code: 'not_json' }; // an HTML error or sign-in page
    }
    if (data?.ok !== true) return { ok: false, code: 'app_not_ok' };
    return data.submissionId === r.id ? { ok: true } : { ok: false, code: 'wrong_lead' };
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
        `SELECT id, created_at, name, phone, email, message, answers, route, lead_tries FROM submissions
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
