-- Case app lead push (src/worker/lead.ts, contract "Website Lead Form Contract" v1.2, 12-13-26).
-- Additive only: no existing column changes, and rows from before the push was switched on keep
-- lead_status NULL (never back-filled).
ALTER TABLE submissions ADD COLUMN route TEXT;          -- priority | possible | refer | unlikely (step-by-step form only)
ALTER TABLE submissions ADD COLUMN answers TEXT;        -- the step-by-step picks as JSON keys, e.g. {"how":"accident"}; no free text
ALTER TABLE submissions ADD COLUMN lead_status TEXT;    -- NULL (not for the case app) | pending | sending | sent | failed | gave_up
ALTER TABLE submissions ADD COLUMN lead_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE submissions ADD COLUMN lead_at TEXT;        -- ISO 8601, UTC, of the last try
ALTER TABLE submissions ADD COLUMN lead_detail TEXT;    -- a code only, e.g. 'network', 'http_401'

CREATE INDEX IF NOT EXISTS idx_submissions_lead ON submissions (lead_status, created_at);
