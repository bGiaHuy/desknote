-- Desknote Remote Planner D1 Schema
-- All device tokens are stored exclusively as SHA-256 hex digests.

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ai', 'agent')),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_devices_role ON devices (role);

-- Singleton authoritative state row (id = 1).
CREATE TABLE IF NOT EXISTS planner_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state_version INTEGER NOT NULL DEFAULT 0,
  snapshot_version INTEGER NOT NULL DEFAULT 0,
  window_from TEXT,
  window_to TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Saigon',
  snapshot_json TEXT,
  snapshot_hash TEXT,
  snapshot_updated_at INTEGER,
  agent_device_id TEXT
);

INSERT OR IGNORE INTO planner_state (id, state_version, snapshot_version, timezone)
VALUES (1, 0, 0, 'Asia/Saigon');

-- Monotonic version log enforces strict optimistic concurrency inside D1 batch transactions.
CREATE TABLE IF NOT EXISTS version_log (
  version INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('enqueue', 'sync_commit')),
  actor_device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Versioned idempotent offline write queue for assistant-owned dated events only.
CREATE TABLE IF NOT EXISTS queued_ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create_event', 'update_event', 'delete_event')),
  event_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  target_version INTEGER NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rejected')),
  result_reason TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE (device_id, idempotency_key),
  FOREIGN KEY (device_id) REFERENCES devices (device_id)
);

CREATE INDEX IF NOT EXISTS idx_queued_ops_status_seq ON queued_ops (status, seq);
CREATE INDEX IF NOT EXISTS idx_queued_ops_event ON queued_ops (event_id, seq);
