import assert from "node:assert/strict";
import { test } from "node:test";
import { waitFor } from "./fixture.ts";
import { setupDecisions } from "./fixtures/decisions-api.ts";
import { decisionCapability } from "../apps/service/src/decision-policy.ts";
import { modelOutputExceeded } from "../apps/service/src/budgets.ts";
import { defaultLayaSettings, defaultSettings, parse, SettingsSchema, type BudgetEntry, type DecisionSettings, type Usage } from "../packages/sdk/src/index.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const REVISION = "a".repeat(40), INPUT_CAP = 65_536, HOLD = 1024;
const answers = { action: { type: "choice", choice: "allow", confidence: 0.98, probabilities: { allow: 0.98, deny: 0.01, askUser: 0.01 } } };
const read = { input_tokens: 700, output_tokens: 0, state_tokens: 5, state_tokens_dropped: 0, truncated: false, truncated_questions: [] };
interface Sent { url: string; authorization: string | null; body: { model?: string; max_len?: number } | null; headers: string[] }

async function setup(provider: "jev" | "laya", reply: (sent: Sent, signal: AbortSignal) => unknown, change: (settings: DecisionSettings) => void = () => undefined, options: { rate?: boolean; key?: boolean } = {}) {
  const sent: Sent[] = [], secrets = new Map<string, string>();
  const network: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers), request = { url: String(input), authorization: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null, headers: [...headers.keys()] };
    sent.push(request);
    const value = await reply(request, init!.signal!);
    return value instanceof Response ? value : Response.json(value);
  };
  const f = await setupDecisions({ primary: { platform: { decisions: { fetch: network, vault: {
    read: async (id) => secrets.get(id) ?? null, write: async (id, value) => { secrets.set(id, value); }, remove: async (id) => { secrets.delete(id); } } } } } });
  const values = structuredClone(f.sdk.settings.get()!.values);
  values.decisions = { ...values.decisions, provider, allowHosted: provider === "jev", ...(provider === "jev" ? { modelId: "jev-1.16.0" } : { laya: { ...defaultLayaSettings(), revision: REVISION, auth: true } }) };
  if (options.rate !== false) values.budgets.rates.push({ modelId: "jev-1.16.0", inputUsdPerMillion: 0.042, outputUsdPerMillion: 0, effectiveAt: new Date().toISOString().slice(0, 10), source: "user-estimate" });
  change(values.decisions);
  await f.sdk.settings.update(values, f.sdk.settings.get()!.revision);
  if (options.key !== false) await f.sdk.decisions.setKey(provider, "generated-key");
  await f.sdk.refresh();
  const entry = () => f.service.controller.snapshot().budgetEntries.find((entry) => entry.role === "decision");
  const record = () => f.service.controller.snapshot().decisions[0];
  return { ...f, sent, secrets, entry, record };
}
const jevReply = (extra: object = {}) => ({ model: "jev-1.16.0", answers, usage: { input_tokens: 700, output_tokens: 0 }, ...extra });
const layaReply = (sent: Sent, extra: object = {}) => sent.url.endsWith("/health") ? { status: "ok", revisions: { multilingual: REVISION } } : { model: "laya-rl-agent", answers, usage: read, routing: { model: "multilingual" }, ...extra };

test("Jev reviews an already allowed tool, holds its whole input first and charges what it reports", { timeout: ciTime(20000) }, async () => {
  let held: BudgetEntry | undefined;
  const f = await setup("jev", () => { held = structuredClone(f.entry()); return jevReply({ usage: { input_tokens: 700, output_tokens: 1500 } }); });
  try {
    await f.send("generated tool reviewed by Jev"); await f.terminal();
    assert.equal(f.session().status, "completed");
    assert.deepEqual([held?.status, held?.inputEstimate, held?.outputLimit, held?.reservedTokens, held?.outputEstimated, held?.reservedUsdMicros], ["reserved", INPUT_CAP, HOLD, INPUT_CAP + HOLD, true, Math.ceil(INPUT_CAP * 0.042)]);
    assert.deepEqual([f.record()?.status, f.record()?.modelId, f.record()?.cleanup], ["applied", "jev-1.16.0", "owned-worker-stopped"]);
    assert.deepEqual([f.entry()?.status, f.entry()?.reportedTokens, f.entry()?.outputTokens, f.entry()?.outputLimitViolation], ["settled", 2200, 1500, false], "output above the hold is charged and is not a broken limit");
    assert.deepEqual([f.sent.length, f.sent[0]?.url, f.sent[0]?.authorization, f.sent[0]?.body?.model, f.sent[0]?.headers.some((name) => name.startsWith("typesafe-"))],
      [1, "https://api.typesafe.ai/v1/systemone", "Bearer generated-key", "jev-1.16.0", false]);
    assert.equal(JSON.stringify(f.service.controller.events(0)).includes("generated-key"), false, "the key is in no event");
  } finally { await f.close(); }
});

test("Jev without a price, a key or a pinned version sends nothing and leaves the question to the user", { timeout: ciTime(40000) }, async () => {
  for (const [change, options, reason, holds] of [
    [undefined, { rate: false }, /price/, false], [(settings: DecisionSettings) => { settings.modelId = "jev-latest"; }, {}, /versioned/, false], [undefined, { key: false }, /TypeSafe key/, false],
  ] as const) {
    const f = await setup("jev", () => jevReply(), change, options);
    try {
      const status = (await f.sdk.decisions.providers()).find((entry) => entry.provider === "jev");
      assert.equal(status?.ready, false); assert.match(status!.reason, reason);
      await f.send("generated tool without usable Jev").catch(() => undefined);
      await waitFor(() => f.session().status !== "running");
      assert.deepEqual([f.sent.length, Boolean(f.entry())], [0, holds]);
    } finally { await f.close(); }
  }
});

test("a reply without usage, from another version or cut off by a stop keeps the whole hold and is never retried", { timeout: ciTime(60000) }, async () => {
  for (const reply of [() => jevReply({ usage: undefined }), () => jevReply({ model: "jev-1.17.0" }), () => new Response("busy", { status: 529 })]) {
    const f = await setup("jev", reply);
    try {
      await f.send("generated tool with unusable advice"); await waitFor(() => f.record()?.status === "partial");
      assert.deepEqual([f.entry()?.status, f.entry()?.reservedTokens, f.entry()?.reportedTokens, f.sent.length, Boolean(f.session().pendingApproval)], ["unknown", INPUT_CAP + HOLD, null, 1, true]);
    } finally { await f.close(); }
  }
  const f = await setup("jev", (_sent, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true })));
  try {
    await f.send("generated tool with stopped advice"); await waitFor(() => f.sent.length === 1);
    await f.sdk.decisions.stop(f.record()!.id); await waitFor(() => f.record()?.status === "partial");
    assert.deepEqual([f.entry()?.status, f.record()?.cancellation, f.sent.length], ["unknown", "unconfirmed", 1], "stopping the request does not prove the server stopped");
  } finally { await f.close(); }
});

test("a budget too small for the full hold stops the call before it is sent", { timeout: ciTime(20000) }, async () => {
  const f = await setup("jev", () => jevReply());
  try {
    await f.sdk.sessions.configure(f.sessionId, { ...f.session().controls, budget: { kind: "limited", tokens: 60_000, basis: "estimate" } });
    await f.send("generated tool under a small budget"); await waitFor(() => ["rejected", "partial"].includes(f.record()?.status ?? ""));
    assert.deepEqual([f.sent.length, f.entry()], [0, undefined]);
  } finally { await f.close(); }
});

test("Laya counts its window per question, uses its own thresholds and refuses shortened input or another revision", { timeout: ciTime(60000) }, async () => {
  const good = await setup("laya", (sent) => layaReply(sent));
  try {
    await good.send("generated tool reviewed by Laya"); await good.terminal();
    assert.deepEqual([good.record()?.status, good.record()?.modelId, good.entry()?.inputEstimate, good.entry()?.reportedTokens], ["applied", "laya/multilingual", 1024, 700]);
    assert.deepEqual(good.sent.map((sent) => [sent.url, sent.authorization]), [["http://127.0.0.1:8000/v1/systemone", "Bearer generated-key"], ["http://127.0.0.1:8000/health", "Bearer generated-key"]]);
    const listed = await good.sdk.decisions.providers(true), laya = listed.find((entry) => entry.provider === "laya");
    assert.deepEqual([laya?.selected, laya?.ready, laya?.qualified, laya?.keySaved, laya?.loaded], [true, true, false, true, { multilingual: REVISION }]);
    const shown = await good.sdk.slash(good.sessionId, "/decisions providers check");
    assert.ok(shown.kind === "text" && /\* Laya on your own server: ready\..*not been checked on real work yet\.\n {4}Loaded: multilingual a{40}/.test(shown.text) && /Jev by TypeSafe: not ready/.test(shown.text));
    const values = structuredClone(good.sdk.settings.get()!.values); values.decisions.laya!.baseUrl = "http://127.0.0.1:8001";
    await good.sdk.settings.update(values, good.sdk.settings.get()!.revision);
    assert.equal((await good.sdk.decisions.providers()).find((entry) => entry.provider === "laya")?.keySaved, false, "a key is not reused for another address");
  } finally { await good.close(); }
  for (const [extra, reason, change] of [
    [{ usage: { ...read, truncated: true, state_tokens_dropped: 40 } }, /shortened/, undefined], [{ routing: { model: "english" } }, /checkpoint/, undefined],
    [{}, /thresholds/, (settings: DecisionSettings) => { settings.minimumConfidence = 0; settings.minimumProbability = 0; settings.laya!.minimumConfidence = 0.99; }],
  ] as const) {
    const f = await setup("laya", (sent) => layaReply(sent, extra), change);
    try {
      await f.send("generated tool with unusable Laya advice"); await waitFor(() => ["partial", "rejected"].includes(f.record()?.status ?? ""));
      assert.match(f.record()!.diagnostic!, reason); assert.ok(f.session().pendingApproval);
    } finally { await f.close(); }
  }
});

test("saved Jev and chat model settings survive a switch to Laya, and older settings still load", () => {
  const settings = defaultSettings();
  assert.equal(settings.decisions.laya, undefined); assert.ok(parse(SettingsSchema, settings));
  const switched = { ...settings.decisions, enabled: true, provider: "laya" as const, modelId: "jev-1.16.0", minimumConfidence: 0.8, laya: { ...defaultLayaSettings(), revision: REVISION } };
  const parsed = parse(SettingsSchema, { ...settings, decisions: switched });
  assert.deepEqual([parsed.decisions.modelId, parsed.decisions.minimumConfidence], ["jev-1.16.0", 0.8]);
  assert.equal(decisionCapability(switched, [], "Local").settings.minimumConfidence, 0.95);
  for (const env of ["Remote", "Sandbox"] as const) assert.throws(() => decisionCapability(switched, [], env), { code: "decision_env" });
});

test("only an estimated output hold may be passed; an enforced output limit still counts as broken", () => {
  const usage = { quality: "provider-reported", totalTokens: 3000, outputTokens: 2000 } as Usage, entry = { outputLimit: 1024 } as BudgetEntry;
  assert.deepEqual([modelOutputExceeded(entry, usage), modelOutputExceeded({ ...entry, outputEstimated: true }, usage)], [true, false]);
});
