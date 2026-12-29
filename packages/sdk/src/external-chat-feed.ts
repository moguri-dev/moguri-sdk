import { joinExternalChat, type ExternalChat, type ExternalChatQuery } from "../../protocol/src/index.ts";

const REFRESH_MS = 3000, GAP_PAGES = 10;

/** Which page to read: the fields of an `external.chat` query without its session. */
export type ExternalChatPage = Omit<Extract<ExternalChatQuery, { type: "external.chat" }>, "type" | "id">;
export interface ExternalChatState { chat: ExternalChat | null; error: string; loading: boolean; loadingEarlier: boolean }

/** Turns that did not change keep their object, so only the turn that grows is drawn again. */
function keepTurns(shown: ExternalChat | null, next: ExternalChat): ExternalChat {
  if (!shown) return next;
  const before = new Map(shown.turns.map((turn) => [turn.id, turn]));
  return { ...next, turns: next.turns.map((turn) => { const old = before.get(turn.id); return old && JSON.stringify(old) === JSON.stringify(turn) ? old : turn; }) };
}

/** One external session's chat, read again while something shows it. A chat and its side panels share one feed, on a desktop or a phone. */
export class ExternalChatFeed {
  #state: ExternalChatState = { chat: null, error: "", loading: true, loadingEarlier: false };
  #listeners = new Set<() => void>();
  /** The newest page, whose start stays fixed while it grows, and everything loaded before it. */
  #tail: ExternalChat | null = null;
  #earlier: ExternalChat | null = null;
  #work: Promise<void> = Promise.resolve();
  #queued = false;
  #timer: ReturnType<typeof setInterval> | null = null;
  constructor(readonly id: string, private readonly read: (page: ExternalChatPage) => Promise<ExternalChat | null>) {}

  getState = (): ExternalChatState => this.#state;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (!this.#timer) {
      this.#timer = setInterval(() => { if (!globalThis.document?.hidden) void this.refresh(); }, REFRESH_MS);
      void this.refresh();
    }
    return () => {
      this.#listeners.delete(listener);
      if (!this.#listeners.size && this.#timer) { clearInterval(this.#timer); this.#timer = null; }
    };
  };
  refresh = (): Promise<void> => {
    if (this.#queued) return this.#work;
    this.#queued = true;
    return this.#run(async () => { this.#queued = false; await this.#readTail(); });
  };
  loadEarlier = (): Promise<void> => {
    if (this.#state.loadingEarlier) return this.#work;
    this.#set({ loadingEarlier: true });
    return this.#run(async () => {
      try {
        const first = this.#earlier ?? this.#tail;
        if (first?.nextBefore == null) return;
        const page = await this.read({ before: first.nextBefore });
        if (page) this.#earlier = this.#earlier ? joinExternalChat(page, this.#earlier) : page;
      } finally { this.#set({ loadingEarlier: false }); }
      this.#show();
    });
  };
  #run(action: () => Promise<void>): Promise<void> {
    this.#work = this.#work.then(action).then(() => { if (this.#state.error || this.#state.loading) this.#set({ error: "", loading: false }); }, (problem: unknown) => {
      const error = problem instanceof Error ? problem.message : "Claude Code's transcript could not be read.";
      if (error !== this.#state.error) console.error("External session transcript:", error);
      this.#set({ error, loading: false });
    });
    return this.#work;
  }
  async #readTail() {
    const tail = this.#tail, from = tail?.nextBefore ?? 0;
    const next = await this.read(tail ? { known: tail.version, from } : {});
    if (!next) return;
    const start = next.nextBefore ?? 0;
    // A transcript that got shorter is another file: what was loaded before it no longer belongs to it.
    if (tail && start < from) this.#earlier = null;
    // More arrived than one page holds: what lies between the two starts joins the earlier part.
    if (tail && start > from) {
      const gap = await this.#between(from, start);
      this.#earlier = gap && (this.#earlier ? joinExternalChat(this.#earlier, gap) : gap);
    }
    this.#tail = next; this.#show();
  }
  async #between(from: number, before: number): Promise<ExternalChat | null> {
    let joined: ExternalChat | null = null, start = before;
    for (let count = 0; count < GAP_PAGES && start > from; count++) {
      const page = await this.read({ before: start, from });
      if (!page || (page.nextBefore ?? 0) >= start) return null;
      joined = joined ? joinExternalChat(page, joined) : page; start = page.nextBefore ?? 0;
    }
    return start === from ? joined : null;
  }
  #show() {
    if (!this.#tail) return;
    this.#set({ chat: keepTurns(this.#state.chat, this.#earlier ? joinExternalChat(this.#earlier, this.#tail) : this.#tail) });
  }
  #set(change: Partial<ExternalChatState>) {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener();
  }
}
