import test from "node:test";
import assert from "node:assert/strict";
import { clockHours, describeClock, formatClock, formatDayTime, formatMessageTime, formatUpcoming, parseTimer } from "../packages/protocol/src/local-clock.ts";

const rome = { timeZone: "Europe/Rome" }, now = Date.parse("2026-12-19T18:00:00Z");
test("Message times show the clock while recent and the day after 24 hours, in either clock", () => {
  assert.equal(formatMessageTime("2026-12-19T10:52:00Z", { ...rome, now }), "11:52 AM");
  assert.equal(formatMessageTime("2026-12-18T10:52:00Z", { ...rome, now }), "Fri 18 Dec 11:52 AM");
  assert.equal(formatMessageTime("2026-12-18T18:00:00Z", { ...rome, now }), "7:00 PM", "exactly 24 hours is still recent");
  assert.equal(formatMessageTime("2026-12-18T10:52:00Z", { ...rome, now, hours: "24h" }), "Fri 18 Dec 11:52");
  assert.equal(formatMessageTime("2025-12-18T10:52:00Z", { ...rome, now }), "Thu 18 Dec 2025 11:52 AM");
  assert.equal(formatMessageTime("not a time", { ...rome, now }), "");
  assert.deepEqual(["2026-12-18T23:05:00Z", "2026-12-19T11:05:00Z"].map((at) => [formatClock(at, rome), formatClock(at, { ...rome, hours: "24h" })]),
    [["12:05 AM", "00:05"], ["12:05 PM", "12:05"]]);
  assert.equal(formatDayTime("2027-01-02T08:00:00Z", { ...rome, now }), "Sat 2 Jan 2027 9:00 AM");
  assert.deepEqual(["2026-12-19T20:00:00Z", "2026-12-19T23:30:00Z", "2026-12-21T08:00:00Z"].map((at) => formatUpcoming(at, { ...rome, now })),
    ["today 9:00 PM", "tomorrow 12:30 AM", "Mon 21 Dec 9:00 AM"]);
});
test("The model's clock line carries date, zone and the offset of that instant", () => {
  assert.equal(describeClock({ at: "2026-12-19T10:52:30Z", timeZone: "Europe/Rome", hours: "12h" }), "Sat 19 Dec 2026 11:52 AM, Europe/Rome (UTC+1)");
  assert.equal(describeClock({ at: "2026-07-19T10:52:30Z", timeZone: "Europe/Rome", hours: "24h" }), "Sun 19 Jul 2026 12:52, Europe/Rome (UTC+2)");
  assert.equal(describeClock({ at: "2026-07-19T10:52:30Z", timeZone: "America/St_Johns", hours: "24h" }), "Sun 19 Jul 2026 08:22, America/St_Johns (UTC-2:30)");
  assert.equal(clockHours({ interactions: {} }), "12h"); assert.equal(clockHours({ interactions: { clock: "24h" } }), "24h");
});
test("Timer words become a delay or a local time and keep the note", () => {
  const read = (text: string) => parseTimer(text, now, "Europe/Rome");
  assert.deepEqual(read("2h check the deploy"), { when: { delayMinutes: 120 }, rest: "check the deploy" });
  assert.deepEqual(read("in 1 hour 30 minutes"), { when: { delayMinutes: 90 }, rest: "" });
  assert.deepEqual(read("1d"), { when: { delayMinutes: 1440 }, rest: "" });
  assert.deepEqual(read("tomorrow at 9 post the notes"), { when: { at: "2026-12-20T09:00" }, rest: "post the notes" });
  assert.deepEqual(read("tomorrow 12am"), { when: { at: "2026-12-20T00:00" }, rest: "" });
  assert.deepEqual(read("18:30"), { when: { at: "2026-12-20T18:30" }, rest: "" }, "19:00 local already passed 18:30");
  assert.deepEqual(read("9pm x"), { when: { at: "2026-12-19T21:00" }, rest: "x" });
  assert.deepEqual(read("sat 18:30"), { when: { at: "2026-12-26T18:30" }, rest: "" });
  assert.deepEqual(read("monday 9:15"), { when: { at: "2026-12-21T09:15" }, rest: "" });
  assert.deepEqual(read("2026-12-24 08:05 gifts"), { when: { at: "2026-12-24T08:05" }, rest: "gifts" });
  for (const bad of ["", "later", "0m", "9", "25:00", "13pm", "9:75", "montag 9:00"]) assert.throws(() => read(bad), /Give a time such as/);
});
