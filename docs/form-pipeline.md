# Contact form pipeline

How the website's contact forms work, what a person must do before launch, and how to check that it is healthy. Written for Bryn and for future Claude sessions. Status as of Oct 28, 2026: code and tests are done; nothing has been deployed and no secret exists in any file.

## How it works, in plain words

1. A visitor fills in the form (the main Contact form, or the sidebar form on bio, practice-area and city pages; both are the same component, `src/components/ContactForm.astro`). The page checks the fields, loads Cloudflare's bot check (Turnstile) the first time the visitor uses the form (not on page load), and sends the entry to `/api/contact`.
2. A small Cloudflare Worker (`src/worker/`) answers only `/api/*`. Every other page is still a plain static file.
3. The Worker checks the entry again on the server (including the required acknowledgement checkbox; an entry without it is refused and never stored).
4. **It saves the entry to the database first** (Cloudflare D1, database `pathfinder-forms-us`, US jurisdiction), before any screening or emailing.
5. It runs the bot checks: Turnstile, the hidden trap field, and a minimum fill time (3 seconds).
6. It screens the message with the rules stored in Cloudflare's settings store (KV, key `rules`). Three outcomes: **lead**, **screened**, **unsure** (unsure is treated as a lead).
7. It emails both inboxes (`bswartz@` and `mtruman@pathfinderlaw.com`, nobody else) through Gmail, sent as `admin@pathfinderlaw.com`, with Reply-To set to the visitor. Screened messages get "[Screened]" at the start of the subject.
8. It records in the database whether the email was delivered. If sending fails, the visitor sees the firm's phone number (804-505-0633) instead of a success message, and the outside alarm is pinged.
9. If Gmail refused the email, the Worker tries again on its own every 15 minutes (up to 3 times, within 24 hours). See "Re-send of undelivered leads" below.
10. **Case app lead push (reworked Dec 13, 2026; off until its two secrets are set).** After the email step, the Worker also posts each real entry to the firm's case app through a signed call. This is extra: steps 4 to 9 do not depend on it. See "Case app lead push" below.

### The step-by-step questions (added Oct 31, 2026)
The form asks one question per screen. Questions, answers and the sorting rule are in `src/worker/intake.ts` (shared by the page and the Worker; the Worker re-sorts on its own and never trusts the page).

1. Name. 2. How did you get hurt? 3. Where do you work? 4. Surgery had or recommended? 5. Missed work or earned less? 6. What happened, and when? (optional) 7. Phone, email and the required checkbox (the attorney-client acknowledgement plus consent to calls and texts about the inquiry).

Every inquiry is emailed to both inboxes. The subject ends with the sorting:
| Subject ends | When | Visitor sees |
|---|---|---|
| PRIORITY case | Surgery had or recommended AND missed work or earned less (Bryn's rule, from the firm's settled-case data) | Thank-you page |
| Possible case | Everything else that is not below, including every "Not sure" | Thank-you page |
| Refer out | Sick from something at work, Social Security disability, or works for a Virginia state agency, the federal government, a railroad, a shipyard or port, or outside Virginia. Questions 3 to 5 are skipped once this is known. | Before Send, a note on the contact step: "Pathfinder handles only Virginia state workers’ comp claims, and your answers suggest this may be a different kind of case. If you leave your info, we’ll have a look and confirm." After Send: "Thanks for your message. We will review and, if we can help, we’ll reach out." Wording is Bryn's (Nov 3). It never promises a referral; referrals are at the firm's discretion. |
| Likely not a case | Injury built up over time | "We'll review it and get back to you" |

The email lists each answer as a plain line ("How hurt: An accident at work") under Name, Email and Phone. Phone numbers must be 10-digit US numbers and are stored and emailed as (804) 555-0100.

### What each outcome does
| Case | Saved | Emailed | Visitor sees |
|---|---|---|---|
| Normal message | yes | yes | Thank-you page |
| Screened by a rule (agency, many links, repeat sender) | yes | yes, with "[Screened]" | Thank-you page |
| Sent in under 3 seconds | yes | yes, with "[Screened]" | Thank-you page |
| Hidden trap field filled in (a bot) | yes, as screened | no | Looks like success (so the bot learns nothing) |
| Turnstile says "not human" | yes, as screened | no | Failure message with the phone number |
| Turnstile token issued for a hostname not in `ALLOWED_HOSTNAMES` | yes, as screened | no | Failure message with the phone number |
| Rules store missing or broken | yes, as unsure | yes, as a normal lead | Thank-you page |
| Turnstile service unreachable | yes | yes (a Cloudflare outage must not cost a lead), subject ends "- spam check unavailable" | Thank-you page |
| `TURNSTILE_SECRET` missing (setup mistake) | yes | yes, subject ends "- TURNSTILE NOT CONFIGURED"; `ALERT_URL` pinged (at most once an hour) and the code `turnstile_not_configured` logged | Thank-you page |
| Database down | no (email only, flagged "NOT saved") | yes | Thank-you page, and the alarm fires |
| Gmail refuses or is down | yes, marked failed | no at first; re-sent automatically within about 15 minutes, up to 3 tries (subject says "(re-sent)") | Failure message with the phone number, alarm fires |
| Missing acknowledgement or bad field | no | no | "Please check the fields" |

### Screening rules (all in KV, none in the code)
- Signals: an agency domain (as the sender or in a link), agency phrases ("virtual assistant", "SEO", "AI employee" and others), links in the message, a repeat sender (same email, 3 earlier messages in 24 hours). "VA" and the phone's country are never signals.
- A message whose own words (the box the person typed in) mention an injury, a job, a doctor or comp words (the `caseWords` list) is **never screened** unless it comes from or links to a known agency domain. Picking answers on the step-by-step form does not count: a sales pitch can click through the questions (a pitch did on Nov 3, 2026). A blank "what happened" box has no pitch words, so it stays a lead. The firm's own name ("Pathfinder Injury Law") is ignored when looking for case words.
- Short case words (4 letters or fewer: "back", "comp", "work", "hurt", "fell", "fall", "pain", "boss", "wage", "job") must be a whole word or take a plain ending (s, ed, er, ing, place and a few more), so "backlinks", "company" and "competitors" in a pitch do not count. Longer stems ("injur", "doctor") still match word beginnings.
- A message that talks to the firm about its own site (for example "Hi Pathfinderlaw team", "pathfinderlaw.com", "your Google ranking", "your website's traffic") is treated like an agency phrase: screened with no case words, unsure with them (reason `firm_pitch`).
- One link to any other site makes the message **unsure**, not spam.
- Any trouble reading or applying the rules makes the message **unsure**.
- No AI scoring.
- The starting rules are in `docs/starter-rules.json`. Add the real agency domains to `agencyDomains` (the file has one placeholder, `example-agency.com`). Claude can tune the rules later with a KV-only key.

### Privacy and ethics built in
- Names, emails, phone numbers and message text are stored only in the database and in the two emails. They are never written to Worker logs or analytics; the Worker logs only fixed event codes such as `send_failed` (a test checks this).
- No IP address is stored. The visitor's address is passed to Cloudflare's Turnstile check only, and not kept.
- Spam (rows marked screened) is deleted after 90 days by the daily job. Leads and unsure rows are kept.
- Every submission, screened ones included, is treated as confidential.
- The email footer repeats that no attorney-client relationship exists and that the sender acknowledged this.
- Lead emails come as a styled email (with a plain-text copy): a colored tag (PRIORITY CASE, POSSIBLE CASE, REFER OUT, LIKELY NOT A CASE, or WEBSITE MESSAGE for the plain form), the name, the phone number with Call and Text buttons, the email, the answers one per line with what happened last in the same style. Brand colors only. Everything the visitor typed is escaped. A yellow "Check this one:" box appears only when something needs a second look, written in plain words (for example "This person has sent the form more than once recently"), never as codes. A phone test that arrives with no "Check this one" box passed every check.
- **When did it happen?** is asked right after "How did you get hurt?" (In the last month, 1 to 6 months ago, 6 months to a year ago, 1 to 2 years ago, More than 2 years ago, Not sure). More than 2 years ago is sorted LIKELY NOT A CASE (Virginia's 2-year filing deadline may have passed) unless it refers out; 1 to 2 years ago sorts as usual and the email warns the deadline may be close. Rule approved by Bryn, Oct 31, 2026.
- Someone who answered the step-by-step questions counts as describing a real case for the repeat-sender rule only, so sending the form again soon is noted, not screened. Pitch phrases, firm pitches and many links are judged on the typed words alone.
- The once-an-hour limit on the "Turnstile not configured" alarm is a self-expiring key (`alert-sent:turnstile_not_configured`) in the same settings store as the rules. It needs no setup and can be ignored.
- On a death claim or an incident that hurt more than one worker, run a conflict check on the names before reading further (plan rule).

### Daily jobs (cron)
| UTC time | Job |
|---|---|
| 12:15 | **Morning self-test.** Sends a message tagged `[Form Test xxxxxxxx]` through the same path, but only to the admin@ mailbox (the sender), so nobody's inbox fills up. If Gmail accepts it, the Worker pings `HEARTBEAT_URL`. If not, no ping, and the outside service raises the alarm. |
| 12:30 | **Daily check**, then the 90-day spam purge. The check emails Bryn only (`ALERT_RECIPIENTS`) and only when something needs attention: a message from yesterday that never reached the inboxes (with the person's name, phone, email and time so they can be called back), the spam filter (Turnstile) down or not configured, the spam rules not loading, or the first day of a 3-day stretch with no submissions. Each problem is written in plain English with what to do. A normal day sends nothing. Each problem is reported once (yesterday's rows only). |

| every 15 minutes | **Re-send of undelivered leads** (`src/worker/resend.ts`). See below. Usually finds nothing and sends nothing. |

Cron runs in UTC. 12:30 UTC is 7:30 a.m. Eastern standard time (now until March 14, 2027). **When daylight time starts, change only the hours in `wrangler.jsonc`, from 12 to 11 (`15 11 * * *` and `30 11 * * *`). Nothing else needs to change.** The Worker picks the job by the minute alone (15 = self-test, 30 = daily check and purge), so keep the minutes at 15 and 30. The re-send cron (`*/15 * * * *`) has no hour, so it never changes. Any other minute is logged as `cron_unrecognized` and does nothing.

### Re-send of undelivered leads (added Nov 12, 2026)
A real lead whose email Gmail refused (Gmail down or erroring) is re-sent automatically:
- **"sending" mark:** every send (the first one and each re-send) first sets `delivery_status` to `sending`, then `sent` or `failed` after Gmail answers. A row left at `sending` means the Worker stopped, or the log could not be updated, after Gmail was called. Gmail may already have delivered it, so it is **never re-sent**; the daily check lists it instead.
- **Which rows:** only `failed` rows (Gmail answered no), with `is_test = 0`, created **more than 5 minutes ago** (so a request still running is left alone) and **less than 24 hours ago** (so an old lead is never mailed days late). `failed` is written only after Gmail refused a send, so bot rows never reach it; bot-check reasons and Turnstile `fail` or `wrong_hostname` are excluded as well. **Every `pending` row is left to the daily check:** it can mean the `sending` mark itself failed and Gmail already has it, or that screening never recorded (possibly a bot).
- **Claim:** just before sending, the row is switched to `sending` only if it is still `failed`. If that does not happen (the original request finished in the meantime, or the database is down), nothing is sent.
- **Batch:** at most 10 send attempts per run. Rows already out of tries do not count toward the 10, so they cannot hold up a newer lead.
- **What is sent:** the same email as the original, to both inboxes with Reply-To set, subject "Website inquiry (re-sent)" (with "[Screened]" first if it was screened), and a first note saying when the person sent it. The step-by-step answers come from the saved message text, so they appear as plain lines, not the colored sorting tag.
- **Tries:** at most 3 per lead (about 45 minutes). The count is kept in the settings store (KV) under `resend:<id>`, expiring after 2 days, so no database change is needed. The try is counted before sending, so a crash mid-send still uses it up. With no settings store, nothing is re-sent.
- **Record:** on success the row becomes `sent`, `delivery_detail` `resent`. On failure it becomes `failed` with the new error code, and `ALERT_URL` is pinged once per run. If that last update fails, the row stays `sending` and is never sent again.
- **After 3 failed tries:** nothing more is sent. The next morning's daily check lists the person to call back, as before (it now counts `sending` rows as undelivered too, alongside `pending` and `failed`).
- **Older failed rows are not touched.** The one lead from before this change (`12cb90c8`, Nov 9, 2026, already called back) is outside the 24-hour window and stays `failed` as the record.

### Case app lead push (reworked Dec 13, 2026)
The agreement is the case app's **"Website Lead Form Contract" v1.3 (12-14-26)**, kept in the case app project (Architect); the website's copy is `docs/lead-contract.md`. It replaced the Nov 19 Google Sheet design: the case app now keeps leads in its own database. If either side needs a change, the contract changes first (through Bryn), then the code.

Code: `src/worker/lead.ts`. Database columns: `migrations/0002_lead_status.sql`, which only adds columns. The push stays off until **both** `INTAKE_URL` and `INTAKE_SECRET` are set, and it never runs in preview mode.

**Which entries go.**
- Every entry that passed all three bot checks: Turnstile (success, an allowed hostname, and the action name `lead`), the hidden trap field, and the minimum fill time.
- All four sorts go (PRIORITY, possible, refer out, likely not a case), and so do entries the screening rules flagged (agency pitches and the like). The case app sorts them again itself.
- Never the morning self-test. Never an entry whose Turnstile check was down or not set up (those are still emailed, as before, and staff add them from the email).
- A page loaded before the action name existed still passes for the email; it just is not forwarded.

**What is sent.** Exactly these keys (the receiver refuses any other): `submissionId` (the database row id), `submittedAt` (ISO time, UTC), `name`, `phone`, `email`, `message` (only what the person typed; left out when blank), `how`, `when`, `work`, `surgery`, `missedWork` (the picks that were asked, as their stored keys such as `sixMonths`), `acknowledged` (always `true`), `siteClass` (the Worker's sort), and `screened` (`true` only when the screening rules flagged it; it was still emailed, tagged). Not sent: the Turnstile token, the trap field, the fill time, or the visitor's IP address.

**Envelope and signing.** The body is `{"v":1,"ts":<unix seconds>,"payload":"<the keys above as a JSON string>","sig":"<hex>"}`.
- `sig`: lowercase hex HMAC-SHA256 of `ts + "." + payload`, keyed with `INTAKE_SECRET` (64 hex characters, decoded to 32 bytes). The payload string is built once and sent exactly as signed.
- The receiver allows 300 seconds of clock difference. No signature headers, and the visitor's IP never leaves the Worker.
- No redirect is followed; a redirect counts as a setup fault.

**Answers.**
- 200 `{"ok":true,"leadId":"<same id>"}`: delivered. A repeat of a saved id gets the same answer. (A 409 is also taken as delivered.)
- 429 `rate_limited`, 500 or 503 `server_error`, any other server error, or no answer in 10 seconds: retried on the cron.
- 400 or 413 `bad_payload`, 405, 415 (contract faults): given up at once, alarm pinged.
- 401 `bad_signature` or `stale`, a reply that isn't JSON, a redirect, or the wrong id echoed (setup faults): alarm pinged, retried with a fresh `ts` and `sig`. A 401 is retried at most 3 times after the first try, then left for a person.

**When it runs.**
- The first push runs in the background after the visitor gets an answer, so the receiver never slows the form.
- The visitor's answer and the email never depend on it.
- An entry whose email failed still goes to the case app.

**Record.** Each push writes `lead_status`: `pending`, then `sending`, then `sent`, `failed`, or `gave_up`. It also writes `lead_tries`, `lead_at`, and `lead_detail` (a code only). The same migration adds `route` (the sort) and `answers` (the picks as JSON keys, so a retry can rebuild the fields; no free text).

**Retry.**
- The `*/15` cron runs the email re-send and then the lead retry.
- It picks `pending`, `sending`, and `failed` rows older than 5 minutes and younger than 24 hours, up to 10 per run.
- Unlike email, a `sending` row is safe to retry, because the receiver saves each `submissionId` once.
- Each retry has a new timestamp and signature, with the same id, body, and `submittedAt`.
- After 10 tries (about 2 hours) a row becomes `gave_up`.

**Alerts.**
- A passing failure alerts nobody, because the email already went.
- A setup or contract problem pings `ALERT_URL`, at most every 6 hours.
- The next morning's daily check lists yesterday's entries that never reached the case app, by name and time only, so they can be added by hand from the email.

**Before migration 0002 is applied,** everything else works as before. The first push still happens once, untracked, and the retry and the daily-check section do nothing.

The Gmail filters from the plan should match only the exact "[Screened]" tag and the "[Form Test" tag, so no filter can bury a real lead.

## Call-tap and form-send counters (added Nov 24, 2026)

Bryn asked to see which pages lead people to call or write. Two counters do that, with no visitor data at all.

- **Call taps.** A tap on any phone link (`tel:`) on any page sends that page's path to `POST /api/tap` with `navigator.sendBeacon` (the listener is in `src/components/Header.astro`). The browser fires it and moves on, so the call is never held up. The Worker counts it only if the request comes from the firm's own site (Origin) and the path is a real page on the site.
- **Form sends.** After a message is accepted and is not screened as spam, the Worker adds 1 for the page it was sent from (the browser's Referer). Failed sends, screened messages, and the morning self-test are not counted.
- **What is stored.** One row per day (Eastern time), page path, and kind (`call` or `form`), holding a count: table `contact_counts`, migration `0003_contact_counts.sql`. No IP address, browser, cookie, name, phone, or message. Each row stops at 100 a day, so a bot cannot run up the database writes the contact form needs.
- **Reading the counts.** `npm run counts` (last 30 days by page), `npm run counts -- 7`, or `npm run counts -- 30 day` (by day). It runs a read-only query through Wrangler, so it needs a Wrangler login. There is no public page or endpoint that shows the counts.
- **Until migration 0003 is applied** to `pathfinder-forms-us`, both counters quietly do nothing (the code catches the missing table) and the form works as before. Apply it after merge, with Bryn's OK: `npx wrangler d1 migrations apply pathfinder-forms-us --remote`. That command applies every migration not yet applied. Migration 0002 belongs to the case app lead push (PR 138); if 138 is not merged yet, only 0003 runs, and 0002 can follow later, since each migration is tracked by name.

## Secrets and settings (names are exact)

| Name | Type | What it is | Who adds it |
|---|---|---|---|
| `GOOGLE_SA_KEY` | Worker secret | The whole JSON key file of the service account `forms-sender@pathfinder-forms-sender.iam.gserviceaccount.com` | Bryn pastes it into the secret box; nobody views or stores it |
| `TURNSTILE_SECRET` | Worker secret | The Turnstile site's secret key | Bryn |
| `HEARTBEAT_URL` | Worker secret | The check-in service's "I am alive" address | Bryn (after the vendor is chosen) |
| `ALERT_URL` | Worker secret | The check-in service's "failure" address | Bryn |
| `INTAKE_URL` | Worker secret | The case app receiver's address, supplied by the case app team. Kept out of the public repo. | Bryn |
| `INTAKE_SECRET` | Worker secret | The shared lead secret (TEST and production differ). The same value sits in the case app's Google Secret Manager. To rotate: the case app accepts a "next" secret alongside the current one, Bryn changes this secret to the next one, then the old one is removed there. | Bryn; nobody else views or stores it |
| `PUBLIC_TURNSTILE_SITE_KEY` | Build variable (not secret; it is public on the page) | Turnstile's public site key | Set in the live Worker's Build variables |
| `ALLOWED_HOSTNAMES` | Plain variable in `wrangler.jsonc` (not secret) | Comma-separated hostnames a Turnstile token may be issued for. Default `pathfinderlaw.com,www.pathfinderlaw.com` (also used if unset). A token from any other hostname is stored as screened (`turnstile_wrong_hostname`), not emailed, and the visitor sees the phone number, the same as a failed check. For the launch test, add the locked test hostname to the list in `wrangler.jsonc`, deploy, test, then remove it. Edit it in the file, not the dashboard: every deploy resets plain variables to the file. | Claude or Bryn, by a commit |

Previews need none of these. The previews build uses Cloudflare's published always-pass Turnstile test key automatically. A **live** build (`PUBLIC_SITE_LIVE=1`) with no `PUBLIC_TURNSTILE_SITE_KEY` fails on purpose, so the test key can never go live by accident.

## One-time steps for a human (in order)

1. **Create the Turnstile site** (Cloudflare dashboard, production account, Turnstile) for `pathfinderlaw.com` (add the `*.workers.dev` hostname only if testing there). Copy the site key and the secret key.
2. **Set the build variable** `PUBLIC_TURNSTILE_SITE_KEY` on the live Worker (Settings, Build, Variables and secrets, Build section).
3. **Add the four secrets** on the live Worker `pathfinderlaw-site` (Settings, Variables and Secrets, type Secret): `GOOGLE_SA_KEY`, `TURNSTILE_SECRET`, `HEARTBEAT_URL`, `ALERT_URL`. Create the Google JSON key only on the day of launch testing (Google may block key creation by organization policy; check first).
4. **Apply the database migration** (creates the table). One command, from a copy of this repo, logged in to Cloudflare as admin@:
   ```bash
   npx wrangler d1 migrations apply pathfinder-forms-us --remote
   ```
5. **Add the rules** to the settings store:
   ```bash
   npx wrangler kv key put --binding SETTINGS --remote rules --path docs/starter-rules.json
   ```
   (Edit the agency domains in that file first. Use a copy outside the repo if the list should stay private; the repo is public.)
6. **Cron triggers** are already declared in `wrangler.jsonc` (`15 12 * * *`, `30 12 * * *`, and `*/15 * * * *`) and are created when the live Worker deploys. After a deploy, confirm all three appear under the Worker's Settings, Triggers.
7. **Add the rate-limit rule** in the Cloudflare dashboard (Security, WAF, Rate limiting rules). Rate limiting is not coded:
   - If incoming requests match: URI Path equals `/api/contact` and Method equals `POST`
   - Count by IP address; the free plan offers a short window (10 seconds in my understanding; check the screen), so use the largest limit the screen allows that stops floods, for example 5 requests per window
   - Action: Block, for the longest duration offered
   - A blocked visitor sees the form's failure message with the phone number.
8. **Choose the outside check-in service** (free tier, texts both phones and emails). Create two checks: a **heartbeat** expected daily by about 7:45 a.m. Eastern (give its ping address to `HEARTBEAT_URL`) and a **failure** address that alerts at once (`ALERT_URL`). The Worker only does a plain GET, so any vendor that supports this works.
9. **Gmail filters** (Bryn or Claude): label and keep in the inbox "[Screened]" and "[Form Test" subjects.

### Testing the lead push (before switch-on)
Fake people only. Any local server binds to 127.0.0.1 only. No address or secret goes in this public repo.
- **Stage 1 (now): the case app's Firebase emulator on the Mac mini.** A local `wrangler dev` posts to the emulator's localhost address. Nothing is deployed or written to the case app's TEST database (it holds real pilot cases). The secret comes from the Keychain item "Pathfinder Intake Receiver TEST" (created by Bryn) by command substitution, never typed, shown, or written to a file.
- **Stage 2 (with the case app's Intake slice):** a deployed TEST address, after the case app's Audit review and Bryn's yes.
- **Mock receiver first.** `scripts/mock-lead-receiver.mjs` enforces `docs/lead-contract.md` on this Mac only (127.0.0.1, made-up key, keeps nothing). `tests/lead-mock.test.ts` runs the Worker's push against it over real HTTP: a good lead, a duplicate, a wrong key, a stale timestamp, a bad payload, a timeout, and the retry schedule. To try it by hand: `INTAKE_SECRET=<made-up> node scripts/mock-lead-receiver.mjs`, then `wrangler dev --ip 127.0.0.1` with `INTAKE_URL=http://127.0.0.1:8790/lead` and the same made-up `INTAKE_SECRET` (a local Worker only forwards entries with a real Turnstile pass, so use the test file for the full path).
- **Contract steps (signature, duplicate, sizes, fields).** The same list, run against the emulator from this Mac with the signing code in `lead.ts`.
- **Through the Worker.** Cloudflare's always-pass Turnstile test key returns no action name and the hostname `example.com`, so a locally run Worker never forwards (by design). The Worker's own paths (background push, cron retry, fallback when the receiver is wrong or down) are covered by `tests/lead.test.ts`. The first real end-to-end entry is the switch-on test below.
- No test email goes to mtruman@. Locally Gmail is not configured, so nothing is sent.

### Switching on the lead push (each step is an account change and needs Bryn's own yes)
1. Apply the column migration: `npx wrangler d1 migrations apply pathfinder-forms-us --remote` (adds columns only).
2. Bryn adds the Worker secrets `INTAKE_URL` and `INTAKE_SECRET` (Settings, Variables and Secrets, type Secret). The live receiver must exist first.
3. Send a test from a phone on the live site. Confirm with the case app team that one lead arrived, then confirm the database row shows `lead_status = sent` (read the status only).
4. To switch it off, delete either secret. Nothing else changes.

## Launch checklist
- [ ] Steps 1 to 9 above done
- [ ] `node --test tests/` passes and `npm run build` succeeds
- [ ] After deploy, post a real test from a phone on the live site; confirm it arrives in both inboxes with Reply-To set and a row appears in the database
- [ ] Test the acknowledgement: the form must refuse to send with the box unchecked
- [ ] Test the alarm path: open the `ALERT_URL` address once by hand and confirm both phones are alerted
- [ ] Confirm the morning test arrives and the heartbeat shows green the next morning
- [ ] Confirm no daily-check email arrives on a normal morning
- [ ] Confirm the privacy policy mentions Turnstile, Web Analytics, and the retention schedule
- [ ] Confirm the old Gravity Forms and Mailgun stop being used at cutover; Seventh Wall confirms deletion in writing
- [ ] Put a reminder on the calendar for March 2027 to change the cron hours in `wrangler.jsonc` from 12 to 11 (daylight time; hours only)

## Running the tests and a local trial
```bash
node --test tests/
```
The tests use Node's built-in SQLite as a stand-in for D1 and mock Google, Turnstile and the check-in service. They cover: validation, every screening rule, all outcomes in the table above, the Google sign-in (RS256) and its scope, no personal data in logs, preview mode, the morning test, the daily check, the purge, and the re-send (`tests/resend.test.ts`).

To run the Worker locally with a local database (nothing remote, nothing real is sent), create a file `.dev.vars` (it is git-ignored) with fake values and these three override variables pointing at a local stand-in server: `GOOGLE_TOKEN_URL`, `GMAIL_SEND_URL`, `TURNSTILE_VERIFY_URL`. Then:
```bash
npm run build
npx wrangler d1 migrations apply pathfinder-forms-us --local
npx wrangler kv key put --binding SETTINGS --local rules --path docs/starter-rules.json
npx wrangler dev --local --ip 127.0.0.1 --test-scheduled
```
Trigger a cron by hand with `curl "127.0.0.1:8787/cdn-cgi/handler/scheduled?cron=30+12+*+*+*"`. If the installed local runtime is older than the compatibility date in `wrangler.jsonc`, add `--compatibility-date` with the date it names (local only).

## Known limits and decisions
- **Admin@ sends all mail.** A flood could hit admin@'s daily Gmail limit; the rate-limit rule and Turnstile guard against that. Changing admin@'s password is a planned event (see the plan), not automatic.
- **Bot-check failures are not emailed.** A Turnstile "not human" result and a filled trap field are saved but not emailed, to keep floods out of the inboxes. A real person who fails Turnstile sees the phone number. Both stay in the database for 90 days; they are not emailed or reported.
- **Daily check window.** The delivery check looks at yesterday's rows only, so a message still being processed is never reported as lost, and each problem is reported once.
- **Re-send window.** A failed lead is re-sent only within 24 hours of when it was sent, and at most 3 times. A lead that misses that window is reported by the daily check, never mailed late.
- **Logs.** Cloudflare may record the request path and time for the Worker; the Worker itself never writes message content. Do not add `console.log` of any submission field.
- **Preview mode** (`PREVIEW_MODE` in `wrangler.preview.jsonc`) validates exactly as live, then sends and stores nothing and answers "Preview: nothing was sent."
