-- 日迹 (riji) 与 Meta Muse 云端同步与 MCP 数据表（仅存非私密数据，隐私空间内容绝不上传）

CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  date TEXT NOT NULL DEFAULT '',
  time TEXT NOT NULL DEFAULT '',
  repeat TEXT NOT NULL DEFAULT 'none',
  advance INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  done_json TEXT NOT NULL DEFAULT '{}',
  interval_unit TEXT,
  interval_n INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS diary (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  location_lat REAL,
  location_lng REAL,
  location_address TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_diary_date ON diary(date DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS mood_logs (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  at INTEGER NOT NULL,
  level INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_mood_date ON mood_logs(date DESC, at DESC);

CREATE TABLE IF NOT EXISTS birthdays (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'solar',
  year INTEGER,
  month INTEGER NOT NULL,
  day INTEGER NOT NULL,
  leap INTEGER NOT NULL DEFAULT 0,
  advance_json TEXT NOT NULL DEFAULT '[0,1]',
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alarms (
  id TEXT PRIMARY KEY,
  time TEXT NOT NULL DEFAULT '07:00',
  label TEXT NOT NULL DEFAULT '',
  repeat TEXT NOT NULL DEFAULT 'workday',
  days_json TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
  snooze INTEGER NOT NULL DEFAULT 10,
  vibrate INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  once_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS medications (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  dosage TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  plan_json TEXT NOT NULL DEFAULT '',
  stock REAL,
  unit TEXT NOT NULL DEFAULT '片',
  low_stock REAL,
  expiry TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS med_logs (
  id TEXT PRIMARY KEY,
  med_id TEXT NOT NULL,
  med_name TEXT NOT NULL,
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  action_at INTEGER NOT NULL,
  scheduled INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_med_logs_date ON med_logs(date DESC, time DESC);

CREATE TABLE IF NOT EXISTS medical_records (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  illness TEXT NOT NULL,
  symptoms TEXT NOT NULL DEFAULT '',
  hospital TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  doctor TEXT NOT NULL DEFAULT '',
  advice TEXT NOT NULL DEFAULT '',
  follow_up TEXT,
  med_ids_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_medical_records_date ON medical_records(date DESC);

CREATE TABLE IF NOT EXISTS bridge_meta (
  key TEXT PRIMARY KEY,
  val TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  item_id TEXT NOT NULL,
  op TEXT NOT NULL,
  payload TEXT,
  source TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_seq_source ON changes(seq, source);

CREATE TABLE IF NOT EXISTS muse_notified (
  dedup_key TEXT PRIMARY KEY,
  notified_at INTEGER NOT NULL,
  summary TEXT NOT NULL DEFAULT ''
);
