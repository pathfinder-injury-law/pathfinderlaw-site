#!/usr/bin/env node
// A stand-in for the case app's lead receiver, for local testing only (never deployed).
// It enforces docs/lead-contract.md: the signature headers, the 300-second window, exactly the
// allowed keys and values, the 16,000-byte cap, and one save per submissionId. It keeps leads in
// memory only and forgets them when it stops, so no test data piles up anywhere.
//
// Usage (bound to this Mac only):
//   LEAD_KEY=<a made-up test key> node scripts/mock-lead-receiver.mjs [port]
// Then point a local `wrangler dev` at it with LEAD_ENDPOINT=http://127.0.0.1:<port>/lead and the
// same LEAD_KEY. Extra switches for tests: MOCK_MODE=slow (never answers), MOCK_MODE=down (503).
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_BYTES = 16_000;
export const SKEW_MS = 300_000;
const PICKS = {
  how: ['accident', 'overtime', 'sick', 'disability', 'other'],
  when: ['month', 'sixMonths', 'year', 'twoYears', 'older', 'unsure'],
  work: ['virginia', 'state', 'federal', 'railroad', 'shipyard', 'outside', 'unsure'],
  surgery: ['yes', 'no', 'unsure'],
  missedWork: ['yes', 'no', 'unsure'],
  siteClass: ['priority', 'possible', 'refer', 'unlikely'],
};
const KEYS = new Set(['submissionId', 'submittedAt', 'name', 'phone', 'email', 'message', 'acknowledged', ...Object.keys(PICKS)]);
const UUIDISH = /^[A-Za-z0-9-]{8,64}$/;
const PHONE = /^[0-9 ()+.-]{7,30}$/;
const EMAIL = /^[^\s@<>,;:"]+@[^\s@<>,;:"]+\.[^\s@<>,;:"]{2,}$/;

// The receiver's checks, in the contract's order. Returns [status, body].
export function judge(store, key, headers, raw, now = Date.now()) {
  if (Buffer.byteLength(raw) > MAX_BYTES) return [413, { ok: false }];
  const ts = Number(headers['x-pf-timestamp']);
  const sig = String(headers['x-pf-signature'] ?? '');
  const ip = String(headers['x-pf-client-ip'] ?? '');
  if (!Number.isFinite(ts) || !/^[0-9a-f]{64}$/.test(sig) || Math.abs(now - ts) > SKEW_MS) return [401, { ok: false }];
  const want = createHmac('sha256', key).update(`${ts}.${ip}.${raw}`).digest();
  if (!timingSafeEqual(want, Buffer.from(sig, 'hex'))) return [401, { ok: false }];
  if (store.sigs.has(sig)) return [409, { ok: false }]; // the same signed post twice
  store.sigs.add(sig);
  let b;
  try {
    b = JSON.parse(raw);
  } catch {
    return [400, { ok: false }];
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return [400, { ok: false }];
  if (typeof b.submissionId === 'string' && store.leads.has(b.submissionId)) return [409, { ok: true, submissionId: b.submissionId }];
  const bad =
    Object.keys(b).some((k) => !KEYS.has(k)) ||
    typeof b.submissionId !== 'string' || !UUIDISH.test(b.submissionId) ||
    typeof b.submittedAt !== 'number' || !Number.isFinite(b.submittedAt) ||
    typeof b.name !== 'string' || b.name.length < 1 || b.name.length > 200 ||
    (b.phone === undefined && b.email === undefined) ||
    (b.phone !== undefined && (typeof b.phone !== 'string' || !PHONE.test(b.phone))) ||
    (b.email !== undefined && (typeof b.email !== 'string' || b.email.length > 254 || !EMAIL.test(b.email))) ||
    (b.message !== undefined && (typeof b.message !== 'string' || b.message.length > 5000)) ||
    b.acknowledged !== true ||
    Object.entries(PICKS).some(([k, ok]) => b[k] !== undefined && !ok.includes(b[k]));
  if (bad) return [400, { ok: false }];
  store.leads.set(b.submissionId, b);
  return [200, { ok: true, submissionId: b.submissionId }];
}

export function startMock({ key, port = 0, mode = '', clock = () => Date.now() } = {}) {
  const store = { leads: new Map(), sigs: new Set(), mode, clock };
  const server = createServer((req, res) => {
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url !== '/lead') return send(404, { ok: false });
    if (req.method !== 'POST') return send(405, { ok: false });
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, { ok: false });
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_BYTES + 1) chunks.push(c);
    });
    req.on('end', () => {
      if (store.mode === 'slow') return; // never answers: the caller's 10-second timeout fires
      if (store.mode === 'down') return send(503, { ok: false });
      const raw = Buffer.concat(chunks).toString('utf8');
      const [status, body] = size > MAX_BYTES ? [413, { ok: false }] : judge(store, key, req.headers, raw, store.clock());
      send(status, body); // never logs the body, the signature or the key
    });
  });
  return new Promise((resolve) =>
    server.listen(port, '127.0.0.1', () => resolve({ store, server, url: `http://127.0.0.1:${server.address().port}/lead`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const key = process.env.LEAD_KEY;
  if (!key) {
    console.log('Set LEAD_KEY to a made-up test key first.');
    process.exit(1);
  }
  const m = await startMock({ key, port: Number(process.argv[2] ?? 8790), mode: process.env.MOCK_MODE ?? '' });
  console.log(`Mock lead receiver on ${m.url} (this Mac only). Control+C to stop; nothing is kept.`);
}
