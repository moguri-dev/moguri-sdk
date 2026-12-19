import type { StoredEvent } from "../../../packages/protocol/src/index.ts";
import { FILE_WRITE_TOOLS } from "./dashboard-insights.ts";

/** Whether {@link dashboardOverview} reads this event. Everything else, such as streamed text and tool output, is skipped. */
export function dashboardEvent(event: StoredEvent): boolean {
  switch (event.event_type) {
    case "turn.started": case "turn.finished": case "session.created": case "workspace.saved": case "skill.loaded": case "skill.used": case "job.started": return true;
    case "tool.decided": return event.payload.actor === "user";
    case "question.answered": return event.payload.answer.actor === "user";
    case "tool.started": return FILE_WRITE_TOOLS.has(event.payload.call.name);
    case "tool.completed": return event.payload.isError === true;
    default: return false;
  }
}

/**
 * The part of one profile's history the dashboard needs, extended with each read instead of scanned again. History only grows
 * at its end or loses deleted events, so an unchanged last position proves the earlier selection still holds.
 */
export class DashboardHistory {
  private selected: StoredEvent[] = [];
  private length = 0;
  private first: string | undefined;
  private last: string | undefined;
  constructor(private readonly events: () => readonly StoredEvent[]) {}
  read(): StoredEvent[] {
    const events = this.events();
    const appended = this.length <= events.length && (!this.length || events[this.length - 1]?.id === this.last && events[0]?.id === this.first);
    if (!appended) { this.selected = []; this.length = 0; }
    for (let index = this.length; index < events.length; index++) if (dashboardEvent(events[index]!)) this.selected.push(events[index]!);
    this.length = events.length; this.first = events[0]?.id; this.last = events.at(-1)?.id;
    return this.selected;
  }
}
