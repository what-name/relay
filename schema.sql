-- Full per-call transcript, event, and visitor log for Relay (optional D1 binding: LOGS_DB)

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_sec INTEGER,
  platform TEXT,
  city TEXT,
  region TEXT,
  country TEXT,
  edge TEXT,
  server TEXT,
  timezone TEXT,
  local_time TEXT,
  asn_org TEXT,
  referer TEXT,
  user_agent TEXT,
  client_json TEXT,
  end_reason TEXT,
  turns INTEGER DEFAULT 0,
  stats_json TEXT,
  history_json TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  turn_id TEXT,
  kind TEXT NOT NULL,
  text TEXT,
  data_json TEXT
);

CREATE TABLE IF NOT EXISTS site_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT,
  platform TEXT,
  city TEXT,
  region TEXT,
  country TEXT,
  edge TEXT,
  asn_org TEXT,
  referer TEXT,
  user_agent TEXT,
  data_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_calls_started ON calls(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_call_seq ON events(call_id, seq);
CREATE INDEX IF NOT EXISTS idx_site_events_ts ON site_events(ts DESC);
