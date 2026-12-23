export interface CronExpression {
  minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>;
  domWildcard: boolean; dowWildcard: boolean;
}
function field(raw: string, min: number, max: number, sunday = false): Set<number> {
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error("invalid_cron");
    const step = match[2] === undefined ? 1 : Number(match[2]);
    const range = match[1]!.split("-").map(Number);
    const start = match[1] === "*" ? min : range[0]!;
    const end = match[1] === "*" ? max : range[1] ?? (match[2] === undefined ? start : max);
    if (!Number.isSafeInteger(step) || step < 1 || start < min || end > max || start > end) throw new Error("invalid_cron");
    for (let n = start; n <= end; n += step) values.add(sunday && n === 7 ? 0 : n);
  }
  return values;
}
export function parseCronExpression(expr: string): CronExpression {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("invalid_cron");
  return { minute: field(parts[0]!, 0, 59), hour: field(parts[1]!, 0, 23), dom: field(parts[2]!, 1, 31),
    month: field(parts[3]!, 1, 12), dow: field(parts[4]!, 0, 7, true),
    domWildcard: parts[2]!.split(",").some(p => p.startsWith("*")), dowWildcard: parts[4]!.split(",").some(p => p.startsWith("*")) };
}
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timezone?: string): Intl.DateTimeFormat {
  const key = timezone ?? "";
  let value = formatters.get(key);
  if (!value) {
    value = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", { timeZone: timezone, year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    if (formatters.size >= 128) formatters.clear();
    formatters.set(key, value);
  }
  return value;
}
export function isValidTimeZone(tz: string): boolean {
  if (!tz.trim() || /^[+-]/.test(tz)) return false; // Intl also accepts offsets; schedules require named zones.
  try { formatter(tz); return true; } catch { return false; }
}
function partsAt(date: Date, timezone?: string) {
  const p = Object.fromEntries(formatter(timezone).formatToParts(date).map(p => [p.type, p.value]));
  return { year: +p.year!, month: +p.month!, day: +p.day!, hour: +p.hour! % 24, minute: +p.minute!,
    dow: new Date(Date.UTC(+p.year!, +p.month! - 1, +p.day!)).getUTCDay() };
}
export function slotKeyAt(date: Date, timezone?: string): string {
  return slotKey(partsAt(date, timezone));
}
function slotKey(p: ReturnType<typeof partsAt>) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(p.year).padStart(4, "0")}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}
function matchesDay(expr: CronExpression, p: ReturnType<typeof partsAt>): boolean {
  const dom = expr.dom.has(p.day), dow = expr.dow.has(p.dow);
  return expr.month.has(p.month) && (expr.domWildcard || expr.dowWildcard ? dom && dow : dom || dow);
}
export function matchesCron(expr: CronExpression, date: Date, timezone?: string): boolean {
  return matches(expr, partsAt(date, timezone));
}
function matches(expr: CronExpression, p: ReturnType<typeof partsAt>) {
  return matchesDay(expr, p) && expr.hour.has(p.hour) && expr.minute.has(p.minute);
}

export type CronSlot = { wall: string; zone: string; minute: number };

// Cache only calendar arithmetic, including a search with no matching date.
export function cronSlots(cron: string, timezone?: string) {
  const expr = parseCronExpression(cron), zone = formatter(timezone).resolvedOptions().timeZone;
  let from = Infinity, next: Date | undefined;
  return {
    cron, timezone,
    current(now: Date): CronSlot | undefined {
      const parts = partsAt(now, timezone);
      return matches(expr, parts) ? { wall: slotKey(parts), zone, minute: Math.floor(+now / 60_000) } : undefined;
    },
    after(now: Date) {
      if (+now < from || next && now >= next) {
        next = nextCronRun(expr, now, timezone);
        from = +now;
      }
      return next;
    },
  };
}

export function nextCronRun(expr: CronExpression, afterDate: Date, timezone?: string): Date | undefined {
  if (!Number.isFinite(afterDate.getTime())) return;
  let ms = Math.floor(afterDate.getTime() / 60000) * 60000 + 60000;
  const end = ms + 8 * 366 * 86400000; // Includes leap days even across a non-leap century.
  while (ms < end) {
    const p = partsAt(new Date(ms), timezone);
    if (matchesDay(expr, p)) {
      if (expr.hour.has(p.hour) && expr.minute.has(p.minute)) return new Date(ms);
      ms += 60000;
    } else {
      // Skip excluded calendar days (and hence excluded months) in O(log minutes),
      // locating the actual next local date boundary instead of assuming a 24-hour day.
      // UTC stepping still visits both instances of a repeated DST minute on eligible days.
      const sameDay = (time: number) => {
        const q = partsAt(new Date(time), timezone);
        return p.year === q.year && p.month === q.month && p.day === q.day;
      };
      let low = ms, high = ms + 48 * 3600000;
      while (high - low > 60000) {
        const mid = Math.floor((low + high) / 120000) * 60000;
        if (sameDay(mid)) low = mid; else high = mid;
      }
      ms = high;
    }
  }
  return;
}
