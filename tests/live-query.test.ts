import assert from "node:assert/strict";
import test from "node:test";
import { LiveQuery } from "../packages/sdk/src/index.ts";
import { waitFor } from "./fixture.ts";

const options = { minIntervalMs: 20, retryMs: 20, maxRetryMs: 40 };
function generatedSource() {
  const reads: (PromiseWithResolvers<string> & { signal: AbortSignal })[] = [];
  return { reads, read: (signal: AbortSignal) => { const next = { ...Promise.withResolvers<string>(), signal }; reads.push(next); return next.promise; } };
}

test("changes during a read share one follow-up and the last answer stays visible", async () => {
  const source = generatedSource(), query = new LiveQuery(source.read, options);
  query.start();
  try {
    assert.equal(query.getState().loading, true);
    for (let change = 0; change < 50; change++) query.changed();
    assert.equal(source.reads.length, 1, "a busy source never starts overlapping reads");
    source.reads[0]!.resolve("first");
    await waitFor(() => query.getState().value === "first");
    await waitFor(() => source.reads.length === 2);
    assert.equal(query.getState().value, "first"); assert.equal(query.getState().loading, true);
    source.reads[1]!.resolve("second");
    await waitFor(() => query.getState().value === "second");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(source.reads.length, 2, "nothing changed, so nothing is read");
  } finally { query.stop(); }
});

test("a failed read keeps the last answer with its time, says why and recovers by itself", async () => {
  const source = generatedSource(), query = new LiveQuery(source.read, options);
  query.start();
  try {
    source.reads[0]!.resolve("first"); await waitFor(() => query.getState().value);
    const loadedAt = query.getState().loadedAt;
    query.changed(); await waitFor(() => source.reads.length === 2);
    source.reads[1]!.reject(new Error("Generated failure."));
    await waitFor(() => query.getState().error);
    assert.deepEqual({ value: query.getState().value, loadedAt: query.getState().loadedAt, error: query.getState().error }, { value: "first", loadedAt, error: "Generated failure." });
    await waitFor(() => source.reads.length === 3);
    source.reads[2]!.resolve("third"); await waitFor(() => query.getState().value === "third");
    assert.equal(query.getState().error, null);
  } finally { query.stop(); }
});

test("stopping cancels the read without an error, and a read that never answers becomes a retryable failure", async () => {
  const source = generatedSource(), query = new LiveQuery(source.read, { ...options, timeoutMs: 60, retryMs: 60_000, maxRetryMs: 60_000 });
  query.start(); query.stop();
  assert.equal(source.reads[0]!.signal.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(query.getState(), { value: undefined, loadedAt: null, loading: false, error: null });
  query.start();
  try {
    await waitFor(() => query.getState().error);
    assert.equal(source.reads[1]!.signal.aborted, true); assert.equal(query.getState().loading, false);
    query.retry(); assert.equal(source.reads.length, 3, "Retry does not wait for the pause");
    source.reads[2]!.resolve("answer"); await waitFor(() => query.getState().value === "answer");
  } finally { query.stop(); }
});
