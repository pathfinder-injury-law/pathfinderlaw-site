# Website Lead Contract (website side)

The website's copy of the agreement for sending contact-form leads to the firm's case app. The master copy is the case app's "Website Lead Form Contract" v1.2 (12-13-26, clarified 12-13 on 401 retries). If the two differ, the master copy wins and this file is updated to match. No address or key belongs in this file: the repository is public.

Code: `src/worker/lead.ts`. Local stand-in receiver for testing: `scripts/mock-lead-receiver.mjs` (tests in `tests/lead-mock.test.ts`).

## Request

- `POST` to the address in the Worker secret `LEAD_ENDPOINT`, `Content-Type: application/json`, body at most 16,000 bytes.
- Headers:
  - `x-pf-timestamp`: the Worker's clock in milliseconds since 1970. Refused if more than 300 seconds off.
  - `x-pf-signature`: lowercase hex HMAC-SHA256 of `timestamp + "." + ip + "." + body`, keyed with the Worker secret `LEAD_KEY`. The site always uses an empty `ip`.
  - `x-pf-client-ip`: not sent (optional in the contract; the site never shares the visitor's IP).
- The JSON string is built once, signed, and sent as those exact bytes.

## Body

Exactly these keys; any other key is refused.

| Key | Required | Value |
|---|---|---|
| `submissionId` | yes | the Worker's database row id (UUID). Same on every retry |
| `submittedAt` | yes | when the visitor sent the form, in milliseconds. Same on every retry |
| `name` | yes | 1 to 200 characters |
| `phone` | phone or email | `(804) 555-0100` style; 7 to 30 of digits, spaces, `( ) + . -` |
| `email` | phone or email | up to 254 characters |
| `message` | no | what the visitor typed, up to 5,000 characters; left out when blank |
| `how` | no | `accident`, `overtime`, `sick`, `disability`, `other` |
| `when` | no | `month`, `sixMonths`, `year`, `twoYears`, `older`, `unsure` |
| `work` | no | `virginia`, `state`, `federal`, `railroad`, `shipyard`, `outside`, `unsure` |
| `surgery` | no | `yes`, `no`, `unsure` |
| `missedWork` | no | `yes`, `no`, `unsure` |
| `acknowledged` | yes | `true` |
| `siteClass` | no | `priority`, `possible`, `refer`, `unlikely` |

Never sent: the Turnstile token, the hidden trap field, the fill time, the visitor's IP.

## Which entries are sent

Only entries that passed all three bot checks in the Worker: Turnstile (success, hostname `pathfinderlaw.com` or `www.pathfinderlaw.com`, action `lead`), the hidden trap field, and the minimum fill time. All four sorts are sent, and so are entries the screening rules flagged. Never the morning self-test.

## Answers and what the Worker does

| Answer | Worker |
|---|---|
| 200 `{"ok":true,"submissionId":"<same id>"}` | delivered |
| 409 | delivered (already saved); no retry |
| 200 with a different id, or a reply that is not JSON | setup fault: alert, retry on the cron |
| 400, 405, 413, 415 | contract fault: alert, no retry |
| 401 | alert; retry on the cron with a fresh timestamp and signature, at most 3 times after the first try, then left for a person |
| 429, 5xx, or no answer in 10 seconds | retry on the cron |

Retries run every 15 minutes for entries 5 minutes to 24 hours old, at most 10 tries in all, each with a new timestamp and signature and the same body. The visitor's answer and the email to the firm never wait on the receiver.

## Privacy

The Worker logs only fixed codes and status numbers, never the body, the signature, the key, or the address. Nothing goes to any third party. Form values never go in a URL. Neither side sends an automatic reply to the visitor.

## Secrets

`LEAD_ENDPOINT` and `LEAD_KEY` are Cloudflare Worker secrets, set by Bryn. The key's other copy is in the case app's Google Secret Manager. Rotation: the receiver accepts a "current" and a "next" key; Bryn sets the next key on both sides, the Worker switches, then the old key is removed. A possible leak is reported to Bryn the same day.
