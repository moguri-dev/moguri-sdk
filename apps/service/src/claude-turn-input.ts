type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
/** How long Claude Code may take to start its own follow-up after its last background task ended. */
const FOLLOW_UP_MS = 10_000;
/** After this long with only background work left, Claude Code decides alone when to exit, as it does for a dev server. */
const BACKGROUND_MS = 30 * 60_000;

/**
 * Decides when Claude Code's input can close. Its permission answers arrive on that input, so closing it at the first `result` left every
 * tool call of a later turn refused: a background CI watcher ended, Claude Code woke to read the checks, and could not.
 * The input stays open while `background_tasks_changed` lists live work and until the follow-up that work triggers has its own result.
 */
export class ClaudeTurnInput {
  private tasks = 0;
  /** A background task ended and no model call has started since, so Claude Code still owes a follow-up turn. */
  private owed = false;
  private waiting = false;
  private timer?: ReturnType<typeof setTimeout>;
  private limit?: ReturnType<typeof setTimeout>;
  constructor(private readonly close: () => void, private readonly followUpMs = FOLLOW_UP_MS, private readonly backgroundMs = BACKGROUND_MS) {}
  handle(raw: unknown): void {
    if (!isObject(raw)) return;
    if (raw.type === "system" && raw.subtype === "background_tasks_changed") {
      const live = Array.isArray(raw.tasks) ? raw.tasks.filter((task) => isObject(task) && task.ambient !== true).length : 0;
      if (live < this.tasks) this.owed = true;
      this.tasks = live;
      if (this.waiting) this.settle();
    } else if (raw.type === "result") {
      this.waiting = true; this.settle();
    } else if (raw.type === "system" && raw.subtype === "init" ||
      raw.type === "stream_event" && raw.parent_tool_use_id == null && isObject(raw.event) && raw.event.type === "message_start") {
      this.waiting = this.owed = false; this.clear();
    }
  }
  clear(): void { clearTimeout(this.timer); clearTimeout(this.limit); this.timer = this.limit = undefined; }
  private settle(): void {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.owed) this.timer = setTimeout(() => { this.owed = false; this.settle(); }, this.followUpMs);
    else if (this.tasks) this.limit ??= setTimeout(() => this.close(), this.backgroundMs);
    else this.close();
  }
}
