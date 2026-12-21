/**
 * D1 数据库结构自愈、实体类型定义与读写封装。
 * 所有由 Muse 发起的增删改操作都会同时写入镜像表和 changes 变更日志（source = 'muse'），
 * 手机端日迹同步时拉取 changes 即可增量合并并自动重排系统闹钟。
 */

export type EntityName =
  | "reminders"
  | "diary"
  | "mood_logs"
  | "birthdays"
  | "alarms"
  | "medications"
  | "med_logs"
  | "medical_records";

export interface ReminderDto {
  id: string;
  title: string;
  date: string; // YYYY-MM-DD，空字符串表示无时间待办
  time: string; // HH:mm，空字符串表示全天
  repeat: string; // none | daily | weekly | monthly | yearly | interval
  advance: number;
  note: string;
  done: Record<string, boolean>;
  intervalUnit: string | null;
  intervalN: number | null;
  updatedAt: number;
}

export interface DiaryDto {
  id: string;
  date: string;
  text: string;
  locationLat: number | null;
  locationLng: number | null;
  locationAddress: string | null;
  updatedAt: number;
}

export interface MoodDto {
  id: string;
  date: string;
  at: number;
  level: number; // 1..5
  note: string;
}

export interface BirthdayDto {
  id: string;
  name: string;
  type: "solar" | "lunar";
  year: number | null;
  month: number;
  day: number;
  leap: boolean;
  advance: number[];
  note: string;
  updatedAt: number;
}

export interface AlarmDto {
  id: string;
  time: string;
  label: string;
  repeat: "once" | "daily" | "workday" | "restday" | "custom";
  days: number[];
  snooze: number;
  vibrate: boolean;
  enabled: boolean;
  onceAt: number | null;
  updatedAt: number;
}

export interface MedicationDto {
  id: string;
  name: string;
  dosage: string;
  note: string;
  plan: string;
  stock: number | null;
  unit: string;
  lowStock: number | null;
  expiry: string | null;
  active: boolean;
  updatedAt: number;
}

export interface MedLogDto {
  id: string;
  medId: string;
  medName: string;
  date: string;
  time: string;
  amount: number;
  status: "taken" | "skipped";
  actionAt: number;
  scheduled: boolean;
}

export interface MedicalRecordDto {
  id: string;
  date: string;
  illness: string;
  symptoms: string;
  hospital: string;
  department: string;
  doctor: string;
  advice: string;
  followUp: string | null;
  medIds: string[];
  note: string;
  updatedAt: number;
}

export interface ChangeRecord {
  seq: number;
  entity: EntityName;
  itemId: string;
  op: "upsert" | "delete";
  payload: unknown | null;
  source: "muse" | "phone";
  at: number;
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, title TEXT NOT NULL, date TEXT NOT NULL DEFAULT '', time TEXT NOT NULL DEFAULT '', repeat TEXT NOT NULL DEFAULT 'none', advance INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', done_json TEXT NOT NULL DEFAULT '{}', interval_unit TEXT, interval_n INTEGER, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS diary (id TEXT PRIMARY KEY, date TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', location_lat REAL, location_lng REAL, location_address TEXT, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_diary_date ON diary(date DESC, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS mood_logs (id TEXT PRIMARY KEY, date TEXT NOT NULL, at INTEGER NOT NULL, level INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '')`,
  `CREATE INDEX IF NOT EXISTS idx_mood_date ON mood_logs(date DESC, at DESC)`,
  `CREATE TABLE IF NOT EXISTS birthdays (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'solar', year INTEGER, month INTEGER NOT NULL, day INTEGER NOT NULL, leap INTEGER NOT NULL DEFAULT 0, advance_json TEXT NOT NULL DEFAULT '[0,1]', note TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS alarms (id TEXT PRIMARY KEY, time TEXT NOT NULL DEFAULT '07:00', label TEXT NOT NULL DEFAULT '', repeat TEXT NOT NULL DEFAULT 'workday', days_json TEXT NOT NULL DEFAULT '[1,2,3,4,5]', snooze INTEGER NOT NULL DEFAULT 10, vibrate INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1, once_at INTEGER, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS medications (id TEXT PRIMARY KEY, name TEXT NOT NULL, dosage TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', plan_json TEXT NOT NULL DEFAULT '', stock REAL, unit TEXT NOT NULL DEFAULT '片', low_stock REAL, expiry TEXT, active INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS med_logs (id TEXT PRIMARY KEY, med_id TEXT NOT NULL, med_name TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL, amount REAL NOT NULL DEFAULT 1, status TEXT NOT NULL, action_at INTEGER NOT NULL, scheduled INTEGER NOT NULL DEFAULT 1)`,
  `CREATE INDEX IF NOT EXISTS idx_med_logs_date ON med_logs(date DESC, time DESC)`,
  `CREATE TABLE IF NOT EXISTS medical_records (id TEXT PRIMARY KEY, date TEXT NOT NULL, illness TEXT NOT NULL, symptoms TEXT NOT NULL DEFAULT '', hospital TEXT NOT NULL DEFAULT '', department TEXT NOT NULL DEFAULT '', doctor TEXT NOT NULL DEFAULT '', advice TEXT NOT NULL DEFAULT '', follow_up TEXT, med_ids_json TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_medical_records_date ON medical_records(date DESC)`,
  `CREATE TABLE IF NOT EXISTS bridge_meta (key TEXT PRIMARY KEY, val TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, item_id TEXT NOT NULL, op TEXT NOT NULL, payload TEXT, source TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_changes_seq_source ON changes(seq, source)`,
  `CREATE TABLE IF NOT EXISTS muse_notified (dedup_key TEXT PRIMARY KEY, notified_at INTEGER NOT NULL, summary TEXT NOT NULL DEFAULT '')`,
];

/** 幂等建表：即使用户忘记跑 d1 migrations apply，首次请求也会自动建好表 */
export async function ensureSchema(db: D1Database): Promise<void> {
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// ---------------- 行 -> DTO 转换 ----------------

export function rowToReminder(r: Record<string, unknown>): ReminderDto {
  return {
    id: String(r.id),
    title: String(r.title ?? ""),
    date: String(r.date ?? ""),
    time: String(r.time ?? ""),
    repeat: String(r.repeat ?? "none"),
    advance: Number(r.advance ?? 0),
    note: String(r.note ?? ""),
    done: safeJsonParse<Record<string, boolean>>(r.done_json, {}),
    intervalUnit: r.interval_unit != null ? String(r.interval_unit) : null,
    intervalN: r.interval_n != null ? Number(r.interval_n) : null,
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export function rowToDiary(r: Record<string, unknown>): DiaryDto {
  return {
    id: String(r.id),
    date: String(r.date ?? ""),
    text: String(r.text ?? ""),
    locationLat: r.location_lat != null ? Number(r.location_lat) : null,
    locationLng: r.location_lng != null ? Number(r.location_lng) : null,
    locationAddress: r.location_address != null ? String(r.location_address) : null,
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export function rowToMood(r: Record<string, unknown>): MoodDto {
  return {
    id: String(r.id),
    date: String(r.date ?? ""),
    at: Number(r.at ?? 0),
    level: Number(r.level ?? 3),
    note: String(r.note ?? ""),
  };
}

export function rowToBirthday(r: Record<string, unknown>): BirthdayDto {
  return {
    id: String(r.id),
    name: String(r.name ?? ""),
    type: r.type === "lunar" ? "lunar" : "solar",
    year: r.year != null ? Number(r.year) : null,
    month: Number(r.month ?? 1),
    day: Number(r.day ?? 1),
    leap: Number(r.leap ?? 0) !== 0,
    advance: safeJsonParse<number[]>(r.advance_json, [0, 1]),
    note: String(r.note ?? ""),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export function rowToAlarm(r: Record<string, unknown>): AlarmDto {
  const rep = String(r.repeat ?? "workday");
  const validRep =
    rep === "once" || rep === "daily" || rep === "workday" || rep === "restday" || rep === "custom"
      ? rep
      : "workday";
  return {
    id: String(r.id),
    time: String(r.time ?? "07:00"),
    label: String(r.label ?? ""),
    repeat: validRep,
    days: safeJsonParse<number[]>(r.days_json, [1, 2, 3, 4, 5]),
    snooze: Number(r.snooze ?? 10),
    vibrate: Number(r.vibrate ?? 1) !== 0,
    enabled: Number(r.enabled ?? 1) !== 0,
    onceAt: r.once_at != null ? Number(r.once_at) : null,
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export function rowToMedication(r: Record<string, unknown>): MedicationDto {
  return {
    id: String(r.id),
    name: String(r.name ?? ""),
    dosage: String(r.dosage ?? ""),
    note: String(r.note ?? ""),
    plan: String(r.plan_json ?? ""),
    stock: r.stock != null ? Number(r.stock) : null,
    unit: String(r.unit ?? "片"),
    lowStock: r.low_stock != null ? Number(r.low_stock) : null,
    expiry: r.expiry != null ? String(r.expiry) : null,
    active: Number(r.active ?? 1) !== 0,
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export function rowToMedLog(r: Record<string, unknown>): MedLogDto {
  return {
    id: String(r.id),
    medId: String(r.med_id ?? ""),
    medName: String(r.med_name ?? ""),
    date: String(r.date ?? ""),
    time: String(r.time ?? ""),
    amount: Number(r.amount ?? 1),
    status: r.status === "skipped" ? "skipped" : "taken",
    actionAt: Number(r.action_at ?? 0),
    scheduled: Number(r.scheduled ?? 1) !== 0,
  };
}

export function rowToMedicalRecord(r: Record<string, unknown>): MedicalRecordDto {
  return {
    id: String(r.id),
    date: String(r.date ?? ""),
    illness: String(r.illness ?? ""),
    symptoms: String(r.symptoms ?? ""),
    hospital: String(r.hospital ?? ""),
    department: String(r.department ?? ""),
    doctor: String(r.doctor ?? ""),
    advice: String(r.advice ?? ""),
    followUp: r.follow_up != null && String(r.follow_up).length > 0 ? String(r.follow_up) : null,
    medIds: safeJsonParse<string[]>(r.med_ids_json, []),
    note: String(r.note ?? ""),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

// ---------------- 构造 Upsert / Delete D1 PreparedStatement ----------------

export function stmtUpsertReminder(db: D1Database, item: ReminderDto): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO reminders (id, title, date, time, repeat, advance, note, done_json, interval_unit, interval_n, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.title,
      item.date,
      item.time,
      item.repeat,
      item.advance,
      item.note,
      JSON.stringify(item.done ?? {}),
      item.intervalUnit,
      item.intervalN,
      item.updatedAt,
    );
}

export function stmtUpsertDiary(db: D1Database, item: DiaryDto): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO diary (id, date, text, location_lat, location_lng, location_address, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.date,
      item.text,
      item.locationLat,
      item.locationLng,
      item.locationAddress,
      item.updatedAt,
    );
}

export function stmtUpsertMood(db: D1Database, item: MoodDto): D1PreparedStatement {
  return db
    .prepare(`INSERT OR REPLACE INTO mood_logs (id, date, at, level, note) VALUES (?, ?, ?, ?, ?)`)
    .bind(item.id, item.date, item.at, item.level, item.note);
}

export function stmtUpsertBirthday(db: D1Database, item: BirthdayDto): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO birthdays (id, name, type, year, month, day, leap, advance_json, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.name,
      item.type,
      item.year,
      item.month,
      item.day,
      item.leap ? 1 : 0,
      JSON.stringify(item.advance ?? [0, 1]),
      item.note,
      item.updatedAt,
    );
}

export function stmtUpsertAlarm(db: D1Database, item: AlarmDto): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO alarms (id, time, label, repeat, days_json, snooze, vibrate, enabled, once_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.time,
      item.label,
      item.repeat,
      JSON.stringify(item.days ?? []),
      item.snooze,
      item.vibrate ? 1 : 0,
      item.enabled ? 1 : 0,
      item.onceAt,
      item.updatedAt,
    );
}

export function stmtUpsertMedication(db: D1Database, item: MedicationDto): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO medications (id, name, dosage, note, plan_json, stock, unit, low_stock, expiry, active, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.name,
      item.dosage,
      item.note,
      item.plan,
      item.stock,
      item.unit,
      item.lowStock,
      item.expiry,
      item.active ? 1 : 0,
      item.updatedAt,
    );
}

export function stmtUpsertMedLog(db: D1Database, item: MedLogDto): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO med_logs (id, med_id, med_name, date, time, amount, status, action_at, scheduled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.medId,
      item.medName,
      item.date,
      item.time,
      item.amount,
      item.status,
      item.actionAt,
      item.scheduled ? 1 : 0,
    );
}

export function stmtUpsertMedicalRecord(
  db: D1Database,
  item: MedicalRecordDto,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR REPLACE INTO medical_records (id, date, illness, symptoms, hospital, department, doctor, advice, follow_up, med_ids_json, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.date,
      item.illness,
      item.symptoms,
      item.hospital,
      item.department,
      item.doctor,
      item.advice,
      item.followUp,
      JSON.stringify(item.medIds ?? []),
      item.note,
      item.updatedAt,
    );
}

export function stmtInsertChange(
  db: D1Database,
  entity: EntityName,
  itemId: string,
  op: "upsert" | "delete",
  payload: unknown | null,
  source: "muse" | "phone",
  at: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO changes (entity, item_id, op, payload, source, at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(entity, itemId, op, payload != null ? JSON.stringify(payload) : null, source, at);
}

export async function recordMuseUpsert(
  db: D1Database,
  entity: EntityName,
  itemId: string,
  upsertStmt: D1PreparedStatement,
  payload: unknown,
  at: number = Date.now(),
): Promise<void> {
  await db.batch([upsertStmt, stmtInsertChange(db, entity, itemId, "upsert", payload, "muse", at)]);
}

export async function recordMuseDelete(
  db: D1Database,
  entity: EntityName,
  itemId: string,
  at: number = Date.now(),
): Promise<boolean> {
  const existing = await db
    .prepare(`SELECT id FROM ${entity} WHERE id = ?`)
    .bind(itemId)
    .first();
  if (!existing) return false;
  await db.batch([
    db.prepare(`DELETE FROM ${entity} WHERE id = ?`).bind(itemId),
    stmtInsertChange(db, entity, itemId, "delete", null, "muse", at),
  ]);
  return true;
}

export async function getBridgeSettings(
  db: D1Database,
  defaultTz: string,
): Promise<{ dailyTime: string; timezone: string; lastPhoneSyncAt: number }> {
  const rows = await db.prepare(`SELECT key, val FROM bridge_meta`).all();
  const map = new Map<string, string>();
  for (const r of rows.results ?? []) {
    map.set(String(r.key), String(r.val));
  }
  return {
    dailyTime: map.get("daily_time") || "09:00",
    timezone: map.get("timezone") || defaultTz || "Asia/Shanghai",
    lastPhoneSyncAt: Number(map.get("last_phone_sync_at") || 0),
  };
}

export async function getLatestSeq(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM changes`).first();
  return Number(row?.max_seq ?? 0);
}

export async function getTableCounts(db: D1Database): Promise<Record<EntityName, number>> {
  const entities: EntityName[] = [
    "reminders",
    "diary",
    "mood_logs",
    "birthdays",
    "alarms",
    "medications",
    "med_logs",
    "medical_records",
  ];
  const res = await db.batch(
    entities.map((e) => db.prepare(`SELECT COUNT(*) AS c FROM ${e}`)),
  );
  const out = {} as Record<EntityName, number>;
  entities.forEach((e, idx) => {
    const first = res[idx]?.results?.[0] as Record<string, unknown> | undefined;
    out[e] = Number(first?.c ?? 0);
  });
  return out;
}
