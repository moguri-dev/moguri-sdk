import { MoguriError } from "../../../packages/protocol/src/index.ts";

export async function boundedBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (!response.body) throw new MoguriError("remote_response", "The remote service returned no response body.");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new MoguriError("remote_limit", "The remote response exceeded its bounded size limit.");
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally { await reader.cancel(); reader.releaseLock(); }
}
/**
 * Redirects are refused unless `followSameOrigin` is set; then at most one redirect within the same origin is followed (GitHub answers 301
 * for a renamed or transferred repository).
 */
export async function fetchJson(fetcher: typeof fetch, url: string, init: RequestInit, signal: AbortSignal, options: { followSameOrigin?: boolean } = {}): Promise<unknown> {
  let response = await fetcher(url, { ...init, signal, redirect: options.followSameOrigin ? "manual" : "error" });
  const location = options.followSameOrigin && [301, 302, 307, 308].includes(response.status) ? response.headers.get("location") : null;
  if (location) {
    await response.body?.cancel();
    const next = new URL(location, url);
    if (next.origin !== new URL(url).origin) throw new MoguriError("remote_redirect", "The configured service redirected to another origin. Nothing was followed or applied.", 502);
    response = await fetcher(next.href, { ...init, signal, redirect: "error" });
  }
  if (!response.ok) {
    await response.body?.cancel();
    const limited = response.status === 429 || response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0";
    throw new MoguriError("remote_failed", `The configured service returned HTTP ${response.status}${limited ? " (rate limited)" : ""}. Check access and rate limits; no result was applied.`, 502);
  }
  try { return JSON.parse((await boundedBody(response, 2 * 1024 * 1024, signal)).toString("utf8")); }
  catch (error) { if (error instanceof SyntaxError) throw new MoguriError("remote_format", "The configured service returned invalid JSON; no result was applied.", 502); throw error; }
}
/**
 * Limits how long each request may go without receiving anything, instead of how long it may take in total, so a large transfer over a
 * slow connection can finish. Only waiting on the network counts; time the caller spends between reads does not.
 */
export function stallLimitedFetch(fetcher: typeof fetch, limitMs: number, reason: () => Error): typeof fetch {
  return async (input, init) => {
    const stalled = new AbortController(), signal = init?.signal ? AbortSignal.any([init.signal, stalled.signal]) : stalled.signal;
    const within = async <T>(pending: Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { const error = reason(); stalled.abort(error); reject(error); }, limitMs); });
      try { return await Promise.race([pending, limit]); } finally { clearTimeout(timer); }
    };
    const response = await within(fetcher(input, { ...init, signal }));
    if (!response.body) return response;
    const reader = response.body.getReader();
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) { const { value, done } = await within(reader.read()); if (done) controller.close(); else controller.enqueue(value); },
      async cancel(cause) { await reader.cancel(cause); },
    }, { highWaterMark: 0 }), { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
