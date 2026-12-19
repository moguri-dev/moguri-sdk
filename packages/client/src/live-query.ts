export interface LiveQueryState<T> {
  /** The last complete answer. It stays through later failures, so check `loadedAt` and `error` before calling it current. */
  value: T | undefined;
  /** When `value` arrived, in epoch milliseconds. */
  loadedAt: number | null;
  loading: boolean;
  error: string | null;
}
export interface LiveQueryOptions {
  /** Shortest pause between two reads, however often the source changes. */
  minIntervalMs?: number;
  /** How long one read may take before it counts as failed. */
  timeoutMs?: number;
  /** First pause before an automatic retry; it doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
}
/** After a read the next one waits at least this many times its duration, so a slow read can't keep the service busy. */
const REST_FACTOR = 4;

/**
 * One read that follows a changing source. At most one request runs at a time, changes that arrive meanwhile share one
 * follow-up, and the last answer stays available while a newer read runs or fails. Stopping is never reported as an error.
 */
export class LiveQuery<T> {
  private state: LiveQueryState<T> = { value: undefined, loadedAt: null, loading: true, error: null };
  private readonly listeners = new Set<() => void>();
  private active: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private again = false;
  private enabled = false;
  private failures = 0;
  private restUntil = 0;
  private readonly options: Required<LiveQueryOptions>;
  constructor(private readonly read: (signal: AbortSignal) => Promise<T>, options: LiveQueryOptions = {}) {
    this.options = { minIntervalMs: 2000, timeoutMs: 15_000, retryMs: 2000, maxRetryMs: 30_000, ...options };
  }
  getState = (): LiveQueryState<T> => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(change: Partial<LiveQueryState<T>>): void { this.state = { ...this.state, ...change }; for (const listener of this.listeners) listener(); }

  start(): void {
    if (this.enabled) return;
    this.enabled = true; this.failures = 0;
    void this.run();
  }
  /** Cancels the running read and keeps the last answer. */
  stop(): void {
    if (!this.enabled) return;
    this.enabled = false; this.again = false;
    clearTimeout(this.timer); this.timer = undefined;
    const active = this.active; this.active = undefined;
    active?.abort();
    this.update({ loading: false });
  }
  /** The source changed: read again, after the running read and the pause. */
  changed(): void {
    if (!this.enabled) return;
    if (this.active) this.again = true;
    else this.schedule(this.restUntil - performance.now());
  }
  /** Reads now, for an explicit retry. */
  retry(): void {
    if (!this.enabled || this.active) return;
    clearTimeout(this.timer); this.timer = undefined;
    void this.run();
  }
  private schedule(delay: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.run(); }, Math.max(0, delay));
  }
  private async run(): Promise<void> {
    const abort = new AbortController(), began = performance.now();
    this.active = abort; this.again = false;
    this.update({ loading: true });
    const deadline = setTimeout(() => abort.abort(new Error("This is taking too long.")), this.options.timeoutMs);
    const aborted = new Promise<never>((_resolve, reject) => abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true }));
    let pause: number;
    try {
      const value = await Promise.race([this.read(abort.signal), aborted]);
      if (this.active !== abort) return;
      this.failures = 0;
      pause = Math.max(this.options.minIntervalMs, (performance.now() - began) * REST_FACTOR);
      this.active = undefined;
      this.update({ value, loadedAt: Date.now(), loading: false, error: null });
    } catch (error) {
      if (this.active !== abort) return;
      pause = Math.min(this.options.retryMs * 2 ** this.failures++, this.options.maxRetryMs);
      this.active = undefined; this.again = true;
      this.update({ loading: false, error: error instanceof Error ? error.message : "This could not be loaded." });
    } finally { clearTimeout(deadline); }
    this.restUntil = performance.now() + pause;
    if (this.again && this.enabled) this.schedule(pause);
  }
}
