# Website Lead Contract (website side)

The website's copy of the agreement for sending contact-form leads to the firm's case app. The master copy is the case app's "Website Lead Form Contract" v1.3 (12-14-26). If the two differ, the master copy wins and this file is updated to match. No address or secret belongs in this file: the repository is public.

Code: `src/worker/lead.ts`. Local stand-in receiver for testing: `scripts/mock-lead-receiver.mjs` (tests in `tests/lead-mock.test.ts`, which follow the contract's test list).

## Request

- `POST` to the address in the Worker secret `INTAKE_URL`, `Content-Type: application/json`, body at most 32,000 bytes. No redirect is followed.
- Body: `{"v":1,"ts":<unix seconds>,"payload":"<the fields below, as a JSON string>","sig":"<hex>"}`
- `sig` = lowercase hex HMAC-SHA256 of `ts + "." + payload`, keyed with the Worker secret `INTAKE_SECRET` (64 hex characters, used as the 32 bytes they spell; any other format is a setup fault and nothing is posted), over the payload string exactly as sent. The payload is built once and never re-serialized.
- Refused when `ts` is more than 300 seconds off. Every retry gets a new `ts` and `sig`, with the same payload fields.
- No signature headers. The visitor's IP address is never sent.

## Payload fields

Exactly these keys; any other key is refused.

| Key | Required | Value |
|---|---|---|
| `submissionId` | yes | the Worker's database row id (UUID). Same on every retry. The dedupe key |
| `submittedAt` | yes | when the visitor sent the form, ISO time in UTC (`2026-11-03T15:00:00.000Z`). Same on every retry |
| `name` | yes | 1 to 200 characters |
| `phone` | phone or email | 7 to 30 of digits, spaces, `( ) + . -` |
| `email` | phone or email | up to 254 characters |
| `message` | no | what the visitor typed, up to 5,000 characters; left out when blank |
| `how` | no | `accident`, `overtime`, `sick`, `disability`, `other` |
| `when` | no | `month`, `sixMonths`, `year`, `twoYears`, `older`, `unsure` |
| `work` | no | `virginia`, `state`, `federal`, `railroad`, `shipyard`, `outside`, `unsure` |
| `surgery` | no | `yes`, `no`, `unsure` |
| `missedWork` | no | `yes`, `no`, `unsure` |
| `acknowledged` | yes | `true` |
| `siteClass` | no | `priority`, `possible`, `refer`, `unlikely` |
| `screened` | no | `true` when the screening rules flagged the entry (it was still emailed, tagged "[Screened]"); left out otherwise |

What the pick-list words mean (the form's own wording, from `src/worker/intake.ts`):
- `how`: accident = An accident at work; overtime = It built up over time; sick = I got sick from something at work; disability = I need help with Social Security disability; other = Something else or not sure.
- `when`: month = In the last month; sixMonths = 1 to 6 months ago; year = 6 months to a year ago; twoYears = 1 to 2 years ago; older = More than 2 years ago; unsure = Not sure.
- `work`: virginia = A private company, or a city or county government, in Virginia; state = A Virginia state agency; federal = The federal government; railroad = A railroad; shipyard = A shipyard, a port, or on the water; outside = A job outside Virginia; unsure = Not sure.
- `surgery`, `missedWork`: yes, no, unsure (Not sure).

Never sent: the Turnstile token, the hidden trap field, the fill time, the visitor's IP, a combined summary.

## Which entries are sent

Only entries that passed all three bot checks in the Worker: Turnstile (success, hostname `pathfinderlaw.com` or `www.pathfinderlaw.com`, action `lead`), the hidden trap field, and the minimum fill time. All four sorts are sent, and so are entries the screening rules flagged (with `screened: true`). Never the morning self-test.

When Turnstile itself can't be reached (a Cloudflare fault, not a failed check), the entry is not sent, then or later. It stays in the Worker's database and is still emailed to the firm.

## Answers and what the Worker does

| Answer | Worker |
|---|---|
| 200 `{"ok":true,"leadId":"<same id>"}` | delivered (a repeat of a saved id gets this same answer) |
| 409 | delivered (not used by v1.3; accepted anyway) |
| 200 with a different id or `ok` not true, a reply that is not JSON, or a redirect | setup fault: alert, retry on the cron |
| 400 or 413 `bad_payload` (400 only once the signature has passed), 405 (any GET), 415 | contract fault: alert, no retry |
| 401 `bad_signature` (also any broken envelope) or `stale` | alert; retry on the cron with a new `ts` and `sig`, at most 3 times after the first try, then left for a person |
| 429 `rate_limited`, 500 or 503 `server_error`, or no answer in 10 seconds | retry on the cron |

Retries run every 15 minutes for entries 5 minutes to 24 hours old, at most 10 tries in all. The visitor's answer and the email to the firm never wait on the receiver.

## Privacy

The Worker logs only fixed codes and status numbers, never the body, the signature, the secret, or the address. Workers Logs, Logpush, and tail consumers are all off for this Worker, and the only analytics is Cloudflare Web Analytics in the browser, which never sees a form body. Nothing goes to any third party. Form values never go in a URL. Neither side sends an automatic reply to the visitor.

## Secrets

`INTAKE_URL` and `INTAKE_SECRET` are Cloudflare Worker secrets, set by Bryn. TEST and production use different secrets; the TEST one is the Mac mini Keychain item "Pathfinder Intake Receiver TEST". The secret's other copy is in the case app's Google Secret Manager. Rotation: the receiver accepts a "current" and a "next" secret; Bryn sets the next one on both sides, the Worker switches, then the old one is removed. A possible leak is reported to Bryn the same day.
