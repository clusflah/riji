/**
 * 手机端日迹 App <-> Cloudflare D1 双向增量/全量同步接口。
 * 单次请求内先拉取 sinceSeq 之后由 Muse 产生的变更（source = 'muse'），
 * 再把手机端本地产生的非私密变更（upserts / deletes 或首次 fullSnapshot）写入 D1。
 */
import {
  type AlarmDto,
  type BirthdayDto,
  type ChangeRecord,
  type DiaryDto,
  type EntityName,
  type MedicalRecordDto,
  type MedicationDto,
  type MedLogDto,
  type MoodDto,
  type ReminderDto,
  getBridgeSettings,
  getLatestSeq,
  getTableCounts,
  stmtInsertChange,
  stmtUpsertAlarm,
  stmtUpsertBirthday,
  stmtUpsertDiary,
  stmtUpsertMedicalRecord,
  stmtUpsertMedication,
  stmtUpsertMedLog,
  stmtUpsertMood,
  stmtUpsertReminder,
} from "./db";

export interface SyncEntityMap {
  reminders?: ReminderDto[];
  diary?: DiaryDto[];
  mood_logs?: MoodDto[];
  birthdays?: BirthdayDto[];
  alarms?: AlarmDto[];
  medications?: MedicationDto[];
  med_logs?: MedLogDto[];
  medical_records?: MedicalRecordDto[];
}

export interface SyncDeleteMap {
  reminders?: string[];
  diary?: string[];
  mood_logs?: string[];
  birthdays?: string[];
  alarms?: string[];
  medications?: string[];
  med_logs?: string[];
  medical_records?: string[];
}

export interface SyncRequestPayload {
  sinceSeq?: number;
  fullReplace?: boolean;
  settings?: {
    dailyTime?: string;
    timezone?: string;
  };
  upserts?: SyncEntityMap;
  deletes?: SyncDeleteMap;
}

const ALL_ENTITIES: readonly EntityName[] = [
  "reminders",
  "diary",
  "mood_logs",
  "birthdays",
  "alarms",
  "medications",
  "med_logs",
  "medical_records",
];

function buildUpsertStmts(
  db: D1Database,
  upserts: SyncEntityMap,
  nowMs: number,
  recordChanges: boolean,
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];

  for (const item of upserts.reminders ?? []) {
    if (!item?.id) continue;
    const normalized: ReminderDto = {
      id: String(item.id),
      title: String(item.title ?? ""),
      date: String(item.date ?? ""),
      time: String(item.time ?? ""),
      repeat: String(item.repeat ?? "none"),
      advance: Number(item.advance ?? 0),
      note: String(item.note ?? ""),
      done: item.done && typeof item.done === "object" ? item.done : {},
      intervalUnit: item.intervalUnit ?? null,
      intervalN: item.intervalN != null ? Number(item.intervalN) : null,
      updatedAt: Number(item.updatedAt || nowMs),
    };
    stmts.push(stmtUpsertReminder(db, normalized));
    if (recordChanges) {
      stmts.push(stmtInsertChange(db, "reminders", normalized.id, "upsert", normalized, "phone", nowMs));
    }
  }

  for (const item of upserts.diary ?? []) {
    if (!item?.id) continue;
    const normalized: DiaryDto = {
      id: String(item.id),
      date: String(item.date ?? ""),
      text: String(item.text ?? ""),
      locationLat: item.locationLat != null ? Number(item.locationLat) : null,
      locationLng: item.locationLng != null ? Number(item.locationLng) : null,
      locationAddress: item.locationAddress ?? null,
      updatedAt: Number(item.updatedAt || nowMs),
    };
    stmts.push(stmtUpsertDiary(db, normalized));
    if (recordChanges) {
      stmts.push(stmtInsertChange(db, "diary", normalized.id, "upsert", normalized, "phone", nowMs));
    }
  }

  for (const item of upserts.mood_logs ?? []) {
    if (!item?.id) continue;
    const normalized: MoodDto = {
      id: String(item.id),
      date: String(item.date ?? ""),
      at: Number(item.at || nowMs),
      level: Math.min(5, Math.max(1, Number(item.level ?? 3))),
      note: String(item.note ?? ""),
    };
    stmts.push(stmtUpsertMood(db, normalized));
    if (recordChanges) {
      stmts.push(stmtInsertChange(db, "mood_logs", normalized.id, "upsert", normalized, "phone", nowMs));
    }
  }

  for (const item of upserts.birthdays ?? []) {
    if (!item?.id) continue;
    const normalized: BirthdayDto = {
      id: String(item.id),
      name: String(item.name ?? ""),
      type: item.type === "lunar" ? "lunar" : "solar",
      year: item.year != null ? Number(item.year) : null,
      month: Number(item.month ?? 1),
      day: Number(item.day ?? 1),
      leap: Boolean(item.leap),
      advance: Array.isArray(item.advance) ? item.advance.map(Number) : [0, 1],
      note: String(item.note ?? ""),
      updatedAt: Number(item.updatedAt || nowMs),
    };
    stmts.push(stmtUpsertBirthday(db, normalized));
    if (recordChanges) {
      stmts.push(stmtInsertChange(db, "birthdays", normalized.id, "upsert", normalized, "phone", nowMs));
    }
  }

  for (const item of upserts.alarms ?? []) {
    if (!item?.id) continue;
    const rep = item.repeat;
    const validRep =
      rep === "once" || rep === "daily" || rep === "workday" || rep === "restday" || rep === "custom"
        ? rep
        : "workday";
    const normalized: AlarmDto = {
      id: String(item.id),
      time: String(item.time ?? "07:00"),
      label: String(item.label ?? ""),
      repeat: validRep,
      days: Array.isArray(item.days) ? item.days.map(Number) : [1, 2, 3, 4, 5],
      snooze: Number(item.snooze ?? 10),
      vibrate: item.vibrate !== false,
      enabled: item.enabled !== false,
      onceAt: item.onceAt != null ? Number(item.onceAt) : null,
      updatedAt: Number(item.updatedAt || nowMs),
    };
    stmts.push(stmtUpsertAlarm(db, normalized));
    if (recordChanges) {
      stmts.push(stmtInsertChange(db, "alarms", normalized.id, "upsert", normalized, "phone", nowMs));
    }
  }

  for (const item of upserts.medications ?? []) {
    if (!item?.id) continue;
    const normalized: MedicationDto = {
      id: String(item.id),
      name: String(item.name ?? ""),
      dosage: String(item.dosage ?? ""),
      note: String(item.note ?? ""),
      plan: String(item.plan ?? ""),
      stock: item.stock != null ? Number(item.stock) : null,
      unit: String(item.unit ?? "片"),
      lowStock: item.lowStock != null ? Number(item.lowStock) : null,
      expiry: item.expiry ?? null,
      active: item.active !== false,
      updatedAt: Number(item.updatedAt || nowMs),
    };
    stmts.push(stmtUpsertMedication(db, normalized));
    if (recordChanges) {
      stmts.push(
        stmtInsertChange(db, "medications", normalized.id, "upsert", normalized, "phone", nowMs),
      );
    }
  }

  for (const item of upserts.med_logs ?? []) {
    if (!item?.id) continue;
    const normalized: MedLogDto = {
      id: String(item.id),
      medId: String(item.medId ?? ""),
      medName: String(item.medName ?? ""),
      date: String(item.date ?? ""),
      time: String(item.time ?? ""),
      amount: Number(item.amount ?? 1),
      status: item.status === "skipped" ? "skipped" : "taken",
      actionAt: Number(item.actionAt || nowMs),
      scheduled: item.scheduled !== false,
    };
    stmts.push(stmtUpsertMedLog(db, normalized));
    if (recordChanges) {
      stmts.push(
        stmtInsertChange(db, "med_logs", normalized.id, "upsert", normalized, "phone", nowMs),
      );
    }
  }

  for (const item of upserts.medical_records ?? []) {
    if (!item?.id) continue;
    const normalized: MedicalRecordDto = {
      id: String(item.id),
      date: String(item.date ?? ""),
      illness: String(item.illness ?? ""),
      symptoms: String(item.symptoms ?? ""),
      hospital: String(item.hospital ?? ""),
      department: String(item.department ?? ""),
      doctor: String(item.doctor ?? ""),
      advice: String(item.advice ?? ""),
      followUp: item.followUp ?? null,
      medIds: Array.isArray(item.medIds) ? item.medIds.map(String) : [],
      note: String(item.note ?? ""),
      updatedAt: Number(item.updatedAt || nowMs),
    };
    stmts.push(stmtUpsertMedicalRecord(db, normalized));
    if (recordChanges) {
      stmts.push(
        stmtInsertChange(
          db,
          "medical_records",
          normalized.id,
          "upsert",
          normalized,
          "phone",
          nowMs,
        ),
      );
    }
  }

  return stmts;
}

/** 分批执行 D1 语句，避免单次 batch 语句过多超出 D1 限制 */
async function executeChunked(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  const CHUNK = 80;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    await db.batch(stmts.slice(i, i + CHUNK));
  }
}

export async function handlePing(db: D1Database, defaultTz: string): Promise<Response> {
  const [counts, latestSeq, settings] = await Promise.all([
    getTableCounts(db),
    getLatestSeq(db),
    getBridgeSettings(db, defaultTz),
  ]);
  return Response.json({
    ok: true,
    service: "riji-muse-bridge",
    latestSeq,
    lastPhoneSyncAt: settings.lastPhoneSyncAt,
    dailyTime: settings.dailyTime,
    timezone: settings.timezone,
    counts,
  });
}

export async function handleSync(
  request: Request,
  db: D1Database,
  defaultTz: string,
): Promise<Response> {
  const body = (await request.json()) as SyncRequestPayload;
  const sinceSeq = Math.max(0, Number(body.sinceSeq ?? 0));
  const nowMs = Date.now();

  // 1. 先取出 sinceSeq 之后由 Muse 发起的所有变更，合并同一条记录的多次操作为最新那条
  const remoteChanges: ChangeRecord[] = [];
  if (!body.fullReplace) {
    const changeRows = await db
      .prepare(
        `SELECT seq, entity, item_id, op, payload, source, at
         FROM changes
         WHERE seq > ? AND source = 'muse'
         ORDER BY seq ASC
         LIMIT 2000`,
      )
      .bind(sinceSeq)
      .all();

    const dedup = new Map<string, ChangeRecord>();
    for (const r of changeRows.results ?? []) {
      const row = r as Record<string, unknown>;
      const entity = String(row.entity) as EntityName;
      if (!ALL_ENTITIES.includes(entity)) continue;
      const itemId = String(row.item_id);
      let parsedPayload: unknown | null = null;
      if (typeof row.payload === "string" && row.payload.length > 0) {
        try {
          parsedPayload = JSON.parse(row.payload);
        } catch {
          parsedPayload = null;
        }
      }
      dedup.set(`${entity}:${itemId}`, {
        seq: Number(row.seq),
        entity,
        itemId,
        op: row.op === "delete" ? "delete" : "upsert",
        payload: parsedPayload,
        source: "muse",
        at: Number(row.at ?? 0),
      });
    }
    remoteChanges.push(...dedup.values());
  }

  // 2. 应用手机端设置、全量替换或增量 upserts / deletes
  const stmts: D1PreparedStatement[] = [];

  if (body.settings?.dailyTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.settings.dailyTime)) {
    stmts.push(
      db
        .prepare(`INSERT OR REPLACE INTO bridge_meta (key, val) VALUES ('daily_time', ?)`)
        .bind(body.settings.dailyTime),
    );
  }
  const tz = body.settings?.timezone || defaultTz || "Asia/Shanghai";
  stmts.push(
    db.prepare(`INSERT OR REPLACE INTO bridge_meta (key, val) VALUES ('timezone', ?)`).bind(tz),
  );
  stmts.push(
    db
      .prepare(`INSERT OR REPLACE INTO bridge_meta (key, val) VALUES ('last_phone_sync_at', ?)`)
      .bind(String(nowMs)),
  );

  if (body.fullReplace) {
    for (const e of ALL_ENTITIES) {
      stmts.push(db.prepare(`DELETE FROM ${e}`));
    }
    // 全量推送以手机当前非私密快照为准，清空旧的未同步变更日志
    stmts.push(db.prepare(`DELETE FROM changes`));
    if (body.upserts) {
      stmts.push(...buildUpsertStmts(db, body.upserts, nowMs, false));
    }
    // 放一条基准水位记录，让 seq 从非零递增
    stmts.push(stmtInsertChange(db, "reminders", "_snapshot_", "delete", null, "phone", nowMs));
  } else {
    // 若同一条记录在 sinceSeq 之后刚被 Muse 修改过且时间戳更新，避免被手机端旧离线修改覆盖
    const newerMuseMap = new Map<string, number>();
    for (const rc of remoteChanges) {
      newerMuseMap.set(`${rc.entity}:${rc.itemId}`, rc.at);
    }
    const shouldKeepMuse = (entity: EntityName, id: string, phoneAt?: number) => {
      const museAt = newerMuseMap.get(`${entity}:${id}`);
      return museAt !== undefined && museAt > (phoneAt ?? 0);
    };

    if (body.deletes) {
      for (const e of ALL_ENTITIES) {
        for (const id of body.deletes[e] ?? []) {
          if (!id || shouldKeepMuse(e, id, nowMs)) continue;
          stmts.push(db.prepare(`DELETE FROM ${e} WHERE id = ?`).bind(id));
          stmts.push(stmtInsertChange(db, e, id, "delete", null, "phone", nowMs));
        }
      }
    }
    if (body.upserts) {
      const filteredUpserts: SyncEntityMap = {
        reminders: body.upserts.reminders?.filter((x) => !shouldKeepMuse("reminders", x.id, x.updatedAt)),
        diary: body.upserts.diary?.filter((x) => !shouldKeepMuse("diary", x.id, x.updatedAt)),
        mood_logs: body.upserts.mood_logs?.filter((x) => !shouldKeepMuse("mood_logs", x.id, x.at)),
        birthdays: body.upserts.birthdays?.filter((x) => !shouldKeepMuse("birthdays", x.id, x.updatedAt)),
        alarms: body.upserts.alarms?.filter((x) => !shouldKeepMuse("alarms", x.id, x.updatedAt)),
        medications: body.upserts.medications?.filter((x) => !shouldKeepMuse("medications", x.id, x.updatedAt)),
        med_logs: body.upserts.med_logs?.filter((x) => !shouldKeepMuse("med_logs", x.id, x.actionAt)),
        medical_records: body.upserts.medical_records?.filter((x) => !shouldKeepMuse("medical_records", x.id, x.updatedAt)),
      };
      stmts.push(...buildUpsertStmts(db, filteredUpserts, nowMs, true));
    }
    // 定期清理 30 天以前的旧变更日志，避免 D1 无限膨胀
    stmts.push(db.prepare(`DELETE FROM changes WHERE at < ?`).bind(nowMs - 30 * 86_400_000));
  }

  if (stmts.length > 0) {
    await executeChunked(db, stmts);
  }

  const [newSeq, counts] = await Promise.all([getLatestSeq(db), getTableCounts(db)]);
  return Response.json({
    ok: true,
    remoteChanges,
    newSeq,
    serverTime: nowMs,
    counts,
  });
}
