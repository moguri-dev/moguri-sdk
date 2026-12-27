import { ClientError } from "../../client/src/index.ts";
import { describeInterruption, interruptedSessions, type Session } from "../../protocol/src/index.ts";
import { executeLimitSwitchCommand } from "./harness-accounts.ts";
import type { MoguriSdk } from "./index.ts";

const usage = "Use /interrupted list, continue ID, continue all, dismiss ID, always, ask, limits auto|ask, at-reset ID [off] or at-reset all. For another account or model at a usage limit: alternatives ID, then switch ID account|model VALUE.";
const sessionTitle = (session: Session) => session.titleSource === "factory" ? "New session" : session.title;
/** A readable list of chats a quit, restart, crash or usage limit interrupted, shared by the TUI and CLI. */
export function interruptedSummary(sessions: readonly Session[], always: boolean, afterLimit = true): string {
  const interrupted = interruptedSessions(sessions);
  if (!interrupted.length) return `No interrupted chats. After a restart Moguri ${always ? "continues them automatically" : "asks before continuing them"}.`;
  return [`${interrupted.length} interrupted chat${interrupted.length === 1 ? "" : "s"}:`,
    ...interrupted.map((session) => `${session.id.slice(0, 8)} ${sessionTitle(session)}: ${describeInterruption(session.interruption!, afterLimit)}`),
    "Use /interrupted continue ID, continue all, dismiss ID, or always to continue all automatically after future restarts.",
    ...(interrupted.some((session) => session.interruption!.limit) ? ["For a usage limit, continue ID tries now and dismiss ID stops the automatic continuation. at-reset ID [off] is one chat's own choice, at-reset all turns it on for every limited chat, and limits auto|ask sets the default for every chat. alternatives ID lists other accounts and models; switch ID account|model VALUE continues on the one you pick."] : [])].join("\n");
}
/** Shared `/interrupted` and `moguri interrupted` handling: list, continue ID|all, dismiss ID, always, ask, limits auto|ask, at-reset ID [off]|all. */
export async function executeInterruptedCommand(sdk: MoguriSdk, argument: string): Promise<string> {
  const [action = "list", target, ...rest] = argument.trim().split(/\s+/).filter(Boolean);
  const sessions = sdk.getState().snapshot?.sessions ?? [], settings = sdk.settings.get();
  const interactions = settings?.values.interactions;
  if (action === "alternatives" || action === "switch") return executeLimitSwitchCommand(sdk, action, target, rest);
  const off = action === "at-reset" && target !== "all" && rest.length === 1 && rest[0] === "off";
  if (rest.length && !off) throw new ClientError("interrupted_command", usage);
  if (action === "list" && !target) return interruptedSummary(sessions, interactions?.continueInterrupted === "always", interactions?.continueAfterLimit !== false);
  const restart = (action === "always" || action === "ask") && !target, limits = action === "limits" && (target === "auto" || target === "ask");
  if (restart || limits) {
    if (!settings) throw new ClientError("settings_unavailable", "Reconnect this profile before changing this setting.");
    await sdk.settings.update({ ...settings.values, interactions: { ...settings.values.interactions,
      ...(limits ? { continueAfterLimit: target === "auto" } : { continueInterrupted: action as "always" | "ask" }) } }, settings.revision);
    if (limits) return target === "auto" ? "Chats stopped by a usage limit continue automatically after it resets." : "Chats stopped by a usage limit wait for you to continue them.";
    return action === "always" ? "After a restart Moguri continues interrupted chats automatically." : "After a restart Moguri asks before continuing interrupted chats.";
  }
  if (action === "limits" || action === "at-reset" && !target) throw new ClientError("interrupted_command", usage);
  if (action === "at-reset" && target === "all") {
    const { changed, skipped } = await sdk.sessions.continueAllAtReset();
    return [`${changed.length} chat${changed.length === 1 ? "" : "s"} will now continue when the usage limit resets.`, ...skipped.map((entry) => `${entry.sessionId.slice(0, 8)}: ${entry.reason}`)].join("\n");
  }
  if (action === "continue" && target === "all") {
    const results = await sdk.sessions.continueAllInterrupted(), failed = results.filter((result) => result.error);
    return [`Continued ${results.length - failed.length} of ${results.length} interrupted chats.`, ...failed.map((result) => `${result.sessionId.slice(0, 8)}: ${result.error}`)].join("\n");
  }
  const matches = target ? interruptedSessions(sessions).filter((session) => session.id === target || session.id.startsWith(target)) : [];
  if (matches.length !== 1 || !["continue", "dismiss", "at-reset"].includes(action)) throw new ClientError("interrupted_command", "Give one interrupted chat ID or unique prefix from /interrupted, or use continue all.");
  const session = matches[0]!;
  if (action === "at-reset") {
    await sdk.sessions.setContinueAtReset(session.id, !off);
    return off ? `${sessionTitle(session)} waits for you after the limit resets.` : `${sessionTitle(session)} continues by itself when the usage limit resets.`;
  }
  if (action === "continue") { await sdk.sessions.continueInterrupted(session.id); return `Continued ${sessionTitle(session)}.`; }
  await sdk.sessions.dismissInterruption(session.id);
  return session.interruption!.limit ? `${sessionTitle(session)} will not continue by itself after the limit resets.` : `Dismissed the interruption in ${sessionTitle(session)}. Its held prompts stay held.`;
}
