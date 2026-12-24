// The five-field cron matcher, ported from the old trigger-schedule.py: star, list, range, step. Minute, hour, day of month,
// month, day of week (0 is Sunday); every field must match. Due times are kept in UTC; the fields read the local clock unless
// the job says utc. next, lastDue and periodMs carry no cap of their own.

// The part of trigger.ts's Trigger that a schedule fills. No import, so the Hub's page can read a sentence with whenOf.
type Trigger = { readonly kind: string; describe(): string; next?(after: string): string | null };

type Zone = "local" | "utc";
interface Fields { minutes: number[]; hours: number[]; doms: Set<number>; months: Set<number>; dows: Set<number> }

function field(text: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  if (text === "*") { for (let i = min; i <= max; i++) out.add(i); return out; }
  for (const raw of text.split(",")) {
    const part = raw.trim();
    const num = (s: string): number => { if (!/^\d+$/.test(s)) throw new Error(`"${s}" is not a number`); return Number(s); };
    let start: number, end: number, step = 1;
    let range = part;
    if (part.includes("/")) {
      const [r, s] = part.split("/", 2) as [string, string];
      step = num(s);
      if (step < 1) throw new Error("a step must be at least 1");
      range = r;
      if (r === "*") { start = min; end = max; }
      else if (r.includes("-")) { const [a, b] = r.split("-", 2) as [string, string]; start = num(a); end = num(b); }
      else { start = num(r); end = max; }
    } else if (range.includes("-")) { const [a, b] = range.split("-", 2) as [string, string]; start = num(a); end = num(b); }
    else { start = num(range); end = start; }
    if (start < min || end > max || start > end) throw new Error(`${part} is outside ${min} to ${max}`);
    for (let i = start; i <= end; i += step) out.add(i);
  }
  return out;
}

function parse(cron: string): Fields {
  const p = cron.trim().split(/\s+/);
  if (p.length !== 5) throw new Error("a schedule has five fields: minute hour day-of-month month day-of-week");
  const dows = field(p[4] as string, 0, 7);
  if (dows.has(7)) dows.add(0);
  const sorted = (s: Set<number>): number[] => [...s].sort((a, b) => a - b);
  return { minutes: sorted(field(p[0] as string, 0, 59)), hours: sorted(field(p[1] as string, 0, 23)), doms: field(p[2] as string, 1, 31), months: field(p[3] as string, 1, 12), dows };
}

/** null when the five fields are readable, else one plain sentence. */
export function cronProblem(cron: string): string | null {
  try { parse(cron); return null; } catch (e) { return (e as Error).message; }
}

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** The commonest schedules as a person says them; null for any other, which is then shown as it is written. */
function plainly(cron: string): string | null {
  const [m, h, dom, mon, dow] = cron.trim().split(/\s+/) as [string, string, string, string, string];
  if (dom !== "*" || mon !== "*") return null;
  const every = (n: string, what: string): string => (n === "1" ? `every ${what}` : `every ${n} ${what}s`), step = /^(?:\*|\*\/([1-9]\d*))$/;
  if (h === "*" && dow === "*" && step.test(m)) return every(step.exec(m)![1] ?? "1", "minute");
  if (m === "0" && dow === "*" && /^\*\/\d+$/.test(h)) return every(h.slice(2), "hour");
  if (!/^\d+$/.test(m)) return null;
  const mm = m.padStart(2, "0");
  if (h === "*") return dow === "*" ? `every hour at :${mm}` : null;
  if (!/^\d+$/.test(h)) return null;
  const at = `at ${h.padStart(2, "0")}:${mm}`;
  if (dow === "*") return `every day ${at}`;
  if (dow === "1-5") return `every weekday ${at}`;
  return /^[0-7]$/.test(dow) ? `every ${DAYS[Number(dow) % 7]} ${at}` : null;
}

/** A time in words as the five fields: "every 30 minutes", "every hour", "every day at 02:00", "every weekday at 9:00", "every Monday at 09:00". Five fields are
 *  taken as they are; null for words this does not know. */
export function cronOf(words: string): string | null {
  const t = words.trim().toLowerCase().replace(/\s+/g, " ");
  if (cronProblem(t) === null) return t;
  const n = /^every (?:(\d+) )?(minute|hour)s?$/.exec(t), k = Number(n?.[1] ?? 1);
  if (n) {
    const max = n[2] === "minute" ? 60 : 24;
    if (k < 1 || k >= max || max % k !== 0) return null; // the fields start again at every full hour or day, so any other step would be uneven
    return n[2] === "minute" ? (k === 1 ? "* * * * *" : `*/${k} * * * *`) : k === 1 ? "0 * * * *" : `0 */${k} * * *`;
  }
  const at = /^every (day|weekday|[a-z]+day) at (\d{1,2}):(\d{2})$/.exec(t), day = DAYS.findIndex((d) => d.toLowerCase() === at?.[1]);
  if (!at || Number(at[2]) > 23 || Number(at[3]) > 59 || (day < 0 && at[1] !== "day" && at[1] !== "weekday")) return null;
  return `${Number(at[3])} ${Number(at[2])} * * ${at[1] === "day" ? "*" : at[1] === "weekday" ? "1-5" : day}`;
}

/** The schedule a sentence says, and the sentence without those words. null when it says none or two, or names a clock time or another day: nothing is guessed. */
export function whenOf(sentence: string): { cron: string; say: string; rest: string } | null {
  const days = DAYS.join("|"), found = [...sentence.matchAll(new RegExp(`(?<![\\w-])(?:every\\s+(day|weekday|week|hour|${days})|(daily|weekly|hourly))(?![\\w-])`, "gi"))];
  if (!found.length) return null;
  const read = (word: string): { cron: string; say: string } => {
    const w = word.toLowerCase(), day = DAYS.findIndex((d) => d.toLowerCase() === w);
    if (w === "day" || w === "daily") return { cron: "0 2 * * *", say: "Every day at 02:00" };
    if (w === "weekday") return { cron: "0 9 * * 1-5", say: "Every weekday at 09:00" };
    if (w === "hour" || w === "hourly") return { cron: "0 * * * *", say: "Every hour" };
    const d = day < 0 ? 1 : day;
    return { cron: `0 9 * * ${d}`, say: `Every ${DAYS[d]} at 09:00` };
  };
  const all = found.map((m) => read((m[1] ?? m[2])!));
  if (all.some((x) => x.cron !== all[0]!.cron)) return null;
  let rest = sentence;
  for (const m of [...found].reverse()) {
    const after = rest.slice(m.index + m[0].length);
    if (/^\s*,?\s*at\s+\d/i.test(after)) return null;
    rest = rest.slice(0, m.index) + after;
  }
  if (new RegExp(`\\b(?:${days})s?\\b|\\b(?:noon|midnight|weekends?)\\b|\\b\\d{1,2}(?::\\d{2}|\\s?[ap]m)\\b|\\bat\\s+\\d{1,2}\\s*(?:$|[,.;!?])`, "i").test(rest)) return null;
  rest = rest.replace(/[ \t]{2,}/g, " ").replace(/\s*,\s*(?=[.!?]|$)/g, "").replace(/\s+(?=[.!?](?:\s|$))/g, "").replace(/^[\s,:;.]+/, "").trim();
  return { ...all[0]!, rest };
}

export function scheduleTrigger(cron: string, zone: Zone): Trigger {
  let f: Fields | null = null;
  try { f = parse(cron); } catch { f = null; }
  const clock = zone === "utc" ? "UTC" : "this machine's clock";
  const describe = (): string => (f ? `${plainly(cron) ?? `on the schedule "${cron.trim()}"`} (${clock})` : `a schedule that cannot be read: "${cron.trim()}"`);
  return {
    kind: "schedule",
    describe,
    next(after: string): string | null {
      if (!f) return null;
      const t = Date.parse(after);
      if (Number.isNaN(t)) return null;
      const start = Math.floor(t / 60000) * 60000 + 60000;
      const s = new Date(start);
      const y0 = zone === "utc" ? s.getUTCFullYear() : s.getFullYear();
      const m0 = zone === "utc" ? s.getUTCMonth() : s.getMonth();
      const d0 = zone === "utc" ? s.getUTCDate() : s.getDate();
      // Day by day for up to 12 years: enough for any date that exists (a 29 February), and an impossible one (30 February) ends in null.
      for (let i = 0; i < 4400; i++) {
        const day = zone === "utc" ? new Date(Date.UTC(y0, m0, d0 + i)) : new Date(y0, m0, d0 + i);
        const y = zone === "utc" ? day.getUTCFullYear() : day.getFullYear();
        const mo = zone === "utc" ? day.getUTCMonth() : day.getMonth();
        const d = zone === "utc" ? day.getUTCDate() : day.getDate();
        const dow = zone === "utc" ? day.getUTCDay() : day.getDay();
        if (!f.months.has(mo + 1) || !f.doms.has(d) || !f.dows.has(dow)) continue;
        for (const h of f.hours) for (const mi of f.minutes) {
          if (zone === "utc") { const c = Date.UTC(y, mo, d, h, mi); if (c >= start) return iso(c); continue; }
          const c = new Date(y, mo, d, h, mi);
          // A local time the clock jumped over (02:30 on the day summer time starts) reads back as the same moment on the new clock, 03:30, and starts then.
          if (c.getDate() !== d) continue;
          if (c.getTime() >= start) return iso(c.getTime());
        }
      }
      return null;
    },
  };
}

/** The newest due time in (after, now]; missed is how many older ones lie in that span. No cap of its own. */
export function lastDue(t: Trigger, after: string, now: string): { due: string; missed: number } | null {
  if (!t.next) return null;
  const limit = Date.parse(now);
  let cur = after;
  let last: string | null = null;
  let count = 0;
  for (;;) {
    const n = t.next(cur);
    if (!n || Date.parse(n) > limit || n <= cur) break;
    last = n; count++; cur = n;
  }
  return last ? { due: last, missed: count - 1 } : null;
}

/** The time between the next two due times after `at`, in milliseconds. */
export function periodMs(t: Trigger, at: string): number | null {
  if (!t.next) return null;
  const a = t.next(at);
  const b = a ? t.next(a) : null;
  return a && b ? Date.parse(b) - Date.parse(a) : null;
}
