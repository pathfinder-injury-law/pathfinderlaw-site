#!/usr/bin/env node
// A stand-in for the case app's lead receiver, for local testing only (never deployed).
// It enforces docs/lead-contract.md (contract v1.3): the envelope {v, ts, payload, sig}, the
// signature over ts + "." + payload, the 300-second window, exactly the allowed keys and values,
// the 32,000-byte cap, a 64-hex secret used as 32 bytes, any envelope fault answered as 401
// bad_signature, and one save per submissionId. It keeps leads in memory only and forgets
// them when it stops, so no test data piles up anywhere.
//
// Usage (bound to this Mac only):
//   INTAKE_SECRET=<a made-up 64-hex test secret> node scripts/mock-lead-receiver.mjs [port]
// Then point a local `wrangler dev` at it with INTAKE_URL=http://127.0.0.1:<port>/lead and the
// same INTAKE_SECRET. Extra switches: MOCK_MODE=slow (never answers), down (503), busy (429).
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_BYTES = 32_000;
export const SKEW_SECONDS = 300;
const PICKS = {
  how: ['accident', 'overtime', 'sick', 'disability', 'other'],
  when: ['month', 'sixMonths', 'year', 'twoYears', 'older', 'unsure'],
  work: ['virginia', 'state', 'federal', 'railroad', 'shipyard', 'outside', 'unsure'],
  surgery: ['yes', 'no', 'unsure'],
  missedWork: ['yes', 'no', 'unsure'],
  siteClass: ['priority', 'possible', 'refer', 'unlikely'],
};
const KEYS = new Set(['submissionId', 'submittedAt', 'name', 'phone', 'email', 'message', 'acknowledged', 'screened', ...Object.keys(PICKS)]);
const UUIDISH = /^[A-Za-z0-9-]{8,64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const PHONE = /^[0-9 ()+.-]{7,30}$/;
const EMAIL = /^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]{2,}$/;

const no = (status, error) => [status, { ok: false, error }];

// The receiver's checks, in the contract's order: size, envelope, signature, freshness, payload
// fields, then dedupe and save. Returns [status, body].
export function judge(store, key, raw, nowMs = Date.now()) {
  if (Buffer.byteLength(raw) > MAX_BYTES) return no(413, 'bad_payload');
  if (!/^[0-9a-fA-F]{64}$/.test(key)) return no(500, 'server_error'); // receiver not set up
  // Any envelope fault is answered as a bad signature: nothing in it can be trusted yet.
  let env;
  try {
    env = JSON.parse(raw);
  } catch {
    return no(401, 'bad_signature');
  }
  if (!env || typeof env !== 'object' || Array.isArray(env)) return no(401, 'bad_signature');
  const { v, ts, payload, sig } = env;
  if (Object.keys(env).length !== 4 || Object.keys(env).some((k) => !['v', 'ts', 'payload', 'sig'].includes(k)) || v !== 1 || !Number.isSafeInteger(ts) || typeof payload !== 'string' || typeof sig !== 'string') {
    return no(401, 'bad_signature');
  }
  const want = createHmac('sha256', Buffer.from(key, 'hex')).update(`${ts}.${payload}`, 'utf8').digest();
  if (!/^[0-9a-f]{64}$/.test(sig) || !timingSafeEqual(want, Buffer.from(sig, 'hex'))) return no(401, 'bad_signature');
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > SKEW_SECONDS) return no(401, 'stale');
  let b;
  try {
    b = JSON.parse(payload);
  } catch {
    return no(400, 'bad_payload');
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return no(400, 'bad_payload');
  const bad =
    Object.keys(b).some((k) => !KEYS.has(k)) ||
    typeof b.submissionId !== 'string' || !UUIDISH.test(b.submissionId) ||
    typeof b.submittedAt !== 'string' || !ISO.test(b.submittedAt) ||
    typeof b.name !== 'string' || b.name.length < 1 || b.name.length > 200 ||
    (b.phone === undefined && b.email === undefined) ||
    (b.phone !== undefined && (typeof b.phone !== 'string' || !PHONE.test(b.phone))) ||
    (b.email !== undefined && (typeof b.email !== 'string' || b.email.length > 254 || !EMAIL.test(b.email))) ||
    (b.message !== undefined && (typeof b.message !== 'string' || b.message.length > 5000)) ||
    b.acknowledged !== true ||
    (b.screened !== undefined && b.screened !== true) ||
    Object.entries(PICKS).some(([k, ok]) => b[k] !== undefined && !ok.includes(b[k]));
  if (bad) return no(400, 'bad_payload');
  // A repeat answers exactly like a first save, and nothing new is stored.
  if (!store.leads.has(b.submissionId)) store.leads.set(b.submissionId, { ...b, signedPayload: payload });
  return [200, { ok: true, leadId: b.submissionId }];
}

export function startMock({ key, port = 0, mode = '', clock = () => Date.now() } = {}) {
  const store = { leads: new Map(), mode, clock };
  const server = createServer((req, res) => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url !== '/lead') return send(404, { ok: false, error: 'bad_payload' });
    if (req.method !== 'POST') return send(405, { ok: false, error: 'bad_payload' }); // GET included
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_BYTES + 1) chunks.push(c);
    });
    req.on('end', () => {
      if (store.mode === 'slow') return; // never answers: the caller's 10-second timeout fires
      if (store.mode === 'down') return send(503, { ok: false, error: 'server_error' });
      if (store.mode === 'busy') return send(429, { ok: false, error: 'rate_limited' });
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(400, { ok: false, error: 'bad_payload' });
      const raw = Buffer.concat(chunks).toString('utf8');
      const [status, body] = size > MAX_BYTES ? no(413, 'bad_payload') : judge(store, key, raw, store.clock());
      send(status, body); // never logs the body, the signature or the secret
    });
  });
  return new Promise((resolve) =>
    server.listen(port, '127.0.0.1', () =>
      resolve({ store, server, url: `http://127.0.0.1:${server.address().port}/lead`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) }),
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const key = process.env.INTAKE_SECRET;
  if (!key) {
    console.log('Set INTAKE_SECRET to a made-up 64-hex test secret first.');
    process.exit(1);
  }
  const m = await startMock({ key, port: Number(process.argv[2] ?? 8790), mode: process.env.MOCK_MODE ?? '' });
  console.log(`Mock lead receiver on ${m.url} (this Mac only). Control+C to stop; nothing is kept.`);
}
