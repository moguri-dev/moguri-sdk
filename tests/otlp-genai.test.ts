import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { MoguriSdk, projectEvents, type StoredEvent } from "../packages/sdk/src/index.ts";
import { genAiModel } from "../apps/service/src/telemetry-export.ts";
import { otlpDisclosure, otlpPathPrefix } from "../packages/protocol/src/telemetry-export.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { catalogueModelId } from "./fixtures/generated-model.ts";
import { attributesOf, otlpCollector, signalRecords } from "./fixtures/otlp.ts";

test("disclosure 3 covers GenAI attributes, protobuf and a collector path prefix, and keeps older shapes unchanged", async () => {
  assert.deepEqual([otlpDisclosure({ logs: false, headers: [] }), otlpDisclosure({ logs: true, headers: [] }), otlpDisclosure({ logs: false, headers: [], genai: true }),
    otlpDisclosure({ logs: false, headers: [], encoding: "protobuf" }), otlpDisclosure({ logs: false, headers: [], endpoint: "https://collector.example.test/otlp" })], [1, 2, 3, 3, 3]);
  assert.equal(otlpPathPrefix("https://collector.example.test/otlp/"), "/otlp");
  const f = await setupFixture(), sdk = await new MoguriSdk(f.service.connection).ready(), receiver = await otlpCollector();
  try {
    const plain = (await sdk.telemetry.export.review({ enabled: true, endpoint: receiver.endpoint, samplingRatio: 1 })).review;
    assert.deepEqual([plain.genai, plain.encoding, plain.transport, plain.disclosureVersion], [false, "json", "otlp-http-json", 1]);
    const prefixed = (await sdk.telemetry.export.review({ enabled: true, endpoint: `${receiver.endpoint}/otlp/`, samplingRatio: 1 })).review;
    assert.deepEqual([prefixed.endpoint, prefixed.disclosureVersion], [`${receiver.endpoint}/otlp`, 3]);
    for (const endpoint of [`${receiver.endpoint}/otlp/v1/traces`, `${receiver.endpoint}/otlp?x=1`, `${receiver.endpoint}/a/b/c/d/e`]) {
      await assert.rejects(() => sdk.telemetry.export.review({ enabled: true, endpoint, samplingRatio: 1 }), /origin|endpoint|collector|OTLP/i);
    }
    const full = (await sdk.telemetry.export.review({ enabled: true, endpoint: receiver.endpoint, samplingRatio: 1, genai: true, encoding: "protobuf" })).review;
    assert.deepEqual([full.genai, full.encoding, full.transport, full.disclosureVersion], [true, "protobuf", "otlp-http-protobuf", 3]);
    await sdk.telemetry.export.apply(full);
    assert.deepEqual((await sdk.telemetry.export.status()).configuration,
      { enabled: true, endpoint: receiver.endpoint, samplingRatio: 1, logs: false, headers: [], genai: true, encoding: "protobuf", revision: 1, disclosureVersion: 3 });
  } finally { sdk.disconnect(); await f.close(); await receiver.close(); }
});

test("GenAI attributes mark only public catalogue models and never carry prompts, paths or the session id", async () => {
  assert.equal(genAiModel("github-copilot", "generated-private-deployment"), null);
  assert.equal(genAiModel("azure-openai", "gpt-4o"), null);
  const marker = "GENERATED_PRIVATE_GENAI_PROMPT", f = await setupFixture({ modelId: catalogueModelId, responseMode: "text", replyText: marker });
  const sdk = await new MoguriSdk(f.service.connection).ready(), receiver = await otlpCollector();
  try {
    await f.configure();
    await sdk.telemetry.export.apply((await sdk.telemetry.export.review({ enabled: true, endpoint: `${receiver.endpoint}/otlp`, samplingRatio: 1, genai: true })).review);
    await f.send(marker); await f.terminal();
    await waitFor(() => signalRecords(receiver.requests, "traces").some((span) => span.name === "moguri.model"), 4000);
    assert.ok(receiver.requests.every((request) => request.path.startsWith("/otlp/v1/")));
    const model = signalRecords(receiver.requests, "traces").find((span) => span.name === "moguri.model")!, attributes = attributesOf(model);
    assert.deepEqual([attributes["gen_ai.operation.name"], attributes["gen_ai.provider.name"], attributes["gen_ai.request.model"], attributes["gen_ai.agent.name"], attributes["agento11y.record"]],
      ["chat", "github_copilot", f.modelId, "moguri", "true"]);
    assert.match(String(attributes["gen_ai.conversation.id"]), /^[0-9a-f]{32}$/);
    const wire = receiver.requests.map((request) => request.text).join("\n");
    for (const forbidden of [marker, f.project, f.directory, f.sessionId, "generated-test-only"]) assert.equal(wire.includes(forbidden), false);
  } finally { sdk.disconnect(); await f.close(); await receiver.close(); }
});

test("protobuf encoding posts OTLP/HTTP protobuf and accepts an empty protobuf response", async () => {
  const f = await setupFixture({ modelId: catalogueModelId, responseMode: "text", replyText: "Generated protobuf reply." }), sdk = await new MoguriSdk(f.service.connection).ready(), receiver = await otlpCollector();
  try {
    await f.configure();
    await sdk.telemetry.export.apply((await sdk.telemetry.export.review({ enabled: true, endpoint: receiver.endpoint, samplingRatio: 1, genai: true, encoding: "protobuf" })).review);
    await f.send("Generated protobuf turn."); await f.terminal();
    await waitFor(() => receiver.requests.some((request) => request.path === "/v1/traces") && receiver.requests.some((request) => request.path === "/v1/metrics"), 4000);
    for (const request of receiver.requests) assert.equal(request.headers["content-type"], "application/x-protobuf");
    const traces = Buffer.concat(receiver.requests.filter((request) => request.path === "/v1/traces").map((request) => request.bytes));
    for (const expected of ["moguri.model", "agento11y.record", "gen_ai.request.model", f.modelId]) assert.ok(traces.includes(expected), expected);
    assert.equal(traces.includes(f.sessionId), false);
    await waitFor(async () => (await sdk.telemetry.export.status()).lastFailure === null, 2000);
  } finally { sdk.disconnect(); await f.close(); await receiver.close(); }
});

test("retained disclosure-3 configuration projects, while malformed disclosure 3 or GenAI fields under older disclosures are refused", () => {
  const base = { schema_version: 1 as const, timestamp: new Date().toISOString(), profile_id: "default", work_item_id: null, parent_event_id: null };
  const event = (configuration: Record<string, unknown>) => ({ ...base, seq: 1, id: randomUUID(), event_type: "telemetry.export_configured",
    payload: { configuration, actor: "user", reviewDigest: "a".repeat(64) } }) as unknown as StoredEvent;
  const valid = { enabled: true, endpoint: "https://collector.example.test/otlp", samplingRatio: 1, logs: false, headers: [], genai: true, encoding: "protobuf", revision: 1, disclosureVersion: 3 };
  assert.deepEqual(projectEvents([event(valid)]).telemetryExport, valid);
  for (const configuration of [{ ...valid, genai: undefined }, { ...valid, encoding: "xml" }, { ...valid, disclosureVersion: 2 }, { ...valid, genai: undefined, encoding: undefined, disclosureVersion: 1 },
    { enabled: true, endpoint: "https://collector.example.test", samplingRatio: 1, genai: false, revision: 1, disclosureVersion: 1 }]) {
    assert.throws(() => projectEvents([event(configuration)]), /telemetry|OTLP|projection|invalid/i);
  }
});
