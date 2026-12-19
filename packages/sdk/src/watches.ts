import { ClientError } from "../../client/src/index.ts";
import {
  clockHours, describeClock, formatDayTime, formatUpcoming, localTimeZone, parseTimer, watchActive, watchState, watchTitle, watchUrl,
  type ClockHours, type SessionWatch, type SlashResult, type StatusLabel, type WatchRequest,
} from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

/** What sessions wait for (D103): a PR's or commit's checks, a workflow run, a release or a time. The service owns each wait and resumes its session. */
export function createWatchesApi(sdk: MoguriSdk) {
  const all = () => sdk.getState().snapshot?.watches ?? [];
  const record = (id: string) => {
    const matches = all().filter((watch) => watch.id === id || id.length >= 4 && watch.id.startsWith(id));
    if (matches.length !== 1) throw new ClientError("watch_missing", "Give one wait's ID or unique prefix from /waits.");
    return matches[0]!;
  };
  return {
    /** Active waits first, oldest first, then recently ended ones. */
    list: (sessionId?: string) => all().filter((watch) => sessionId === undefined || watch.sessionId === sessionId),
    active: (sessionId?: string) => all().filter((watch) => watchActive(watch) && (sessionId === undefined || watch.sessionId === sessionId)),
    get: record,
    /** Anything left out of a checks, run or release request comes from the session: its PR, its branch and its repository. */
    create: (sessionId: string, request: WatchRequest) => sdk.command({ type: "watch.create", sessionId, request }),
    cancel: (id: string, expectedRevision?: number) => {
      const watch = record(id);
      return sdk.command({ type: "watch.cancel", sessionId: watch.sessionId, watchId: watch.id, expectedRevision: expectedRevision ?? watch.revision });
    },
  };
}
export type WatchesApi = ReturnType<typeof createWatchesApi>;

/** When a wait is due or gives up, in the reader's zone; empty once it ended. */
export function watchWhen(watch: SessionWatch, options: { hours?: ClockHours; timeZone?: string; now?: number } = {}): string {
  if (!watchActive(watch)) return "";
  return watch.target.kind === "timer" ? `due ${formatUpcoming(watch.target.at, options)}` : watch.deadline ? `gives up ${formatUpcoming(watch.deadline, options)}` : "";
}
/** The wait's state with its tone. Only a result GitHub reported as good is shown as completed. */
export function watchStatus(watch: SessionWatch): StatusLabel {
  const verdict = watch.result?.verdict, tone: StatusLabel["tone"] = watch.status === "cancelled" ? "stopped" : watch.status === "blocked" ? "failed" :
    verdict ? ["passed", "published", "due"].includes(verdict) ? "completed" : ["failed", "timed_out"].includes(verdict) ? "failed" : "partial" :
      watch.observation?.state === "unreadable" ? "attention" : watch.observation?.state === "running" ? "running" : "queued";
  return { label: watchState(watch), tone };
}
/** A readable list of waits, shared by the TUI and CLI. */
export function watchesSummary(watches: readonly SessionWatch[], options: { hours?: ClockHours; timeZone?: string; now?: number; sessionName?: (id: string) => string } = {}): string {
  if (!watches.length) return "Nothing is waiting. Use /waits checks, /waits run ID, /waits release [TAG] or /timer 2h NOTE.";
  return watches.map((watch) => {
    const when = watchWhen(watch, options), url = watchUrl(watch);
    return [`${watchTitle(watch.target)} [${watch.id.slice(0, 8)}] ${watchState(watch)}${when ? `, ${when}` : `, ended ${formatDayTime(watch.updatedAt, options)}`}`,
      ...(options.sessionName ? [`  chat ${options.sessionName(watch.sessionId)}`] : []), ...(watch.note ? [`  ${watch.note}`] : []), ...(url ? [`  ${url}`] : []),
      ...(watch.diagnostic ?? watch.observation?.diagnostic ? [`  ${watch.diagnostic ?? watch.observation!.diagnostic}`] : [])].join("\n");
  }).join("\n");
}
const usage = "Use /waits [list|checks [PR|SHA|URL] [NOTE]|run ID|URL [NOTE]|release [TAG|URL] [NOTE]|cancel ID].";
const hours = (sdk: MoguriSdk) => clockHours(sdk.getState().snapshot?.settings.values);
const registered = (sdk: MoguriSdk, id: string | undefined, fallback: string) => {
  const watch = sdk.watches.list().find((value) => value.id === id);
  return watch ? `${watchTitle(watch.target)}: ${watchWhen(watch, { hours: hours(sdk) }) || watchState(watch)}. This chat resumes with the result.` : fallback;
};
/** Shared `/waits` handling across desktop, TUI and CLI. */
export async function waitsSlash(sdk: MoguriSdk, sessionId: string, argument: string): Promise<SlashResult> {
  const [action = "list", ...words] = argument.trim().split(/\s+/).filter(Boolean);
  if (action === "list" && !words.length) return { kind: "text", text: watchesSummary(sdk.watches.list(sessionId), { hours: hours(sdk) }) };
  if (action === "cancel" && words.length === 1) {
    const watch = sdk.watches.get(words[0]!);
    await sdk.watches.cancel(watch.id);
    return { kind: "ok", message: `${watchTitle(watch.target)} was cancelled. Nothing will resume this chat for it.` };
  }
  const note = (from: number) => words.slice(from).length ? { note: words.slice(from).join(" ") } : {};
  const [target = ""] = words, url = target.startsWith("https://") ? { url: target } : null;
  let request: WatchRequest;
  if (action === "checks") {
    const pull = target.match(/^#?([1-9]\d{0,9})$/), named = url ?? (/^[a-f0-9]{40}$/.test(target) ? { sha: target } : pull ? { number: Number(pull[1]) } : null);
    request = { kind: "checks", ...named, ...note(named ? 1 : 0) };
  } else if (action === "run" && (url || /^[1-9]\d{0,15}$/.test(target))) request = { kind: "run", ...(url ?? { runId: Number(target) }), ...note(1) };
  else if (action === "release") request = { kind: "release", ...(url ?? (target ? { tag: target } : {})), ...note(1) };
  else throw new ClientError("watch_input", usage);
  const result = await sdk.watches.create(sessionId, request);
  return { kind: "ok", message: registered(sdk, result.id, "Waiting. This chat resumes with the result.") };
}
/** Shared `/timer TIME NOTE`: resumes this chat with the note at that local time. */
export async function timerSlash(sdk: MoguriSdk, sessionId: string, argument: string, timeZone = localTimeZone()): Promise<SlashResult> {
  const { when, rest } = parseTimer(argument, Date.now(), timeZone);
  const result = await sdk.watches.create(sessionId, { kind: "timer", ...when, timeZone, ...(rest ? { note: rest } : {}) });
  return { kind: "ok", message: registered(sdk, result.id, "Timer set. This chat resumes then.") };
}
/** Shared `/clock`: reads the local time, or picks the 12-hour or 24-hour clock for prompts and every client. */
export async function clockSlash(sdk: MoguriSdk, argument: string, timeZone = localTimeZone()): Promise<SlashResult> {
  const choice = argument.trim().toLowerCase(), settings = sdk.settings.get();
  if (!settings) throw new ClientError("settings_missing", "Connect to this profile's settings before using /clock.");
  if (!choice) return { kind: "text", text: `${describeClock({ at: new Date().toISOString(), timeZone, hours: clockHours(settings.values) })}. Change the clock with /clock 12h or /clock 24h.` };
  if (choice !== "12h" && choice !== "24h") throw new ClientError("clock_input", "Use /clock, /clock 12h or /clock 24h.");
  await sdk.settings.update({ ...settings.values, interactions: { ...settings.values.interactions, clock: choice } }, settings.revision);
  return { kind: "ok", message: `Times now use the ${choice === "12h" ? "12-hour" : "24-hour"} clock.` };
}
