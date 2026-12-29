-- Cloudflare D1 (SQLite). All public submissions begin pending.
CREATE TABLE IF NOT EXISTS weather_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 40),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 3 AND 1200),
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','removed')),
  CHECK (status <> 'approved' OR published_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS weather_comments_status_id ON weather_comments(status,id DESC);
CREATE INDEX IF NOT EXISTS weather_comments_cleanup ON weather_comments(status,created_at);

-- Short-lived keyed digests only, separate from the discussion rows. No raw IPs.
CREATE TABLE IF NOT EXISTS weather_comment_limits (
  client_key TEXT NOT NULL CHECK (length(client_key)=64),
  bucket INTEGER NOT NULL,
  hits INTEGER NOT NULL CHECK (hits BETWEEN 1 AND 6),
  PRIMARY KEY(client_key,bucket)
);
CREATE INDEX IF NOT EXISTS weather_comment_limits_bucket ON weather_comment_limits(bucket);
