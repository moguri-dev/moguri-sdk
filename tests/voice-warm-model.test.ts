import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { LocalDictation, NEMOTRON_MODEL } from "../apps/service/src/voice.ts";
import { defaultSettings } from "../packages/sdk/src/index.ts";
import { ciTime } from "./fixtures/time-scale.ts";

/** The fake recognizer appends one line per process start, so the count shows how often the model was loaded. */
async function recognizer(args: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-warm-speech-")), starts = join(directory, "starts");
  await mkdir(join(directory, "speech-models"));
  const bytes = Buffer.from("Generated recognizer model, not real speech weights.");
  const model = { ...NEMOTRON_MODEL, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  await writeFile(join(directory, "speech-models", model.filename), bytes);
  const dictation = new LocalDictation(directory, { executable: process.execPath, model,
    prefixArgs: [resolve("tests/fixtures/fake-speech.mjs"), "--starts-log", starts, ...args] });
  return { dictation, voice: defaultSettings().voice, starts: async () => (await readFile(starts, "utf8").catch(() => "")).split("\n").filter(Boolean).length,
    close: async () => { await dictation.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("a dictation without words or cancelled by the user leaves the model loaded for the next one", { timeout: ciTime(20_000) }, async () => {
  const fixture = await recognizer(["--empty-transcript"]);
  try {
    const silent = await fixture.dictation.stream("generated-silent", fixture.voice, new AbortController().signal, () => {});
    await silent.append(new Uint8Array(6400));
    await assert.rejects(() => silent.finish(), { code: "speech_empty" });
    await silent.cancel();
    const abort = new AbortController(), cancelled = await fixture.dictation.stream("generated-cancelled", fixture.voice, abort.signal, () => {});
    abort.abort(); await cancelled.cancel();
    assert.equal((await fixture.dictation.status(fixture.voice)).prepared, true);
    const next = await fixture.dictation.stream("generated-next", fixture.voice, new AbortController().signal, () => {});
    await next.cancel();
    assert.equal(await fixture.starts(), 1);
  } finally { await fixture.close(); }
});

test("a capture cancelled during a cold load returns at once and the same load serves the next capture", { timeout: ciTime(20_000) }, async () => {
  const fixture = await recognizer(["--listener-delay", "1500"]);
  try {
    const abort = new AbortController(), first = fixture.dictation.stream("generated-first", fixture.voice, abort.signal, () => {});
    setTimeout(() => abort.abort(), 200);
    const started = performance.now();
    await assert.rejects(first, { name: "AbortError" });
    assert.ok(performance.now() - started < 1200, "cancelling must not wait for the model");
    const next = await fixture.dictation.stream("generated-next", fixture.voice, new AbortController().signal, () => {});
    await next.append(new Uint8Array(6400));
    assert.equal((await next.finish()).text, "Generated local dictation.");
    assert.equal(await fixture.starts(), 1);
  } finally { await fixture.close(); }
});

test("cancelling an unneeded preparation stops its load, and closing during a load leaves no recognizer", { timeout: ciTime(20_000) }, async () => {
  const fixture = await recognizer(["--listener-delay", "5000"]);
  try {
    const abort = new AbortController(), preparing = fixture.dictation.prepare(fixture.voice, abort.signal);
    setTimeout(() => abort.abort(), 300);
    await assert.rejects(preparing, { name: "AbortError" });
    assert.equal((await fixture.dictation.status(fixture.voice)).prepared, false);
    const again = assert.rejects(fixture.dictation.prepare(fixture.voice, new AbortController().signal), { name: "AbortError" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await fixture.dictation.close(); await again;
    assert.equal((await fixture.dictation.status(fixture.voice)).prepared, false);
  } finally { await fixture.close(); }
});
