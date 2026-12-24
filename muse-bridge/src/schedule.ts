/**
 * 日程匹配、服药计划解析与到期提醒引擎（逐条对齐 Android 端 Occurrence.kt、MedLogic.kt、MedicalLogic.kt）。
 */
import {
  type BirthdayDto,
  type MedicalRecordDto,
  type MedicationDto,
  type MedLogDto,
  type ReminderDto,
  getBridgeSettings,
  rowToBirthday,
  rowToMedicalRecord,
  rowToMedication,
  rowToMedLog,
  rowToReminder,
} from "./db";
import {
  type Ymd,
  addDaysStr,
  addDaysYmd,
  daysBetweenStr,
  formatYmd,
  isLeapSolarYear,
  isoDayOfWeek,
  lengthOfMonth,
  lunarDayLabel,
  lunarMonthLabel,
  nowInTimezone,
  parseHmMinutes,
  parseYmd,
  solarToLunar,
} from "./lunar";

// ---------------- 生日匹配 ----------------

export function birthdayOn(b: BirthdayDto, ymd: Ymd): boolean {
  if (b.type === "lunar") {
    const l = solarToLunar(ymd.y, ymd.m, ymd.d);
    if (l.month !== b.month || l.isLeap !== b.leap) return false;
    if (l.day === b.day) return true;
    if (b.day === 30 && l.day === 29) {
      const next = addDaysYmd(ymd, 1);
      return solarToLunar(next.y, next.m, next.d).day === 1;
    }
    return false;
  }
  if (b.month === ymd.m && b.day === ymd.d) return true;
  return b.month === 2 && b.day === 29 && ymd.m === 2 && ymd.d === 28 && !isLeapSolarYear(ymd.y);
}

export function birthdayAgeAt(b: BirthdayDto, ymd: Ymd): number | null {
  if (b.year == null) return null;
  const n = b.type === "lunar" ? solarToLunar(ymd.y, ymd.m, ymd.d).year - b.year : ymd.y - b.year;
  return n > 0 ? n : null;
}

export function birthdayDesc(b: BirthdayDto): string {
  let s =
    b.type === "lunar"
      ? `农历 ${lunarMonthLabel(b.month, b.leap)}${lunarDayLabel(b.day)}`
      : `公历 ${b.month}月${b.day}日`;
  if (b.year != null) s += ` · ${b.year}年`;
  return s;
}

export function nextBirthdayFrom(
  b: BirthdayDto,
  fromDate: string,
): { date: string; daysUntil: number; turningAge: number | null } | null {
  const start = parseYmd(fromDate);
  if (!start) return null;
  const limit = b.leap ? 4000 : 400;
  for (let i = 0; i <= limit; i++) {
    const cur = addDaysYmd(start, i);
    if (birthdayOn(b, cur)) {
      return {
        date: formatYmd(cur),
        daysUntil: i,
        turningAge: birthdayAgeAt(b, cur),
      };
    }
  }
  return null;
}

// ---------------- 提醒与无时间待办匹配 ----------------

export const TODO_DONE_KEY = "todo";

export function isTodo(r: ReminderDto): boolean {
  return r.date.trim().length === 0;
}

export function isTodoDone(r: ReminderDto): boolean {
  return r.done[TODO_DONE_KEY] === true;
}

export function reminderOn(r: ReminderDto, dateStr: string): boolean {
  if (isTodo(r)) return false;
  const base = parseYmd(r.date);
  const k = parseYmd(dateStr);
  if (!base || !k) return false;
  const diffDays = daysBetweenStr(r.date, dateStr);
  if (diffDays < 0) return false;
  const lastDay = lengthOfMonth(k.y, k.m);

  switch (r.repeat) {
    case "daily":
      return true;
    case "weekly":
      return diffDays % 7 === 0;
    case "monthly":
      return k.d === Math.min(base.d, lastDay);
    case "yearly":
      return base.m === k.m && k.d === Math.min(base.d, lastDay);
    case "interval": {
      const n = Math.max(1, r.intervalN ?? 1);
      if (r.intervalUnit === "month") {
        const months = (k.y - base.y) * 12 + (k.m - base.m);
        return months >= 0 && months % n === 0 && k.d === Math.min(base.d, lastDay);
      }
      if (r.intervalUnit === "year") {
        const years = k.y - base.y;
        return years >= 0 && years % n === 0 && base.m === k.m && k.d === Math.min(base.d, lastDay);
      }
      return diffDays % n === 0;
    }
    default:
      return diffDays === 0;
  }
}

export function nextReminderDate(r: ReminderDto, fromDate: string, limit: number = 400): string | null {
  if (isTodo(r)) return null;
  for (let i = 0; i <= limit; i++) {
    const d = addDaysStr(fromDate, i);
    if (reminderOn(r, d) && r.done[d] !== true) return d;
  }
  return null;
}

// ---------------- 服药计划解析（对齐 MedLogic.kt） ----------------

export interface MedTime {
  time: string;
  amount: number;
}

export interface MedPlan {
  mode: "daily" | "weekly" | "every" | "cycle";
  times: MedTime[];
  weekdays: number[]; // 1=周一 .. 7=周日
  every: number;
  on: number;
  off: number;
  start: string;
  end: string | null;
  remind: boolean;
}

export function planFromJson(raw: string): MedPlan {
  let m: Record<string, unknown> | null = null;
  try {
    m = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    m = null;
  }
  if (!m || typeof m !== "object") {
    return {
      mode: "daily",
      times: [{ time: "08:00", amount: 1 }],
      weekdays: [],
      every: 2,
      on: 21,
      off: 7,
      start: "",
      end: null,
      remind: true,
    };
  }
  const hmRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const rawTimes = Array.isArray(m.times) ? m.times : [];
  const seen = new Set<string>();
  const times: MedTime[] = [];
  for (const x of rawTimes) {
    if (!x || typeof x !== "object") continue;
    const tObj = x as Record<string, unknown>;
    const t = typeof tObj.t === "string" ? tObj.t : "";
    if (!hmRe.test(t) || seen.has(t)) continue;
    seen.add(t);
    const a = typeof tObj.a === "number" ? Math.min(1000, Math.max(0.01, tObj.a)) : 1;
    times.push({ time: t, amount: a });
  }
  times.sort((a, b) => a.time.localeCompare(b.time));
  const modeStr = String(m.mode ?? "daily");
  const mode =
    modeStr === "weekly" || modeStr === "every" || modeStr === "cycle" ? modeStr : "daily";
  const weekdays = Array.isArray(m.weekdays)
    ? m.weekdays
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
        .sort((a, b) => a - b)
    : [];
  return {
    mode,
    times: times.length > 0 ? times : [{ time: "08:00", amount: 1 }],
    weekdays,
    every: Math.min(365, Math.max(1, Number(m.every ?? 2) || 2)),
    on: Math.min(365, Math.max(1, Number(m.on ?? 21) || 21)),
    off: Math.min(365, Math.max(0, Number(m.off ?? 7) || 0)),
    start: typeof m.start === "string" ? m.start : "",
    end: typeof m.end === "string" && m.end.length > 0 ? m.end : null,
    remind: m.remind !== false,
  };
}

export function planToJson(p: MedPlan): string {
  return JSON.stringify({
    mode: p.mode,
    times: p.times.map((t) => ({ t: t.time, a: t.amount })),
    weekdays: [...new Set(p.weekdays)].sort((a, b) => a - b),
    every: p.every,
    on: p.on,
    off: p.off,
    start: p.start,
    end: p.end,
    remind: p.remind,
  });
}

const WEEK_CN = ["一", "二", "三", "四", "五", "六", "日"];

export function describeMedPlan(p: MedPlan, unit: string = ""): string {
  let head = "每天";
  if (p.mode === "weekly") {
    head = "每周" + p.weekdays.map((d) => WEEK_CN[d - 1] ?? "").join("");
  } else if (p.mode === "every") {
    head = `每隔 ${p.every} 天`;
  } else if (p.mode === "cycle") {
    head = `吃 ${p.on} 天停 ${p.off} 天`;
  }
  const ts = p.times
    .map((t) => (t.amount !== 1 ? `${t.time} ${t.amount}${unit}` : t.time))
    .join("、");
  return `${head} ${ts}`;
}

export function medScheduledOn(p: MedPlan, dateStr: string): boolean {
  const ymd = parseYmd(dateStr);
  if (!ymd) return false;
  if (p.start && parseYmd(p.start) && dateStr < p.start) return false;
  if (p.end && parseYmd(p.end) && dateStr > p.end) return false;
  const days = p.start && parseYmd(p.start) ? daysBetweenStr(p.start, dateStr) : 0;
  switch (p.mode) {
    case "weekly":
      return p.weekdays.includes(isoDayOfWeek(ymd));
    case "every":
      return !p.start || days % p.every === 0;
    case "cycle":
      return !p.start || days % (p.on + p.off) < p.on;
    default:
      return true;
  }
}

// ---------------- 到期提醒检查引擎（供 Meta Muse 定时巡检或主动查询提醒） ----------------

export interface DueReminderItem {
  dedupKey: string;
  category: "reminder" | "birthday" | "medication" | "med_alert" | "follow_up";
  title: string;
  detail: string;
  scheduledAt: string;
  itemId: string;
  occurrenceDate: string;
}

export async function checkDueReminders(
  db: D1Database,
  defaultTz: string,
  options: {
    lookaheadMinutes?: number;
    lookbackMinutes?: number;
    markNotified?: boolean;
    includeAlreadyNotified?: boolean;
  } = {},
): Promise<{
  nowLocal: string;
  timezone: string;
  dueCount: number;
  items: DueReminderItem[];
}> {
  const lookahead = Math.min(1440, Math.max(0, options.lookaheadMinutes ?? 30));
  const lookback = Math.min(1440, Math.max(0, options.lookbackMinutes ?? 180));
  const markNotified = options.markNotified ?? true;
  const includeAlreadyNotified = options.includeAlreadyNotified ?? false;

  const settings = await getBridgeSettings(db, defaultTz);
  const nowMs = Date.now();
  const now = nowInTimezone(settings.timezone, nowMs);
  const dailyMinutes = parseHmMinutes(settings.dailyTime) ?? 9 * 60;

  const [remRows, bdayRows, medRows, logRows, recRows, notifiedRows] = await db.batch([
    db.prepare(`SELECT * FROM reminders`),
    db.prepare(`SELECT * FROM birthdays`),
    db.prepare(`SELECT * FROM medications WHERE active = 1`),
    db.prepare(`SELECT * FROM med_logs WHERE date >= ?`).bind(addDaysStr(now.date, -1)),
    db.prepare(`SELECT * FROM medical_records WHERE follow_up IS NOT NULL AND follow_up != ''`),
    db.prepare(`SELECT dedup_key FROM muse_notified`),
  ]);

  const alreadyNotified = new Set<string>(
    (notifiedRows.results ?? []).map((r) => String((r as Record<string, unknown>).dedup_key)),
  );

  const candidates: DueReminderItem[] = [];
  const windowStartMin = now.minutesOfDay - lookback;
  const windowEndMin = now.minutesOfDay + lookahead;

  // 1. 日程提醒（检查今天与明天，涵盖提前 1 天 = 1440 分钟的提醒）
  const reminders = (remRows.results ?? []).map((r) => rowToReminder(r as Record<string, unknown>));
  for (const r of reminders) {
    if (isTodo(r)) continue;
    for (const dayOffset of [0, 1]) {
      const occDate = addDaysStr(now.date, dayOffset);
      if (!reminderOn(r, occDate) || r.done[occDate] === true) continue;
      const baseMin = parseHmMinutes(r.time) ?? dailyMinutes;
      const triggerMinRelativeToToday = dayOffset * 1440 + baseMin - r.advance;
      if (
        triggerMinRelativeToToday >= windowStartMin &&
        triggerMinRelativeToToday <= windowEndMin
      ) {
        const displayTime = r.time || `全天（${settings.dailyTime} 提醒）`;
        candidates.push({
          dedupKey: `rem:${r.id}:${occDate}:${r.time || settings.dailyTime}:${r.advance}`,
          category: "reminder",
          title: r.title,
          detail: `${occDate} ${displayTime}${r.note ? ` · ${r.note}` : ""}`,
          scheduledAt: `${occDate} ${r.time || settings.dailyTime}`,
          itemId: r.id,
          occurrenceDate: occDate,
        });
      }
    }
  }

  // 2. 生日提醒（按每条生日设置的 advance 天数，在每日提醒时间触发）
  const birthdays = (bdayRows.results ?? []).map((r) => rowToBirthday(r as Record<string, unknown>));
  if (dailyMinutes >= windowStartMin && dailyMinutes <= windowEndMin) {
    for (const b of birthdays) {
      const advances = b.advance.length > 0 ? b.advance : [0, 1];
      for (const adv of advances) {
        if (adv < 0 || adv > 60) continue;
        const targetDate = addDaysStr(now.date, adv);
        const targetYmd = parseYmd(targetDate);
        if (!targetYmd || !birthdayOn(b, targetYmd)) continue;
        const age = birthdayAgeAt(b, targetYmd);
        const ageText = age != null ? `（将满 ${age} 岁）` : "";
        const whenText = adv === 0 ? "今天" : adv === 1 ? "明天" : `${adv} 天后（${targetDate}）`;
        candidates.push({
          dedupKey: `bday:${b.id}:${targetDate}:adv${adv}`,
          category: "birthday",
          title: `${b.name}的生日${ageText}`,
          detail: `${whenText} · ${birthdayDesc(b)}${b.note ? ` · ${b.note}` : ""}`,
          scheduledAt: `${now.date} ${settings.dailyTime}`,
          itemId: b.id,
          occurrenceDate: targetDate,
        });
      }
    }
  }

  // 3. 用药打卡提醒 + 库存不足 / 快过期提醒
  const meds = (medRows.results ?? []).map((r) => rowToMedication(r as Record<string, unknown>));
  const logs = (logRows.results ?? []).map((r) => rowToMedLog(r as Record<string, unknown>));
  const loggedKeys = new Set(logs.map((l) => `${l.medId}|${l.date}|${l.time}`));

  for (const med of meds) {
    const plan = planFromJson(med.plan);
    if (plan.remind && medScheduledOn(plan, now.date)) {
      for (const dose of plan.times) {
        const doseKey = `${med.id}|${now.date}|${dose.time}`;
        if (loggedKeys.has(doseKey)) continue;
        const doseMin = parseHmMinutes(dose.time);
        if (doseMin != null && doseMin >= windowStartMin && doseMin <= windowEndMin) {
          candidates.push({
            dedupKey: `med:${med.id}:${now.date}:${dose.time}`,
            category: "medication",
            title: `服药提醒：${med.name}`,
            detail: `${dose.time} 服用 ${dose.amount} ${med.unit}${med.dosage ? `（${med.dosage}）` : ""}${med.note ? ` · ${med.note}` : ""}`,
            scheduledAt: `${now.date} ${dose.time}`,
            itemId: med.id,
            occurrenceDate: now.date,
          });
        }
      }
    }

    if (dailyMinutes >= windowStartMin && dailyMinutes <= windowEndMin) {
      if (med.stock != null && med.lowStock != null && med.stock <= med.lowStock) {
        candidates.push({
          dedupKey: `medstock:${med.id}:${now.date}`,
          category: "med_alert",
          title: `药品库存不足：${med.name}`,
          detail: `剩余 ${med.stock} ${med.unit}（提醒阈值 ${med.lowStock} ${med.unit}）`,
          scheduledAt: `${now.date} ${settings.dailyTime}`,
          itemId: med.id,
          occurrenceDate: now.date,
        });
      }
      if (med.expiry && parseYmd(med.expiry)) {
        const left = daysBetweenStr(now.date, med.expiry);
        if (left <= 7) {
          candidates.push({
            dedupKey: `medexp:${med.id}:${now.date}`,
            category: "med_alert",
            title: left < 0 ? `药品已过期：${med.name}` : `药品即将过期：${med.name}`,
            detail: `有效期至 ${med.expiry}（${left < 0 ? `已过期 ${-left} 天` : left === 0 ? "今天到期" : `还剩 ${left} 天`}）`,
            scheduledAt: `${now.date} ${settings.dailyTime}`,
            itemId: med.id,
            occurrenceDate: now.date,
          });
        }
      }
    }
  }

  // 4. 就医复诊提醒（前一天 20:00 和当天 09:00，与日迹本地规则一致）
  const records = (recRows.results ?? []).map((r) =>
    rowToMedicalRecord(r as Record<string, unknown>),
  );
  const tomorrow = addDaysStr(now.date, 1);
  for (const rec of records) {
    if (!rec.followUp) continue;
    const where = [rec.hospital, rec.department, rec.doctor ? `${rec.doctor}医生` : ""]
      .filter(Boolean)
      .join(" · ");
    if (rec.followUp === tomorrow && 20 * 60 >= windowStartMin && 20 * 60 <= windowEndMin) {
      candidates.push({
        dedupKey: `followup:${rec.id}:${rec.followUp}:eve`,
        category: "follow_up",
        title: `明天复诊：${rec.illness}`,
        detail: `${rec.followUp}${where ? ` · ${where}` : ""}${rec.advice ? ` · 医嘱：${rec.advice}` : ""}`,
        scheduledAt: `${now.date} 20:00`,
        itemId: rec.id,
        occurrenceDate: rec.followUp,
      });
    }
    if (rec.followUp === now.date && 9 * 60 >= windowStartMin && 9 * 60 <= windowEndMin) {
      candidates.push({
        dedupKey: `followup:${rec.id}:${rec.followUp}:day`,
        category: "follow_up",
        title: `今天复诊：${rec.illness}`,
        detail: `${rec.followUp}${where ? ` · ${where}` : ""}${rec.advice ? ` · 医嘱：${rec.advice}` : ""}`,
        scheduledAt: `${now.date} 09:00`,
        itemId: rec.id,
        occurrenceDate: rec.followUp,
      });
    }
  }

  const due = includeAlreadyNotified
    ? candidates
    : candidates.filter((c) => !alreadyNotified.has(c.dedupKey));

  if (markNotified && due.length > 0) {
    const cutoff = nowMs - 14 * 86_400_000;
    await db.batch([
      db.prepare(`DELETE FROM muse_notified WHERE notified_at < ?`).bind(cutoff),
      ...due.map((item) =>
        db
          .prepare(
            `INSERT OR REPLACE INTO muse_notified (dedup_key, notified_at, summary) VALUES (?, ?, ?)`,
          )
          .bind(item.dedupKey, nowMs, `${item.title} - ${item.detail}`),
      ),
    ]);
  }

  return {
    nowLocal: `${now.date} ${now.time}`,
    timezone: settings.timezone,
    dueCount: due.length,
    items: due,
  };
}
