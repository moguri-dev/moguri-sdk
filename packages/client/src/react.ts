import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { MoguriClient } from "./index.ts";
import { LiveQuery, type LiveQueryState } from "./live-query.ts";

export const useMoguri = (client: MoguriClient) => useSyncExternalStore(client.subscribe, client.getState, client.getState);

/**
 * Follows `read` while `enabled`. `key` names what is read: a new key starts over, while a new `changed` value only asks for a
 * fresh read of the same thing and keeps showing the last answer. See {@link LiveQuery}.
 */
export function useLiveQuery<T>(client: MoguriClient, key: string, read: (signal: AbortSignal) => Promise<T>, { changed, enabled = true }: { changed?: string; enabled?: boolean } = {}): LiveQueryState<T> & { retry(): void } {
  const query = useMemo(() => new LiveQuery(read), [client, key]);
  const state = useSyncExternalStore(query.subscribe, query.getState, query.getState);
  useEffect(() => { if (!enabled) return; query.start(); return () => query.stop(); }, [query, enabled]);
  const seen = useRef({ query, changed });
  useEffect(() => {
    const previous = seen.current; seen.current = { query, changed };
    if (previous.query === query && previous.changed !== changed) query.changed();
  }, [query, changed]);
  return { ...state, retry: () => query.retry() };
}
