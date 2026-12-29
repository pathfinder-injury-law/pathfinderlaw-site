-- Lets contact_counts also hold taps on the "Text Us" link (kind 'text').
-- SQLite cannot change a CHECK rule in place, so the table is rebuilt and every
-- existing count is copied over. Still no visitor data. Until this is applied,
-- calls and forms count as before and text taps are not counted.
CREATE TABLE contact_counts_new (
  day   TEXT NOT NULL,                              -- YYYY-MM-DD, Eastern time
  page  TEXT NOT NULL,                              -- the page's path, e.g. /contact/
  kind  TEXT NOT NULL CHECK (kind IN ('call', 'text', 'form')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, page, kind)
);
INSERT INTO contact_counts_new (day, page, kind, count) SELECT day, page, kind, count FROM contact_counts;
DROP TABLE contact_counts;
ALTER TABLE contact_counts_new RENAME TO contact_counts;
