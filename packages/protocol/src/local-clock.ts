import { Type, type Static } from "typebox";
import { MoguriError } from "./core.ts";
import { scheduleLocalTime } from "./scheduled-prompts.ts";

/** How times are written in prompts and shown in every client. Absent means "12h". */
export const ClockHoursSchema = Type.Union([Type.Literal("12h"), Type.Literal("24h")]);
export type ClockHours = Static<typeof ClockHoursSchema>;
export const clockHours = (settings: { interactions: { clock?: ClockHours } } | null | undefined): ClockHours => settings?.interactions.clock ?? "12h";

/** The local clock a prompt was sent under. Retained with the prompt, so rebuilding its context always gives the same text. */
export const PromptClockSchema = Type.Object({
  at: Type.String({ minLength: 20, maxLength: 32 }), timeZone: Type.String({ minLength: 1, maxLength: 128 }), hours: ClockHoursSchema,
}, { additionalProperties: false });
export type PromptClock = Static<typeof PromptClockSchema>;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
interface TimeOptions { hours?: ClockHours; timeZone?: string }
/** This device's time zone. */
export const localTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
function parts(at: number, options: TimeOptions) {
  const local = scheduleLocalTime(at, options.timeZone ?? localTimeZone());
  const date = new Date(`${local.localTime}:00Z`), hour = date.getUTCHours(), minute = String(date.getUTCMinutes()).padStart(2, "0");
  return { day: `${DAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`, year: date.getUTCFullYear(), offsetMinutes: local.offsetMinutes,
    time: options.hours === "24h" ? `${String(hour).padStart(2, "0")}:${minute}` : `${hour % 12 || 12}:${minute} ${hour < 12 ? "AM" : "PM"}` };
}
const instant = (value: number | string | Date) => value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
/** "11:52 AM" or "11:52". An unreadable time gives an empty string. */
export function formatClock(value: number | string | Date, options: TimeOptions = {}): string {
  const at = instant(value);
  return Number.isFinite(at) ? parts(at, options).time : "";
}
/** "Fri 18 Dec 11:52 AM", with the year when it is not this one. */
export function formatDayTime(value: number | string | Date, options: TimeOptions & { now?: number } = {}): string {
  const at = instant(value);
  if (!Number.isFinite(at)) return "";
  const local = parts(at, options);
  return `${local.day} ${local.year === parts(options.now ?? Date.now(), options).year ? "" : `${local.year} `}${local.time}`;
}
/** A chat message's time: only the clock while it is recent, and the day as well once it is more than 24 hours old. */
export function formatMessageTime(value: number | string | Date, options: TimeOptions & { now?: number } = {}): string {
  const at = instant(value), now = options.now ?? Date.now();
  return Number.isFinite(at) && Math.abs(now - at) > 24 * 3_600_000 ? formatDayTime(at, { ...options, now }) : formatClock(at, options);
}
/** A future time, such as a timer's: the clock today, "tomorrow" for the next calendar day, and the day otherwise. */
export function formatUpcoming(value: number | string | Date, options: TimeOptions & { now?: number } = {}): string {
  const at = instant(value), now = options.now ?? Date.now();
  if (!Number.isFinite(at)) return "";
  const zone = options.timeZone ?? localTimeZone(), day = (time: number) => Date.parse(`${scheduleLocalTime(time, zone).localTime.slice(0, 10)}T00:00:00Z`) / 86_400_000;
  const ahead = day(at) - day(now);
  return ahead === 0 ? `today ${formatClock(at, options)}` : ahead === 1 ? `tomorrow ${formatClock(at, options)}` : formatDayTime(at, { ...options, now });
}
export function formatUtcOffset(minutes: number): string {
  const size = Math.abs(minutes), rest = size % 60;
  return `UTC${minutes < 0 ? "-" : "+"}${Math.floor(size / 60)}${rest ? `:${String(rest).padStart(2, "0")}` : ""}`;
}
/** "Sat 19 Dec 2026 11:52 AM, Europe/Rome (UTC+1)": the local date, time and zone a model reads. */
export function describeClock(clock: PromptClock): string {
  const at = Date.parse(clock.at), local = parts(at, clock);
  return `${local.day} ${local.year} ${local.time}, ${clock.timeZone} (${formatUtcOffset(local.offsetMinutes)})`;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const UNITS: Record<string, number> = { m: 1, min: 1, mins: 1, minute: 1, minutes: 1, h: 60, hr: 60, hrs: 60, hour: 60, hours: 60, d: 1440, day: 1440, days: 1440 };
const pad = (value: number) => String(value).padStart(2, "0");
export type TimerWhen = { delayMinutes: number } | { at: string };
/**
 * Reads the start of "2h check the deploy", "in 90 minutes ...", "tomorrow at 9 ...", "fri 18:30 ..." or "2026-12-20 09:00 ..." and returns
 * when that is in `timeZone` plus the words that follow. A bare clock time means its next occurrence.
 */
export function parseTimer(input: string, now: number, timeZone: string): { when: TimerWhen; rest: string } {
  const text = input.trim(), fail = (): never => {
    throw new MoguriError("timer_time", "Give a time such as 2h, 90m, tomorrow 9:00, fri 18:30 or 2026-12-20 09:00. Nothing was scheduled.");
  };
  const delay = text.match(/^(?:in\s+)?(\d{1,6})\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d)\b(?:\s*(\d{1,2})\s*(minutes?|mins?|m)\b)?/i);
  if (delay) {
    const minutes = Number(delay[1]) * UNITS[delay[2]!.toLowerCase()]! + Number(delay[3] ?? 0);
    if (minutes < 1) fail();
    return { when: { delayMinutes: minutes }, rest: text.slice(delay[0].length).trim() };
  }
  const match = text.match(/^(?:(\d{4}-\d{2}-\d{2})[T\s]\s*|(today|tomorrow|(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*)\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?=\s|$)/i);
  if (!match || !match[1] && !match[2] && !match[4] && !match[5]) return fail();
  let hour = Number(match[3]);
  const minute = Number(match[4] ?? 0), half = match[5]?.toLowerCase(), today = scheduleLocalTime(now, timeZone).localTime;
  if (minute > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) fail();
  if (half) hour = hour % 12 + (half === "pm" ? 12 : 0);
  const clock = `${pad(hour)}:${pad(minute)}`, word = match[2]?.toLowerCase();
  const start = Date.parse(`${today.slice(0, 10)}T00:00:00Z`);
  let days = 0;
  if (word === "tomorrow") days = 1;
  else if (word && word !== "today") {
    const weekday = WEEKDAYS.findIndex((name) => name.startsWith(word));
    if (weekday < 0) fail();
    days = (weekday - new Date(start).getUTCDay() + 7) % 7;
    if (!days && clock <= today.slice(11)) days = 7;
  } else if (!word && !match[1] && clock <= today.slice(11)) days = 1;
  const date = match[1] ?? new Date(start + days * 86_400_000).toISOString().slice(0, 10);
  return { when: { at: `${date}T${clock}` }, rest: text.slice(match[0].length).trim() };
}
