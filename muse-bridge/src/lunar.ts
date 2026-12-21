/**
 * 农历换算与日期工具（1900-01-31 至 2100-12-31），逐条对齐 Android 端 LunarCalendar.kt 与 Occurrence.kt。
 */

const BASE_YEAR = 1900;
const MAX_YEAR = 2100;

const LUNAR_INFO: readonly number[] = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2, // 1900-1909
  0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977, // 1910-1919
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970, // 1920-1929
  0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950, // 1930-1939
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557, // 1940-1949
  0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5d0, 0x14573, 0x052d0, 0x0a9a8, 0x0e950, 0x06aa0, // 1950-1959
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0, // 1960-1969
  0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6, // 1970-1979
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570, // 1980-1989
  0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x055c0, 0x0ab60, 0x096d5, 0x092e0, // 1990-1999
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5, // 2000-2009
  0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930, // 2010-2019
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530, // 2020-2029
  0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45, // 2030-2039
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0, // 2040-2049
  0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0, // 2050-2059
  0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4, // 2060-2069
  0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0, // 2070-2079
  0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160, // 2080-2089
  0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252, // 2090-2099
  0x0d520, // 2100
];

export interface LunarDate {
  year: number;
  month: number;
  day: number;
  isLeap: boolean;
}

function leapMonth(year: number): number {
  return LUNAR_INFO[year - BASE_YEAR] & 0xf;
}

function leapDays(year: number): number {
  if (leapMonth(year) !== 0) {
    return (LUNAR_INFO[year - BASE_YEAR] & 0x10000) !== 0 ? 30 : 29;
  }
  return 0;
}

function monthDays(year: number, month: number): number {
  return (LUNAR_INFO[year - BASE_YEAR] & (0x10000 >> month)) !== 0 ? 30 : 29;
}

function yearDays(year: number): number {
  let sum = 348;
  for (let i = 0x8000; i > 0x8; i >>= 1) {
    sum += (LUNAR_INFO[year - BASE_YEAR] & i) !== 0 ? 1 : 0;
  }
  return sum + leapDays(year);
}

function monthsInOrder(year: number): Array<{ isLeap: boolean; month: number; days: number }> {
  const leap = leapMonth(year);
  const out: Array<{ isLeap: boolean; month: number; days: number }> = [];
  for (let m = 1; m <= 12; m++) {
    out.push({ isLeap: false, month: m, days: monthDays(year, m) });
    if (leap === m) {
      out.push({ isLeap: true, month: m, days: leapDays(year) });
    }
  }
  return out;
}

export function solarToLunar(y: number, m: number, d: number): LunarDate {
  const baseMs = Date.UTC(BASE_YEAR, 0, 31);
  const targetMs = Date.UTC(y, m - 1, d);
  let offset = Math.floor((targetMs - baseMs) / 86_400_000);

  let lunarYear = BASE_YEAR;
  while (lunarYear < MAX_YEAR) {
    const daysOfYear = yearDays(lunarYear);
    if (offset < daysOfYear) break;
    offset -= daysOfYear;
    lunarYear++;
  }

  for (const item of monthsInOrder(lunarYear)) {
    if (offset < item.days) {
      return { year: lunarYear, month: item.month, day: offset + 1, isLeap: item.isLeap };
    }
    offset -= item.days;
  }
  return { year: lunarYear, month: 12, day: 1, isLeap: false };
}

const MONTH_NAMES = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊"];
const DAY_NAMES_1 = ["初", "十", "廿", "三"];
const DAY_NAMES_2 = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

export function lunarMonthLabel(month: number, isLeap: boolean): string {
  return `${isLeap ? "闰" : ""}${MONTH_NAMES[month - 1] ?? month}月`;
}

export function lunarDayLabel(day: number): string {
  if (day === 10) return "初十";
  if (day === 20) return "二十";
  if (day === 30) return "三十";
  const ten = DAY_NAMES_1[Math.floor(day / 10)] ?? "";
  const one = DAY_NAMES_2[(day % 10) - 1] ?? "";
  return ten + one;
}

export function formatLunarDate(l: LunarDate): string {
  return `农历${l.year}年${lunarMonthLabel(l.month, l.isLeap)}${lunarDayLabel(l.day)}`;
}

// ---------------- 纯公历日期工具（YYYY-MM-DD，不受服务器 UTC 时区偏移影响） ----------------

export interface Ymd {
  y: number;
  m: number;
  d: number;
}

export function parseYmd(s: string): Ymd | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > lengthOfMonth(y, mo)) return null;
  return { y, m: mo, d };
}

export function formatYmd(ymd: Ymd): string {
  return `${String(ymd.y).padStart(4, "0")}-${String(ymd.m).padStart(2, "0")}-${String(ymd.d).padStart(2, "0")}`;
}

export function isLeapSolarYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

export function lengthOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function addDaysYmd(ymd: Ymd, deltaDays: number): Ymd {
  const dt = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d + deltaDays));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

export function addDaysStr(dateStr: string, deltaDays: number): string {
  const p = parseYmd(dateStr);
  if (!p) return dateStr;
  return formatYmd(addDaysYmd(p, deltaDays));
}

export function daysBetweenStr(fromStr: string, toStr: string): number {
  const a = parseYmd(fromStr);
  const b = parseYmd(toStr);
  if (!a || !b) return 0;
  const msA = Date.UTC(a.y, a.m - 1, a.d);
  const msB = Date.UTC(b.y, b.m - 1, b.d);
  return Math.round((msB - msA) / 86_400_000);
}

/** ISO 星期：1=周一 … 7=周日（与 MedLogic.weekdays 一致） */
export function isoDayOfWeek(ymd: Ymd): number {
  const jsDay = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d)).getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
}

/** 0=周日 … 6=周六（与 Alarm.days 一致） */
export function sun0DayOfWeek(ymd: Ymd): number {
  return new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d)).getUTCDay();
}

/** 获取指定时区当前的本地日期 YYYY-MM-DD、时间 HH:mm 与总分钟数 */
export function nowInTimezone(tz: string, epochMs: number = Date.now()): {
  date: string;
  time: string;
  minutesOfDay: number;
  ymd: Ymd;
} {
  let effectiveTz = tz || "Asia/Shanghai";
  try {
    Intl.DateTimeFormat("en-CA", { timeZone: effectiveTz });
  } catch {
    effectiveTz = "Asia/Shanghai";
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: effectiveTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));

  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const y = Number(get("year"));
  const m = Number(get("month"));
  const d = Number(get("day"));
  const hh = Number(get("hour")) % 24;
  const mm = Number(get("minute"));
  const ymd: Ymd = { y, m, d };
  return {
    date: formatYmd(ymd),
    time: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`,
    minutesOfDay: hh * 60 + mm,
    ymd,
  };
}

export function parseHmMinutes(hm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hm.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}
