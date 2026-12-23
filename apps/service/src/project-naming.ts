import type { QueueItem, StoredEvent } from "../../../packages/protocol/src/index.ts";

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Protocol 135 (D111): whether this text clearly names the project. A name that is also an ordinary word, such as "Docs", counts only when the
 * text marks it as a name: quoted, `@Docs`, `owner/docs`, or next to a word such as "project" or "repo".
 */
export function namesProject(text: string, name: string): boolean {
  const wanted = escaped(name.trim()), token = `(?<![A-Za-z0-9_-])${wanted}(?![A-Za-z0-9_-])`, noun = "(?:projects?|repo(?:sitor(?:y|ies))?s?|app|codebase)";
  if (!wanted) return false;
  if (!/^\p{L}+$/u.test(name.trim())) return new RegExp(token, "iu").test(text);
  return [`(["'\`“‘])${wanted}["'\`”’]`, `@${wanted}(?![A-Za-z0-9_-])`, `[A-Za-z0-9-]/${wanted}(?![A-Za-z0-9_/-])`, `${token}\\s+${noun}\\b`, `\\b${noun}\\s+(?:named\\s+|called\\s+)?${token}`]
    .some((pattern) => new RegExp(pattern, "iu").test(text));
}
/** The text of a queued item when the user typed it; work Moguri, an automation or another session queued is not the user's word. */
export function userItemText(item: QueueItem): string {
  if (item.singleChat) return item.singleChat.userText ?? "";
  return item.origin || item.automation || item.lifecycle || item.scheduledPromptId || item.mode ? "" : item.text;
}
/** What the user typed for this turn, including steers. */
export function userTurnText(events: readonly StoredEvent[], sessionId: string, turnId: string): string {
  return events.flatMap((event) => {
    if (event.session_id !== sessionId || event.event_type !== "turn.started" && event.event_type !== "queue.enqueued") return [];
    const { item } = event.payload;
    if (event.event_type === "turn.started" ? event.turn_id !== turnId : item.targetTurnId !== turnId) return [];
    const text = userItemText(item);
    return text ? [text] : [];
  }).join("\n");
}
