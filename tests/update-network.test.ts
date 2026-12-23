import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stallLimitedFetch } from "../apps/service/src/network.ts";
import { startService } from "../apps/service/src/server.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import type { UpdateProgress } from "../packages/protocol/src/application-updates.ts";
import { generatedApplication, generatedUpdateFeed } from "./fixtures/updates.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { macOnly } from "./fixtures/mac-only.ts";

const STALL_MS = 250, stalled = () => new Error("Generated stall.");
/** Sends `chunks` pieces with `gap` ms between them, then ends or, with `hang`, never sends again. */
const trickle = (bytes: Uint8Array, chunks: number, gap: number, hang = false) => {
  const size = Math.ceil(bytes.length / chunks); let at = 0;
  return new ReadableStream<Uint8Array>({ async pull(controller) {
    if (at >= bytes.length) { if (hang) await new Promise(() => undefined); controller.close(); return; }
    await delay(gap); controller.enqueue(bytes.subarray(at, at += size));
  } });
};

test("a download that keeps arriving outlasts the stall limit, and one that goes quiet fails with the stall reason", async () => {
  const bytes = new Uint8Array(1000).fill(7);
  const slow = await stallLimitedFetch(async () => new Response(trickle(bytes, 10, 50)), STALL_MS, stalled)("https://example.invalid/slow");
  const began = Date.now(); assert.deepEqual(new Uint8Array(await slow.arrayBuffer()), bytes);
  assert.ok(Date.now() - began > STALL_MS, "the whole download took longer than the stall limit");

  let aborted = false;
  const quiet = await stallLimitedFetch(async (_input, init) => { init!.signal!.addEventListener("abort", () => { aborted = true; }); return new Response(trickle(bytes, 2, 1, true)); }, STALL_MS, stalled)("https://example.invalid/quiet");
  await assert.rejects(() => quiet.arrayBuffer(), /Generated stall/); assert.equal(aborted, true, "the connection is closed");
  await assert.rejects(() => stallLimitedFetch(() => new Promise(() => undefined), STALL_MS, stalled)("https://example.invalid/silent"), /Generated stall/);
});

test("time spent on local work between reads never counts as a stall, and cancelling still stops the request", async () => {
  const response = await stallLimitedFetch(async () => new Response(trickle(new Uint8Array(10), 2, 1)), STALL_MS, stalled)("https://example.invalid/busy");
  const reader = response.body!.getReader(); await reader.read(); await delay(STALL_MS * 2);
  assert.equal((await reader.read()).done, false); assert.equal((await reader.read()).done, true);

  const cancel = new AbortController(), pending = stallLimitedFetch((_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))), 60_000, stalled)("https://example.invalid/cancel", { signal: cancel.signal });
  cancel.abort(new Error("Generated cancel.")); await assert.rejects(() => pending, /Generated cancel/);
});

/** A service whose installed app can be patched; `answer` may replace the release host's answer to each byte-range request. */
async function patchUpdate(answer: (attempt: number, response: Response, progress: UpdateProgress | undefined) => Response | Promise<Response>) {
  const fixture = await setupFixture(); await fixture.service.close();
  const installed = await generatedApplication(join(fixture.directory, "installed"), "0.31.0-alpha.1"), release = await generatedApplication(join(fixture.directory, "release"), "0.31.0-alpha.2");
  const feed = generatedUpdateFeed(release), ranges: { link: string; range: string }[] = []; let links = 0, full = 0, offline = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/assets/202") && offline) { offline = false; throw new TypeError("fetch failed"); }
    if (url.endsWith("/assets/202")) return new Response(null, { status: 302, headers: { Location: `https://release-assets.githubusercontent.com/generated/update.zip?link=${++links}` } });
    const response = await feed.fetcher(input, init);
    if (!url.startsWith("https://release-assets.githubusercontent.com/")) return response;
    if (response.status !== 206) { full++; return response; }
    ranges.push({ link: new URL(url).searchParams.get("link")!, range: new Headers(init?.headers).get("Range")! });
    offline = ranges.length === 1;
    return answer(ranges.length, response, service.application.updates.status().progress);
  };
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.31.0-alpha.1", arch: "arm64", installationRoot: installed.root, homebrewPrefixes: [], stallMs: STALL_MS, fetch: fetcher, quarantine: async () => {},
      vault: { read: async () => null, write: async () => {}, remove: async () => {} } } });
  const sdk = await new MoguriSdk(service.connection).ready();
  try {
    const { id } = await sdk.application.updates.check(false, "generated-patch-update");
    const update = await waitFor(() => { const value = service.application.updates.read(id!); return ["ready", "failed", "partial"].includes(value.status) ? value : null; });
    return { update, ranges, full };
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
}

test("a patch resumes after a dropped connection and an expired link instead of downloading the whole archive", macOnly("updates replace a packaged macOS app"), async () => {
  const progress: (UpdateProgress | undefined)[] = [];
  const { update, ranges, full } = await patchUpdate(async (attempt, response, current) => {
    progress.push(current);
    if (attempt === 1) {
      const bytes = new Uint8Array(await response.arrayBuffer()); let sent = false;
      return new Response(new ReadableStream({ pull(controller) { if (sent) controller.error(new TypeError("terminated")); else { sent = true; controller.enqueue(bytes.subarray(0, 100)); } } }), { status: 206 });
    }
    return attempt === 2 ? new Response(null, { status: 403 }) : response;
  });
  assert.equal(update.status, "ready", update.diagnostic ?? ""); assert.equal(full, 0);
  const start = (index: number) => Number(/bytes=(\d+)-/.exec(ranges[index]!.range)![1]);
  assert.equal(start(1), start(0) + 100, "received bytes are not fetched again"); assert.equal(start(2), start(1));
  assert.deepEqual(ranges.slice(0, 3).map((entry) => entry.link), ["1", "2", "3"], "each retry asks for a fresh link, even when the first try for one fails");
  assert.deepEqual([progress[0]?.phase, progress[0]?.totalBytes], ["patching", 0], "reading the index never shows 0% of the whole archive");
});

test("a patch whose connection stays quiet fails with the next step instead of starting a larger download", macOnly("updates replace a packaged macOS app"), async () => {
  const { update, full } = await patchUpdate(() => new Promise<Response>(() => undefined));
  assert.equal(update.status, "failed"); assert.match(update.diagnostic!, /GitHub stopped sending.*check your connection/i); assert.equal(full, 0);
});
