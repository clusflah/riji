/**
 * Meta Muse 远程 Streamable HTTP MCP 工具集。
 * 涵盖日迹的四大模块（提醒与待办、日记与快捷心情、生日与闹钟、用药就医）的完整增删改查，
 * 以及日程总览与到期提醒巡检（供 Meta Muse Scheduled Tasks 主动发送提醒）。
 */
import {
  type AlarmDto,
  type BirthdayDto,
  type DiaryDto,
  type MedicalRecordDto,
  type MedicationDto,
  type MedLogDto,
  type MoodDto,
  type ReminderDto,
  getBridgeSettings,
  recordMuseDelete,
  recordMuseUpsert,
  rowToAlarm,
  rowToBirthday,
  rowToDiary,
  rowToMedicalRecord,
  rowToMedication,
  rowToMedLog,
  rowToMood,
  rowToReminder,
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
import {
  addDaysStr,
  formatLunarDate,
  nowInTimezone,
  parseHmMinutes,
  parseYmd,
  solarToLunar,
  sun0DayOfWeek,
} from "./lunar";
import type { McpToolDef, StatelessMcpServerConfig, ToolResult } from "./mcp_protocol";
import {
  TODO_DONE_KEY,
  birthdayAgeAt,
  birthdayDesc,
  birthdayOn,
  checkDueReminders,
  describeMedPlan,
  isTodo,
  isTodoDone,
  medScheduledOn,
  nextBirthdayFrom,
  nextReminderDate,
  planFromJson,
  planToJson,
  reminderOn,
} from "./schedule";

const MOOD_LABELS: Record<number, string> = {
  1: "1/5 很差",
  2: "2/5 不太好",
  3: "3/5 一般",
  4: "4/5 不错",
  5: "5/5 很好",
};

function okJson(data: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errJson(message: string): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: message }) }],
  };
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === "string" ? (args[key] as string) : undefined;
}

function optNum(args: Record<string, unknown>, key: string): number | undefined {
  return typeof args[key] === "number" ? (args[key] as number) : undefined;
}

function optBool(args: Record<string, unknown>, key: string): boolean | undefined {
  return typeof args[key] === "boolean" ? (args[key] as boolean) : undefined;
}

export function buildRijiMcpConfig(env: Env): StatelessMcpServerConfig {
  const db = env.DB;
  const defaultTz = env.DEFAULT_TIMEZONE || "Asia/Shanghai";

  const tools: McpToolDef[] = [
    // =========================================================================
    // 0. 日程总览 & Muse 到期提醒巡检
    // =========================================================================
    {
      name: "get_day_overview",
      description:
        "获取指定日期（默认今天）在日迹里的完整日程总览：公历/农历日期、当天生日、待办提醒、启用的闹钟、今日服药计划与打卡进度、复诊安排、当天日记与心情记录。",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "要查看的日期 YYYY-MM-DD，不填默认为今天" },
        },
      },
      handler: async (args) => {
        const settings = await getBridgeSettings(db, defaultTz);
        const now = nowInTimezone(settings.timezone);
        const targetDate = optStr(args, "date")?.trim() || now.date;
        const ymd = parseYmd(targetDate);
        if (!ymd) return errJson("日期格式应为 YYYY-MM-DD");

        const lunar = solarToLunar(ymd.y, ymd.m, ymd.d);
        const [remRows, bdayRows, alarmRows, medRows, logRows, recRows, diaryRows, moodRows] =
          await db.batch([
            db.prepare(`SELECT * FROM reminders`),
            db.prepare(`SELECT * FROM birthdays`),
            db.prepare(`SELECT * FROM alarms WHERE enabled = 1 ORDER BY time ASC`),
            db.prepare(`SELECT * FROM medications WHERE active = 1 ORDER BY name ASC`),
            db.prepare(`SELECT * FROM med_logs WHERE date = ? ORDER BY time ASC`).bind(targetDate),
            db
              .prepare(`SELECT * FROM medical_records WHERE date = ? OR follow_up = ?`)
              .bind(targetDate, targetDate),
            db
              .prepare(`SELECT * FROM diary WHERE date = ? ORDER BY updated_at DESC`)
              .bind(targetDate),
            db
              .prepare(`SELECT * FROM mood_logs WHERE date = ? ORDER BY at DESC`)
              .bind(targetDate),
          ]);

        const allReminders = (remRows.results ?? []).map((r) =>
          rowToReminder(r as Record<string, unknown>),
        );
        const dayReminders = allReminders
          .filter((r) => reminderOn(r, targetDate))
          .sort((a, b) => a.time.localeCompare(b.time))
          .map((r) => ({
            id: r.id,
            title: r.title,
            time: r.time || "全天",
            done: r.done[targetDate] === true,
            repeat: r.repeat,
            note: r.note,
          }));
        const pendingTodos = allReminders
          .filter((r) => isTodo(r) && !isTodoDone(r))
          .map((r) => ({ id: r.id, title: r.title, note: r.note }));

        const dayBirthdays = (bdayRows.results ?? [])
          .map((r) => rowToBirthday(r as Record<string, unknown>))
          .filter((b) => birthdayOn(b, ymd))
          .map((b) => ({
            id: b.id,
            name: b.name,
            desc: birthdayDesc(b),
            turningAge: birthdayAgeAt(b, ymd),
            note: b.note,
          }));

        const dow = sun0DayOfWeek(ymd);
        const alarms = (alarmRows.results ?? [])
          .map((r) => rowToAlarm(r as Record<string, unknown>))
          .filter((a) => (a.repeat === "custom" ? a.days.includes(dow) : true))
          .map((a) => ({ id: a.id, time: a.time, label: a.label, repeat: a.repeat }));

        const logs = (logRows.results ?? []).map((r) => rowToMedLog(r as Record<string, unknown>));
        const logMap = new Map(logs.map((l) => [`${l.medId}|${l.time}`, l]));
        const medDoses: Array<Record<string, unknown>> = [];
        for (const row of medRows.results ?? []) {
          const med = rowToMedication(row as Record<string, unknown>);
          const plan = planFromJson(med.plan);
          if (!medScheduledOn(plan, targetDate)) continue;
          for (const dose of plan.times) {
            const log = logMap.get(`${med.id}|${dose.time}`);
            medDoses.push({
              medId: med.id,
              medName: med.name,
              time: dose.time,
              amount: dose.amount,
              unit: med.unit,
              status: log ? log.status : "pending",
            });
          }
        }
        medDoses.sort((a, b) => String(a.time).localeCompare(String(b.time)));

        const medical = (recRows.results ?? []).map((r) => {
          const rec = rowToMedicalRecord(r as Record<string, unknown>);
          return {
            id: rec.id,
            type: rec.followUp === targetDate ? "复诊" : "就诊",
            illness: rec.illness,
            hospital: rec.hospital,
            department: rec.department,
            advice: rec.advice,
          };
        });

        const diaries = (diaryRows.results ?? []).map((r) => {
          const d = rowToDiary(r as Record<string, unknown>);
          return { id: d.id, date: d.date, text: d.text, location: d.locationAddress };
        });

        const moods = (moodRows.results ?? []).map((r) => {
          const m = rowToMood(r as Record<string, unknown>);
          return { id: m.id, level: m.level, label: MOOD_LABELS[m.level], note: m.note };
        });

        return okJson({
          date: targetDate,
          lunar: formatLunarDate(lunar),
          nowLocal: `${now.date} ${now.time}`,
          birthdays: dayBirthdays,
          reminders: dayReminders,
          pendingTodos,
          medicationDoses: medDoses,
          medicalVisitsAndFollowUps: medical,
          alarms,
          diaries,
          moods,
        });
      },
    },
    {
      name: "check_due_reminders",
      description:
        "检查当前到期或即将到期、且尚未在 Muse 提醒过的日迹事项（包含日程提醒、生日提醒、服药打卡提醒、药品库存不足/快过期提醒、就医复诊提醒）。非常适合在 Muse 的定时任务（Scheduled Tasks）中调用以向用户发送提醒通知。",
      inputSchema: {
        type: "object",
        properties: {
          lookahead_minutes: {
            type: "integer",
            minimum: 0,
            maximum: 1440,
            description: "向前预看多少分钟内即将到期的提醒，默认 30 分钟",
          },
          lookback_minutes: {
            type: "integer",
            minimum: 0,
            maximum: 1440,
            description: "向后回看多少分钟内刚过点但未完成/未通知的提醒，默认 180 分钟",
          },
          mark_notified: {
            type: "boolean",
            description: "是否把本次返回的提醒记为已通知（避免下次定时检查重复推送），默认 true",
          },
          include_already_notified: {
            type: "boolean",
            description: "是否连同之前已推送过的提醒一并返回（手动查看时可设 true），默认 false",
          },
        },
      },
      handler: async (args) => {
        const res = await checkDueReminders(db, defaultTz, {
          lookaheadMinutes: optNum(args, "lookahead_minutes"),
          lookbackMinutes: optNum(args, "lookback_minutes"),
          markNotified: optBool(args, "mark_notified") ?? true,
          includeAlreadyNotified: optBool(args, "include_already_notified") ?? false,
        });
        return okJson(res);
      },
    },

    // =========================================================================
    // 1. 提醒与待办
    // =========================================================================
    {
      name: "list_reminders",
      description: "查询日迹中的日程提醒与无时间待办事项。",
      inputSchema: {
        type: "object",
        properties: {
          days: {
            type: "integer",
            minimum: 1,
            maximum: 365,
            description: "查询从 start_date 起多少天内的提醒，默认 30 天",
          },
          start_date: { type: "string", description: "起始日期 YYYY-MM-DD，默认今天" },
          include_completed: { type: "boolean", description: "是否包含已打勾完成的事项，默认 false" },
        },
      },
      handler: async (args) => {
        const settings = await getBridgeSettings(db, defaultTz);
        const now = nowInTimezone(settings.timezone);
        const from = optStr(args, "start_date")?.trim() || now.date;
        if (!parseYmd(from)) return errJson("start_date 格式应为 YYYY-MM-DD");
        const span = optNum(args, "days") ?? 30;
        const showDone = optBool(args, "include_completed") ?? false;

        const rows = await db.prepare(`SELECT * FROM reminders`).all();
        const all = (rows.results ?? []).map((r) => rowToReminder(r as Record<string, unknown>));

        const todos = all
          .filter((r) => isTodo(r) && (showDone || !isTodoDone(r)))
          .map((r) => ({
            id: r.id,
            title: r.title,
            isTodo: true,
            done: isTodoDone(r),
            note: r.note,
          }));

        const scheduled: Array<Record<string, unknown>> = [];
        for (let i = 0; i < span; i++) {
          const d = addDaysStr(from, i);
          for (const r of all) {
            if (isTodo(r) || !reminderOn(r, d)) continue;
            const done = r.done[d] === true;
            if (!showDone && done) continue;
            scheduled.push({
              id: r.id,
              title: r.title,
              occurrenceDate: d,
              baseDate: r.date,
              time: r.time || "全天",
              repeat: r.repeat,
              intervalUnit: r.intervalUnit,
              intervalN: r.intervalN,
              advanceMinutes: r.advance,
              done,
              note: r.note,
            });
          }
        }
        scheduled.sort((a, b) =>
          `${a.occurrenceDate} ${a.time}`.localeCompare(`${b.occurrenceDate} ${b.time}`),
        );

        return okJson({ from, days: span, scheduled, todos });
      },
    },
    {
      name: "save_reminder",
      description:
        "新增或修改一条日迹提醒事项（或无时间待办）。传 id 为修改已有事项，不传 id 为新建。",
      inputSchema: {
        type: "object",
        required: ["title"],
        properties: {
          id: { type: "string", description: "要修改的提醒 ID；新建时不传" },
          title: { type: "string", description: "提醒标题/内容" },
          date: {
            type: "string",
            description: "日期 YYYY-MM-DD；传空字符串或不传（新建时）表示无时间待办事项",
          },
          time: {
            type: "string",
            description: "时间 HH:mm（24小时制），传空字符串表示全天提醒",
          },
          repeat: {
            type: "string",
            enum: ["none", "daily", "weekly", "monthly", "yearly", "interval"],
            description: "重复方式，默认 none",
          },
          interval_unit: {
            type: "string",
            enum: ["day", "month", "year"],
            description: "当 repeat=interval 时的周期单位",
          },
          interval_n: {
            type: "integer",
            minimum: 1,
            maximum: 365,
            description: "当 repeat=interval 时的间隔数",
          },
          advance_minutes: {
            type: "integer",
            minimum: 0,
            maximum: 10080,
            description: "提前提醒分钟数（常用：0 准时、10 提前10分钟、60 提前1小时、1440 提前1天）",
          },
          note: { type: "string", description: "备注" },
        },
      },
      handler: async (args) => {
        const nowMs = Date.now();
        const argId = optStr(args, "id");
        let existing: ReminderDto | null = null;
        if (argId) {
          const row = await db.prepare(`SELECT * FROM reminders WHERE id = ?`).bind(argId).first();
          if (row) existing = rowToReminder(row as Record<string, unknown>);
        }

        const rawDate = optStr(args, "date");
        const dateVal = rawDate !== undefined ? rawDate.trim() : (existing?.date ?? "");
        if (dateVal !== "" && !parseYmd(dateVal)) {
          return errJson("date 格式应为 YYYY-MM-DD，或传空字符串表示无时间待办");
        }
        const rawTime = optStr(args, "time");
        const timeVal = rawTime !== undefined ? rawTime.trim() : (existing?.time ?? "");
        if (timeVal !== "" && parseHmMinutes(timeVal) == null) {
          return errJson("time 格式应为 HH:mm（如 09:30），或传空字符串表示全天");
        }
        const repeatVal =
          dateVal === "" ? "none" : (optStr(args, "repeat") ?? existing?.repeat ?? "none");
        const rawNote = optStr(args, "note");

        const item: ReminderDto = {
          id: existing?.id ?? argId ?? crypto.randomUUID(),
          title: String(args.title).trim(),
          date: dateVal,
          time: dateVal === "" ? "" : timeVal,
          repeat: repeatVal,
          advance: optNum(args, "advance_minutes") ?? existing?.advance ?? 0,
          note: rawNote !== undefined ? rawNote.trim() : (existing?.note ?? ""),
          done: existing?.done ?? {},
          intervalUnit:
            repeatVal === "interval"
              ? (optStr(args, "interval_unit") ?? existing?.intervalUnit ?? "day")
              : null,
          intervalN:
            repeatVal === "interval"
              ? (optNum(args, "interval_n") ?? existing?.intervalN ?? 2)
              : null,
          updatedAt: nowMs,
        };

        await recordMuseUpsert(db, "reminders", item.id, stmtUpsertReminder(db, item), item, nowMs);
        return okJson({
          saved: true,
          action: existing ? "updated" : "created",
          reminder: item,
          nextDate: nextReminderDate(item, dateVal || "2000-01-01"),
        });
      },
    },
    {
      name: "complete_reminder",
      description: "将一条提醒事项（在某一天）或无时间待办标记为已完成/未完成。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", description: "提醒或待办的 ID" },
          occurrence_date: {
            type: "string",
            description:
              "重复提醒/日程提醒对应的那一天 YYYY-MM-DD；无时间待办可不填，有日期提醒不填默认用今天或基准日",
          },
          done: { type: "boolean", description: "true 为打勾完成（默认），false 为取消完成" },
        },
      },
      handler: async (args) => {
        const id = String(args.id);
        const row = await db.prepare(`SELECT * FROM reminders WHERE id = ?`).bind(id).first();
        if (!row) return errJson(`找不到 ID 为 ${id} 的提醒`);
        const item = rowToReminder(row as Record<string, unknown>);
        const settings = await getBridgeSettings(db, defaultTz);
        const today = nowInTimezone(settings.timezone).date;

        const occDate = optStr(args, "occurrence_date")?.trim();
        const key = isTodo(item)
          ? TODO_DONE_KEY
          : occDate || (reminderOn(item, today) ? today : item.date);
        if (!isTodo(item) && !parseYmd(key)) {
          return errJson("occurrence_date 格式应为 YYYY-MM-DD");
        }

        const markDone = optBool(args, "done") ?? true;
        const nextDone = { ...item.done };
        if (markDone) nextDone[key] = true;
        else delete nextDone[key];

        const nowMs = Date.now();
        const updated: ReminderDto = { ...item, done: nextDone, updatedAt: nowMs };
        await recordMuseUpsert(
          db,
          "reminders",
          updated.id,
          stmtUpsertReminder(db, updated),
          updated,
          nowMs,
        );
        return okJson({ ok: true, id: updated.id, title: updated.title, key, done: markDone });
      },
    },
    {
      name: "delete_reminder",
      description: "删除一条提醒事项或无时间待办。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", description: "要删除的提醒 ID" } },
      },
      handler: async (args) => {
        const id = String(args.id);
        const deleted = await recordMuseDelete(db, "reminders", id);
        if (!deleted) return errJson(`找不到 ID 为 ${id} 的提醒`);
        return okJson({ deleted: true, id });
      },
    },

    // =========================================================================
    // 2. 日记与快捷心情
    // =========================================================================
    {
      name: "list_diary",
      description: "查询或搜索日迹中的日记（Markdown 格式正文与地点）。",
      inputSchema: {
        type: "object",
        properties: {
          start_date: { type: "string", description: "开始日期 YYYY-MM-DD，可选" },
          end_date: { type: "string", description: "结束日期 YYYY-MM-DD，可选" },
          keyword: {
            type: "string",
            description: "搜索关键词（多个词用空格隔开，需同时包含），可选",
          },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "返回条数上限，默认 10" },
        },
      },
      handler: async (args) => {
        const lim = optNum(args, "limit") ?? 10;
        const startDate = optStr(args, "start_date")?.trim();
        const endDate = optStr(args, "end_date")?.trim();
        const keyword = optStr(args, "keyword")?.trim();

        const clauses: string[] = [];
        const binds: unknown[] = [];
        if (startDate) {
          clauses.push(`date >= ?`);
          binds.push(startDate);
        }
        if (endDate) {
          clauses.push(`date <= ?`);
          binds.push(endDate);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = await db
          .prepare(`SELECT * FROM diary ${where} ORDER BY date DESC, updated_at DESC LIMIT 200`)
          .bind(...binds)
          .all();

        let items = (rows.results ?? []).map((r) => rowToDiary(r as Record<string, unknown>));
        if (keyword) {
          const terms = keyword.toLowerCase().split(/\s+/).filter(Boolean);
          items = items.filter((d) => {
            const hay = `${d.date} ${d.text} ${d.locationAddress ?? ""}`.toLowerCase();
            return terms.every((t) => hay.includes(t));
          });
        }
        return okJson({ count: Math.min(items.length, lim), diaries: items.slice(0, lim) });
      },
    },
    {
      name: "save_diary",
      description:
        "写新日记或编辑已有日记（支持标题、列表、待办、加粗、表格等 Markdown 格式）。传 id 时修改该篇日记；mode='append' 可在原有日记末尾追加段落而不覆盖原文（也会保留日记里原有的本地图片标记）。",
      inputSchema: {
        type: "object",
        required: ["text"],
        properties: {
          id: { type: "string", description: "要修改的日记 ID；写新日记时不传" },
          date: { type: "string", description: "日记日期 YYYY-MM-DD，新建时不填默认为今天" },
          text: { type: "string", description: "日记正文（支持 Markdown）" },
          mode: {
            type: "string",
            enum: ["replace", "append"],
            description: "编辑已有日记时：replace 替换全文（默认），append 在末尾追加",
          },
          location_address: { type: "string", description: "地点名称/地址，选填" },
        },
      },
      handler: async (args) => {
        const settings = await getBridgeSettings(db, defaultTz);
        const today = nowInTimezone(settings.timezone).date;
        const id = optStr(args, "id");
        let existing: DiaryDto | null = null;
        if (id) {
          const row = await db.prepare(`SELECT * FROM diary WHERE id = ?`).bind(id).first();
          if (!row) return errJson(`找不到 ID 为 ${id} 的日记`);
          existing = rowToDiary(row as Record<string, unknown>);
        }

        const dateVal = optStr(args, "date")?.trim() || existing?.date || today;
        if (!parseYmd(dateVal)) return errJson("date 格式应为 YYYY-MM-DD");

        const mode = optStr(args, "mode");
        const text = String(args.text);
        const finalText =
          existing && mode === "append"
            ? [existing.text.trim(), text.trim()].filter(Boolean).join("\n\n")
            : text.trim();

        const locAddr = optStr(args, "location_address");
        const nowMs = Date.now();
        const item: DiaryDto = {
          id: existing?.id ?? crypto.randomUUID(),
          date: dateVal,
          text: finalText,
          locationLat: existing?.locationLat ?? null,
          locationLng: existing?.locationLng ?? null,
          locationAddress:
            locAddr !== undefined ? locAddr.trim() || null : (existing?.locationAddress ?? null),
          updatedAt: nowMs,
        };

        await recordMuseUpsert(db, "diary", item.id, stmtUpsertDiary(db, item), item, nowMs);
        return okJson({
          saved: true,
          action: existing ? (mode === "append" ? "appended" : "updated") : "created",
          diary: item,
        });
      },
    },
    {
      name: "delete_diary",
      description: "删除一篇日记。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", description: "要删除的日记 ID" } },
      },
      handler: async (args) => {
        const id = String(args.id);
        const deleted = await recordMuseDelete(db, "diary", id);
        if (!deleted) return errJson(`找不到 ID 为 ${id} 的日记`);
        return okJson({ deleted: true, id });
      },
    },
    {
      name: "list_moods",
      description: "查询快捷心情记录（1=很差, 2=不太好, 3=一般, 4=不错, 5=很好）及平均心情分。",
      inputSchema: {
        type: "object",
        properties: {
          start_date: { type: "string", description: "开始日期 YYYY-MM-DD，可选" },
          end_date: { type: "string", description: "结束日期 YYYY-MM-DD，可选" },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "返回条数上限，默认 30" },
        },
      },
      handler: async (args) => {
        const lim = optNum(args, "limit") ?? 30;
        const startDate = optStr(args, "start_date")?.trim();
        const endDate = optStr(args, "end_date")?.trim();
        const clauses: string[] = [];
        const binds: unknown[] = [];
        if (startDate) {
          clauses.push(`date >= ?`);
          binds.push(startDate);
        }
        if (endDate) {
          clauses.push(`date <= ?`);
          binds.push(endDate);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = await db
          .prepare(`SELECT * FROM mood_logs ${where} ORDER BY at DESC LIMIT ?`)
          .bind(...binds, lim)
          .all();

        const items = (rows.results ?? []).map((r) => {
          const m = rowToMood(r as Record<string, unknown>);
          return { ...m, label: MOOD_LABELS[m.level] ?? String(m.level) };
        });
        const avg =
          items.length > 0
            ? Number((items.reduce((s, x) => s + x.level, 0) / items.length).toFixed(2))
            : null;
        return okJson({ count: items.length, averageLevel: avg, moods: items });
      },
    },
    {
      name: "log_mood",
      description: "记录或修改一次快捷心情（1=很差，2=不太好，3=一般，4=不错，5=很好）。",
      inputSchema: {
        type: "object",
        required: ["level"],
        properties: {
          id: { type: "string", description: "修改已有心情时传 ID；新增时不传" },
          level: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description: "心情等级 1~5（1=很差 … 5=很好）",
          },
          note: { type: "string", description: "心情备注，选填" },
          date: { type: "string", description: "日期 YYYY-MM-DD，默认今天" },
        },
      },
      handler: async (args) => {
        const settings = await getBridgeSettings(db, defaultTz);
        const today = nowInTimezone(settings.timezone).date;
        const dateVal = optStr(args, "date")?.trim() || today;
        if (!parseYmd(dateVal)) return errJson("date 格式应为 YYYY-MM-DD");

        const nowMs = Date.now();
        const item: MoodDto = {
          id: optStr(args, "id")?.trim() || crypto.randomUUID(),
          date: dateVal,
          at: nowMs,
          level: Number(args.level),
          note: optStr(args, "note")?.trim() ?? "",
        };
        await recordMuseUpsert(db, "mood_logs", item.id, stmtUpsertMood(db, item), item, nowMs);
        return okJson({ saved: true, mood: { ...item, label: MOOD_LABELS[item.level] } });
      },
    },
    {
      name: "delete_mood",
      description: "删除一条快捷心情记录。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", description: "心情记录 ID" } },
      },
      handler: async (args) => {
        const id = String(args.id);
        const deleted = await recordMuseDelete(db, "mood_logs", id);
        if (!deleted) return errJson(`找不到 ID 为 ${id} 的心情记录`);
        return okJson({ deleted: true, id });
      },
    },

    // =========================================================================
    // 3. 生日与闹钟
    // =========================================================================
    {
      name: "list_birthdays",
      description:
        "查询所有已保存的生日（支持公历与农历、闰月），按距离下次生日的天数从近到远排序，并计算将满周岁。",
      inputSchema: { type: "object", properties: {} },
      handler: async () => {
        const settings = await getBridgeSettings(db, defaultTz);
        const today = nowInTimezone(settings.timezone).date;
        const rows = await db.prepare(`SELECT * FROM birthdays`).all();
        const list = (rows.results ?? [])
          .map((r) => {
            const b = rowToBirthday(r as Record<string, unknown>);
            const next = nextBirthdayFrom(b, today);
            return {
              ...b,
              desc: birthdayDesc(b),
              nextSolarDate: next?.date ?? null,
              daysUntil: next?.daysUntil ?? null,
              turningAge: next?.turningAge ?? null,
            };
          })
          .sort((a, b) => (a.daysUntil ?? 99999) - (b.daysUntil ?? 99999));
        return okJson({ today, count: list.length, birthdays: list });
      },
    },
    {
      name: "save_birthday",
      description: "新增或修改一条公历或农历生日。传 id 为修改，不传为新建。",
      inputSchema: {
        type: "object",
        required: ["name", "type", "month", "day"],
        properties: {
          id: { type: "string", description: "修改已有生日时传 ID；新建时不传" },
          name: { type: "string", description: "寿星姓名" },
          type: { type: "string", enum: ["solar", "lunar"], description: "solar=公历，lunar=农历" },
          month: { type: "integer", minimum: 1, maximum: 12, description: "月份 1~12" },
          day: {
            type: "integer",
            minimum: 1,
            maximum: 31,
            description: "日期（公历 1~31，农历 1~30）",
          },
          year: {
            type: "integer",
            minimum: 1900,
            maximum: 2100,
            nullable: true,
            description: "出生年份，选填",
          },
          leap: { type: "boolean", description: "是否闰月（仅农历有效），默认 false" },
          advance_days: {
            type: "array",
            items: { type: "integer", minimum: 0, maximum: 30 },
            description: "提前几天提醒，如 [0, 1, 3, 7]；默认 [0, 1]",
          },
          note: { type: "string", description: "备注，选填" },
        },
      },
      handler: async (args) => {
        const bType = args.type === "lunar" ? "lunar" : "solar";
        const day = Number(args.day);
        if (bType === "lunar" && day > 30) {
          return errJson("农历日期最大为 30（三十）");
        }
        const argId = optStr(args, "id");
        let existing: BirthdayDto | null = null;
        if (argId) {
          const row = await db.prepare(`SELECT * FROM birthdays WHERE id = ?`).bind(argId).first();
          if (row) existing = rowToBirthday(row as Record<string, unknown>);
        }
        const nowMs = Date.now();
        const advRaw = Array.isArray(args.advance_days)
          ? (args.advance_days as unknown[]).map(Number).filter((n) => !Number.isNaN(n))
          : undefined;
        const rawNote = optStr(args, "note");
        const item: BirthdayDto = {
          id: existing?.id ?? argId ?? crypto.randomUUID(),
          name: String(args.name).trim(),
          type: bType,
          year:
            args.year !== undefined
              ? args.year === null
                ? null
                : Number(args.year)
              : (existing?.year ?? null),
          month: Number(args.month),
          day,
          leap: bType === "lunar" ? (optBool(args, "leap") ?? existing?.leap ?? false) : false,
          advance: advRaw ?? existing?.advance ?? [0, 1],
          note: rawNote !== undefined ? rawNote.trim() : (existing?.note ?? ""),
          updatedAt: nowMs,
        };
        await recordMuseUpsert(
          db,
          "birthdays",
          item.id,
          stmtUpsertBirthday(db, item),
          item,
          nowMs,
        );
        const settings = await getBridgeSettings(db, defaultTz);
        const today = nowInTimezone(settings.timezone).date;
        return okJson({
          saved: true,
          action: existing ? "updated" : "created",
          birthday: item,
          desc: birthdayDesc(item),
          next: nextBirthdayFrom(item, today),
        });
      },
    },
    {
      name: "delete_birthday",
      description: "删除一条生日记录。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", description: "要删除的生日 ID" } },
      },
      handler: async (args) => {
        const id = String(args.id);
        const deleted = await recordMuseDelete(db, "birthdays", id);
        if (!deleted) return errJson(`找不到 ID 为 ${id} 的生日记录`);
        return okJson({ deleted: true, id });
      },
    },
    {
      name: "list_alarms",
      description: "查看日迹中设置的所有闹钟（含开启和关闭状态）。",
      inputSchema: { type: "object", properties: {} },
      handler: async () => {
        const rows = await db.prepare(`SELECT * FROM alarms ORDER BY time ASC`).all();
        const alarms = (rows.results ?? []).map((r) => rowToAlarm(r as Record<string, unknown>));
        return okJson({ count: alarms.length, alarms });
      },
    },
    {
      name: "save_alarm",
      description:
        "新增、修改或开关一个闹钟（同步到手机后会自动在 Android 系统中排好精确响铃闹钟，workday/restday 自动识别中国法定节假日与调休补班）。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "修改/开关已有闹钟时传 ID；新建时不传" },
          time: { type: "string", description: "响铃时间 HH:mm（新建必填，修改选填）" },
          label: { type: "string", description: "闹钟标签/名称" },
          repeat: {
            type: "string",
            enum: ["once", "daily", "workday", "restday", "custom"],
            description:
              "重复方式：once 仅一次 / daily 每天 / workday 法定工作日 / restday 休息日 / custom 自定义星期",
          },
          days: {
            type: "array",
            items: { type: "integer", minimum: 0, maximum: 6 },
            description: "repeat=custom 时的星期列表：0=周日, 1=周一 … 6=周六",
          },
          snooze: {
            type: "integer",
            description: "稍后提醒分钟数（0 / 5 / 10 / 15 / 30），默认 10",
          },
          vibrate: { type: "boolean", description: "是否振动，默认 true" },
          enabled: { type: "boolean", description: "是否启用，默认 true" },
        },
      },
      handler: async (args) => {
        const argId = optStr(args, "id");
        let existing: AlarmDto | null = null;
        if (argId) {
          const row = await db.prepare(`SELECT * FROM alarms WHERE id = ?`).bind(argId).first();
          if (!row) return errJson(`找不到 ID 为 ${argId} 的闹钟`);
          existing = rowToAlarm(row as Record<string, unknown>);
        }
        const timeVal = optStr(args, "time")?.trim() || existing?.time || "";
        if (!timeVal || parseHmMinutes(timeVal) == null) {
          return errJson("请提供格式为 HH:mm 的闹钟时间（例如 07:30）");
        }
        const nowMs = Date.now();
        const repArg = optStr(args, "repeat");
        const repeatVal =
          repArg === "once" ||
          repArg === "daily" ||
          repArg === "workday" ||
          repArg === "restday" ||
          repArg === "custom"
            ? repArg
            : (existing?.repeat ?? "once");
        const enabledVal = optBool(args, "enabled") ?? existing?.enabled ?? true;
        const rawLabel = optStr(args, "label");
        const daysArg = Array.isArray(args.days)
          ? (args.days as unknown[]).map(Number).filter((d) => d >= 0 && d <= 6)
          : undefined;
        const snoozeArg = optNum(args, "snooze");
        const validSnooze =
          snoozeArg !== undefined && [0, 5, 10, 15, 30].includes(snoozeArg)
            ? snoozeArg
            : (existing?.snooze ?? 10);

        const item: AlarmDto = {
          id: existing?.id ?? crypto.randomUUID(),
          time: timeVal,
          label: rawLabel !== undefined ? rawLabel.trim() : (existing?.label ?? ""),
          repeat: repeatVal,
          days: daysArg ?? existing?.days ?? [1, 2, 3, 4, 5],
          snooze: validSnooze,
          vibrate: optBool(args, "vibrate") ?? existing?.vibrate ?? true,
          enabled: enabledVal,
          onceAt: repeatVal === "once" && enabledVal ? null : (existing?.onceAt ?? null),
          updatedAt: nowMs,
        };
        await recordMuseUpsert(db, "alarms", item.id, stmtUpsertAlarm(db, item), item, nowMs);
        return okJson({ saved: true, action: existing ? "updated" : "created", alarm: item });
      },
    },
    {
      name: "delete_alarm",
      description: "删除一个闹钟。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", description: "要删除的闹钟 ID" } },
      },
      handler: async (args) => {
        const id = String(args.id);
        const deleted = await recordMuseDelete(db, "alarms", id);
        if (!deleted) return errJson(`找不到 ID 为 ${id} 的闹钟`);
        return okJson({ deleted: true, id });
      },
    },

    // =========================================================================
    // 4. 用药就医
    // =========================================================================
    {
      name: "list_medications",
      description:
        "查看药品列表、服药计划、剩余库存、有效期，以及指定日期（默认今天）每次药的打卡情况。",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "要查看服药打卡进度的日期 YYYY-MM-DD，默认今天" },
          include_inactive: { type: "boolean", description: "是否包含已停用的药品，默认 false" },
        },
      },
      handler: async (args) => {
        const settings = await getBridgeSettings(db, defaultTz);
        const targetDate = optStr(args, "date")?.trim() || nowInTimezone(settings.timezone).date;
        if (!parseYmd(targetDate)) return errJson("date 格式应为 YYYY-MM-DD");

        const [medRows, logRows] = await db.batch([
          db.prepare(`SELECT * FROM medications ORDER BY active DESC, name ASC`),
          db.prepare(`SELECT * FROM med_logs WHERE date = ? ORDER BY time ASC`).bind(targetDate),
        ]);

        const showInactive = optBool(args, "include_inactive") ?? false;
        const meds = (medRows.results ?? [])
          .map((r) => rowToMedication(r as Record<string, unknown>))
          .filter((m) => (showInactive ? true : m.active));
        const logs = (logRows.results ?? []).map((r) => rowToMedLog(r as Record<string, unknown>));
        const logMap = new Map(logs.map((l) => [`${l.medId}|${l.time}`, l]));

        const enriched = meds.map((m) => {
          const plan = planFromJson(m.plan);
          const scheduledToday = m.active && medScheduledOn(plan, targetDate);
          const dosesOnDate = scheduledToday
            ? plan.times.map((d) => ({
                time: d.time,
                amount: d.amount,
                status: logMap.get(`${m.id}|${d.time}`)?.status ?? "pending",
              }))
            : [];
          return {
            ...m,
            planParsed: plan,
            planSummary: describeMedPlan(plan, m.unit),
            dosesOnDate,
          };
        });

        return okJson({
          date: targetDate,
          count: enriched.length,
          medications: enriched,
          logsOnDate: logs,
        });
      },
    },
    {
      name: "save_medication",
      description:
        "新增或修改一种药品及其服药计划（每天 / 每周几 / 每隔几天 / 吃几天停几天）、库存与有效期。",
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
          id: { type: "string", description: "修改已有药品时传 ID；新增时不传" },
          name: { type: "string", description: "药品名称" },
          dosage: { type: "string", description: "每次剂量说明，例如“1 片”或“5 ml”" },
          unit: { type: "string", description: "计量/库存单位，默认“片”" },
          mode: {
            type: "string",
            enum: ["daily", "weekly", "every", "cycle"],
            description:
              "服药频率：daily 每天 / weekly 每周几 / every 每隔几天 / cycle 吃几天停几天",
          },
          times: {
            type: "array",
            items: {
              type: "object",
              properties: {
                time: { type: "string", description: "服药时间 HH:mm" },
                amount: { type: "number", description: "本次服药数量，默认 1" },
              },
              required: ["time"],
            },
            description: "每天的服药时间列表，如 [{time:'08:00', amount:1}]",
          },
          weekdays: {
            type: "array",
            items: { type: "integer", minimum: 1, maximum: 7 },
            description: "mode=weekly 时必填：1=周一 … 7=周日",
          },
          every_days: {
            type: "integer",
            minimum: 2,
            maximum: 365,
            description: "mode=every 时：每隔几天吃一次",
          },
          cycle_on_days: {
            type: "integer",
            minimum: 1,
            maximum: 365,
            description: "mode=cycle 时：连吃几天",
          },
          cycle_off_days: {
            type: "integer",
            minimum: 0,
            maximum: 365,
            description: "mode=cycle 时：停药几天",
          },
          start_date: { type: "string", description: "开始日期 YYYY-MM-DD，选填" },
          end_date: { type: "string", nullable: true, description: "结束日期 YYYY-MM-DD，选填" },
          stock: { type: "number", nullable: true, description: "当前剩余库存数量，选填" },
          low_stock: { type: "number", nullable: true, description: "低于多少时提醒补药，选填" },
          expiry: { type: "string", nullable: true, description: "有效期至 YYYY-MM-DD，选填" },
          active: { type: "boolean", description: "是否在用，默认 true（false 为停药）" },
          remind: { type: "boolean", description: "是否到点提醒，默认 true（关闭仅不提醒，不等于停药）" },
          note: { type: "string", description: "备注（如饭后服用），选填" },
        },
      },
      handler: async (args) => {
        const argId = optStr(args, "id");
        let existing: MedicationDto | null = null;
        if (argId) {
          const row = await db
            .prepare(`SELECT * FROM medications WHERE id = ?`)
            .bind(argId)
            .first();
          if (!row) return errJson(`找不到 ID 为 ${argId} 的药品`);
          existing = rowToMedication(row as Record<string, unknown>);
        }

        const prevPlan = planFromJson(existing?.plan ?? "");
        const parsedTimes = Array.isArray(args.times)
          ? (args.times as Array<Record<string, unknown>>).map((t) => ({
              time: String(t.time ?? "").trim(),
              amount: typeof t.amount === "number" && t.amount > 0 ? t.amount : 1,
            }))
          : prevPlan.times;
        for (const t of parsedTimes) {
          if (parseHmMinutes(t.time) == null) return errJson(`服药时间 ${t.time} 格式应为 HH:mm`);
        }

        const modeArg = optStr(args, "mode");
        const modeVal =
          modeArg === "daily" || modeArg === "weekly" || modeArg === "every" || modeArg === "cycle"
            ? modeArg
            : prevPlan.mode;
        const weekdaysVal = Array.isArray(args.weekdays)
          ? (args.weekdays as unknown[]).map(Number).filter((d) => d >= 1 && d <= 7)
          : prevPlan.weekdays;
        if (modeVal === "weekly" && weekdaysVal.length === 0) {
          return errJson("mode=weekly 时请提供 weekdays（1=周一 … 7=周日）");
        }

        const rawStart = optStr(args, "start_date");
        const plan = {
          mode: modeVal,
          times: parsedTimes,
          weekdays: weekdaysVal,
          every: optNum(args, "every_days") ?? prevPlan.every,
          on: optNum(args, "cycle_on_days") ?? prevPlan.on,
          off: optNum(args, "cycle_off_days") ?? prevPlan.off,
          start: rawStart !== undefined ? rawStart.trim() : prevPlan.start,
          end:
            args.end_date !== undefined
              ? args.end_date === null
                ? null
                : String(args.end_date)
              : prevPlan.end,
          remind: optBool(args, "remind") ?? prevPlan.remind,
        };

        const nowMs = Date.now();
        const unitVal = optStr(args, "unit")?.trim() || existing?.unit || "片";
        const rawDosage = optStr(args, "dosage");
        const rawNote = optStr(args, "note");
        const item: MedicationDto = {
          id: existing?.id ?? crypto.randomUUID(),
          name: String(args.name).trim(),
          dosage: rawDosage !== undefined ? rawDosage.trim() : (existing?.dosage ?? ""),
          note: rawNote !== undefined ? rawNote.trim() : (existing?.note ?? ""),
          plan: planToJson(plan),
          stock:
            args.stock !== undefined
              ? args.stock === null
                ? null
                : Number(args.stock)
              : (existing?.stock ?? null),
          unit: unitVal,
          lowStock:
            args.low_stock !== undefined
              ? args.low_stock === null
                ? null
                : Number(args.low_stock)
              : (existing?.lowStock ?? null),
          expiry:
            args.expiry !== undefined
              ? args.expiry === null
                ? null
                : String(args.expiry)
              : (existing?.expiry ?? null),
          active: optBool(args, "active") ?? existing?.active ?? true,
          updatedAt: nowMs,
        };

        await recordMuseUpsert(
          db,
          "medications",
          item.id,
          stmtUpsertMedication(db, item),
          item,
          nowMs,
        );
        return okJson({
          saved: true,
          action: existing ? "updated" : "created",
          medication: item,
          planSummary: describeMedPlan(plan, unitVal),
        });
      },
    },
    {
      name: "log_medication_dose",
      description:
        "记录一次服药打卡（已服用 taken 或跳过 skipped）。标记为 taken 且该药品记有库存时，会自动扣减相应库存。",
      inputSchema: {
        type: "object",
        required: ["med_id"],
        properties: {
          med_id: { type: "string", description: "药品 ID" },
          status: {
            type: "string",
            enum: ["taken", "skipped"],
            description: "taken=已服用（默认），skipped=跳过",
          },
          date: { type: "string", description: "所属日期 YYYY-MM-DD，默认今天" },
          time: {
            type: "string",
            description: "计划时间（或临时服药时间）HH:mm；不填默认取计划首顿或当前时间",
          },
          amount: { type: "number", description: "服用数量，默认按计划用量或 1" },
          scheduled: {
            type: "boolean",
            description: "是否为计划内的那一次（默认 true；临时加吃一次传 false）",
          },
        },
      },
      handler: async (args) => {
        const medId = String(args.med_id);
        const medRow = await db
          .prepare(`SELECT * FROM medications WHERE id = ?`)
          .bind(medId)
          .first();
        if (!medRow) return errJson(`找不到 ID 为 ${medId} 的药品`);
        const med = rowToMedication(medRow as Record<string, unknown>);
        const settings = await getBridgeSettings(db, defaultTz);
        const now = nowInTimezone(settings.timezone);
        const dateVal = optStr(args, "date")?.trim() || now.date;
        if (!parseYmd(dateVal)) return errJson("date 格式应为 YYYY-MM-DD");

        const plan = planFromJson(med.plan);
        const isScheduled = optBool(args, "scheduled") ?? true;
        let timeVal = optStr(args, "time")?.trim() || "";
        let amtVal = optNum(args, "amount");

        if (!timeVal) {
          if (isScheduled && plan.times.length > 0) {
            timeVal = plan.times[0].time;
            amtVal = amtVal ?? plan.times[0].amount;
          } else {
            timeVal = now.time;
          }
        } else if (amtVal == null) {
          const matched = plan.times.find((t) => t.time === timeVal);
          amtVal = matched?.amount ?? 1;
        }
        if (parseHmMinutes(timeVal) == null) return errJson("time 格式应为 HH:mm");

        const logId = isScheduled ? `${med.id}|${dateVal}|${timeVal}` : crypto.randomUUID();
        const existingLogRow = await db
          .prepare(`SELECT * FROM med_logs WHERE id = ?`)
          .bind(logId)
          .first();
        const existingLog = existingLogRow
          ? rowToMedLog(existingLogRow as Record<string, unknown>)
          : null;

        const finalStatus = optStr(args, "status") === "skipped" ? "skipped" : "taken";
        const finalAmount = amtVal ?? 1;
        const nowMs = Date.now();
        const logItem: MedLogDto = {
          id: logId,
          medId: med.id,
          medName: med.name,
          date: dateVal,
          time: timeVal,
          amount: finalAmount,
          status: finalStatus,
          actionAt: nowMs,
          scheduled: isScheduled,
        };

        const stmts: D1PreparedStatement[] = [
          stmtUpsertMedLog(db, logItem),
          stmtInsertChange(db, "med_logs", logItem.id, "upsert", logItem, "muse", nowMs),
        ];

        let updatedStock = med.stock;
        if (med.stock != null) {
          const prevTaken = existingLog?.status === "taken" ? existingLog.amount : 0;
          const nextTaken = finalStatus === "taken" ? finalAmount : 0;
          const delta = nextTaken - prevTaken;
          if (delta !== 0) {
            updatedStock = Math.max(0, Number((med.stock - delta).toFixed(4)));
            const updatedMed: MedicationDto = { ...med, stock: updatedStock, updatedAt: nowMs };
            stmts.push(stmtUpsertMedication(db, updatedMed));
            stmts.push(
              stmtInsertChange(
                db,
                "medications",
                updatedMed.id,
                "upsert",
                updatedMed,
                "muse",
                nowMs,
              ),
            );
          }
        }

        await db.batch(stmts);
        return okJson({ ok: true, log: logItem, remainingStock: updatedStock, unit: med.unit });
      },
    },
    {
      name: "delete_medication",
      description: "删除一种药品。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", description: "要删除的药品 ID" } },
      },
      handler: async (args) => {
        const id = String(args.id);
        const deleted = await recordMuseDelete(db, "medications", id);
        if (!deleted) return errJson(`找不到 ID 为 ${id} 的药品`);
        return okJson({ deleted: true, id });
      },
    },
    {
      name: "list_medical_records",
      description: "查询生病就医记录与复诊安排。",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 100, description: "返回条数上限，默认 20" },
          only_upcoming_followup: {
            type: "boolean",
            description: "只看有未来复诊安排的记录，默认 false",
          },
        },
      },
      handler: async (args) => {
        const settings = await getBridgeSettings(db, defaultTz);
        const today = nowInTimezone(settings.timezone).date;
        const rows = await db
          .prepare(`SELECT * FROM medical_records ORDER BY date DESC, updated_at DESC LIMIT ?`)
          .bind(optNum(args, "limit") ?? 20)
          .all();
        let items = (rows.results ?? []).map((r) =>
          rowToMedicalRecord(r as Record<string, unknown>),
        );
        if (optBool(args, "only_upcoming_followup")) {
          items = items.filter((r) => r.followUp != null && r.followUp >= today);
        }
        return okJson({ count: items.length, records: items });
      },
    },
    {
      name: "save_medical_record",
      description: "新增或修改一条生病就医记录（包含医院、科室、医生、症状、诊断、医嘱、复诊日期）。",
      inputSchema: {
        type: "object",
        required: ["illness"],
        properties: {
          id: { type: "string", description: "修改已有就医记录时传 ID；新增时不传" },
          date: { type: "string", description: "就诊日期 YYYY-MM-DD，默认今天" },
          illness: { type: "string", description: "病情 / 诊断名称" },
          symptoms: { type: "string", description: "症状描述" },
          hospital: { type: "string", description: "医院名称" },
          department: { type: "string", description: "科室" },
          doctor: { type: "string", description: "医生姓名" },
          advice: { type: "string", description: "医嘱 / 处理方案" },
          follow_up: {
            type: "string",
            nullable: true,
            description: "复诊日期 YYYY-MM-DD，到时候会提醒；无复诊传 null",
          },
          med_ids: {
            type: "array",
            items: { type: "string" },
            description: "关联的药品 ID 列表，选填",
          },
          note: { type: "string", description: "备注，选填" },
        },
      },
      handler: async (args) => {
        const settings = await getBridgeSettings(db, defaultTz);
        const today = nowInTimezone(settings.timezone).date;
        const argId = optStr(args, "id");
        let existing: MedicalRecordDto | null = null;
        if (argId) {
          const row = await db
            .prepare(`SELECT * FROM medical_records WHERE id = ?`)
            .bind(argId)
            .first();
          if (!row) return errJson(`找不到 ID 为 ${argId} 的就医记录`);
          existing = rowToMedicalRecord(row as Record<string, unknown>);
        }

        const dateVal = optStr(args, "date")?.trim() || existing?.date || today;
        if (!parseYmd(dateVal)) return errJson("date 格式应为 YYYY-MM-DD");
        const followUpVal =
          args.follow_up !== undefined
            ? args.follow_up === null
              ? null
              : String(args.follow_up).trim() || null
            : (existing?.followUp ?? null);
        if (followUpVal != null) {
          if (!parseYmd(followUpVal)) return errJson("follow_up 格式应为 YYYY-MM-DD");
          if (followUpVal < dateVal) return errJson("复诊日期不能早于就诊日期");
        }

        const rawSymp = optStr(args, "symptoms");
        const rawHosp = optStr(args, "hospital");
        const rawDept = optStr(args, "department");
        const rawDoc = optStr(args, "doctor");
        const rawAdv = optStr(args, "advice");
        const rawNote = optStr(args, "note");
        const medIdsArg = Array.isArray(args.med_ids)
          ? (args.med_ids as unknown[]).map(String)
          : undefined;

        const nowMs = Date.now();
        const item: MedicalRecordDto = {
          id: existing?.id ?? crypto.randomUUID(),
          date: dateVal,
          illness: String(args.illness).trim(),
          symptoms: rawSymp !== undefined ? rawSymp.trim() : (existing?.symptoms ?? ""),
          hospital: rawHosp !== undefined ? rawHosp.trim() : (existing?.hospital ?? ""),
          department: rawDept !== undefined ? rawDept.trim() : (existing?.department ?? ""),
          doctor: rawDoc !== undefined ? rawDoc.trim() : (existing?.doctor ?? ""),
          advice: rawAdv !== undefined ? rawAdv.trim() : (existing?.advice ?? ""),
          followUp: followUpVal,
          medIds: medIdsArg ?? existing?.medIds ?? [],
          note: rawNote !== undefined ? rawNote.trim() : (existing?.note ?? ""),
          updatedAt: nowMs,
        };

        await recordMuseUpsert(
          db,
          "medical_records",
          item.id,
          stmtUpsertMedicalRecord(db, item),
          item,
          nowMs,
        );
        return okJson({ saved: true, action: existing ? "updated" : "created", record: item });
      },
    },
    {
      name: "delete_medical_record",
      description: "删除一条生病就医记录。",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", description: "要删除的就医记录 ID" } },
      },
      handler: async (args) => {
        const id = String(args.id);
        const deleted = await recordMuseDelete(db, "medical_records", id);
        if (!deleted) return errJson(`找不到 ID 为 ${id} 的就医记录`);
        return okJson({ deleted: true, id });
      },
    },
  ];

  return {
    name: "riji-calendar-bridge",
    version: "1.0.0",
    instructions:
      "这是用户的「日迹 (riji)」个人日历与生活记录工具集（支持公历/农历生日、日程提醒与待办、日记与快捷心情、闹钟、用药打卡与就医复诊）。" +
      "所有在此新增、编辑、打卡或删除的数据都会自动与用户手机上的日迹 App 双向同步并重排手机闹钟。" +
      "当执行定时提醒巡检任务时，请调用 check_due_reminders：若有到期事项（dueCount > 0），请清晰地向用户发送提醒通知；若无到期事项（dueCount === 0），保持简短或静默即可。",
    tools,
  };
}
