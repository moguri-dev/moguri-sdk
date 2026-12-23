import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import {
  defaultModelPreferences, GLOBAL_PROFILE_ID, modelsForEnv, PHONE_COMMAND_TYPES, PHONE_SESSION_COMMAND_TYPES, phoneControlsViolation, phoneOverridesViolation, phoneQueryViolation,
  phoneScopeViolation, phoneSlashViolation, type Attachment, type Controls, type Snapshot,
} from "../packages/protocol/src/index.ts";
import { isAskMoguriSession, MoguriSdk, PROTOCOL_VERSION } from "../packages/sdk/src/index.ts";
import { EventStore, singleChatSchemaMarker, protocol137SchemaMarkers } from "../apps/service/src/store.ts";
import { globalEvents, setupFixture, waitFor } from "./fixture.ts";
import { generatedDocx } from "./fixtures/documents.ts";
import { call, command, enable, errorCode, pair, query } from "./fixtures/phone.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const options = { timeout: ciTime(60_000) };
const base64 = (value: string | Buffer) => Buffer.from(value).toString("base64");
const refusal = async (response: Response) => [response.status, await errorCode(response)];
const scope = [403, "phone_scope"];
const source = (attachment?: Attachment) => attachment && "source" in attachment ? attachment.source : undefined;

test("a phone's session options, Ask Moguri and content attachments are allowed field by field", () => {
  const send = (value: { type: string } & Record<string, unknown>) => phoneScopeViolation(value) === null;
  assert.deepEqual(PHONE_SESSION_COMMAND_TYPES.filter((type) => !PHONE_COMMAND_TYPES.includes(type)), []);
  assert.equal(phoneOverridesViolation({ env: "Sandbox", modelId: "generated", modelOptions: { thinkingEffort: "high", contextWindow: 8192 }, preferredThinkingEffort: "high",
    budget: { kind: "limited", usd: 2, basis: "estimate" }, kupoMode: "balanced" }), null);
  for (const overrides of [{ autonomy: "Autopilot" }, { automaticApprovals: true }, { verbosity: "minimal" }, { modelOptions: { thinkingEffort: "high", temperature: 1 } },
    { modelOptions: "high" }, { modelId: "generated", title: "x" }, null, [], "kupo"]) assert.ok(phoneOverridesViolation(overrides), JSON.stringify(overrides));
  assert.ok(send({ type: "session.create", projectId: "p", overrides: { modelId: "generated", modelOptions: { thinkingEffort: "low" } } }));
  assert.ok(send({ type: "session.create", projectId: null, overrides: { env: "Local", budget: { kind: "unlimited" } } }));
  assert.ok(send({ type: "session.create", projectId: null, reference: "moguri" }));
  assert.ok(send({ type: "session.create", projectId: null, reference: "moguri", overrides: { modelId: "generated" } }));
  const current: Controls = { env: "Local", modelId: null, autonomy: "Guided", automaticApprovals: false, budget: { kind: "unlimited" }, verbosity: "minimal" };
  assert.equal(phoneControlsViolation(current, { ...current, env: "Sandbox", modelId: "generated", modelOptions: { thinkingEffort: "high" }, budget: { kind: "limited", tokens: 1000, basis: "estimate" }, kupoMode: "fast" }), null);
  const { verbosity: _verbosity, ...quiet } = current, { automaticApprovals: _approvals, ...unmarked } = current;
  for (const controls of [{ ...current, autonomy: "Autopilot Max" }, { ...current, automaticApprovals: true }, unmarked, { ...current, verbosity: "detailed" }, quiet,
    { ...current, title: "x" }, { ...current, modelOptions: { seed: 1 } }, null]) assert.ok(phoneControlsViolation(current, controls), JSON.stringify(controls));
  assert.ok(send({ type: "session.configure", sessionId: "s", expectedRevision: 1, controls: current }));
  assert.ok(send({ type: "attachment.image.add", sessionId: "s", expectedRevision: 0, stage: "draft", data: "AAAA", name: "generated.png" }));
  assert.ok(send({ type: "attachment.upload.add", sessionId: "s", expectedRevision: 0, queueItemId: "q", data: "AAAA", name: "generated.pdf", captureId: "c" }));
  assert.ok(send({ type: "attachment.paste.add", sessionId: "s", expectedRevision: 0, text: "x" }));
  assert.ok(send({ type: "attachment.document.cancel", sessionId: "s", captureId: "c" }));
  assert.ok(send({ type: "queue.edit", sessionId: "s", messageId: "q", expectedRevision: 0, text: "x", attachments: [] }));
  assert.ok(send({ type: "queue.add", sessionId: "s", expectedRevision: 0, text: "/model generated" }));
  const refused: ({ type: string } & Record<string, unknown>)[] = [
    { type: "session.create", projectId: "p", reference: "moguri" }, { type: "session.create", projectId: null, reference: "home" },
    { type: "session.create", projectId: null, reference: "moguri", title: "x" }, { type: "session.create", projectId: "p", overrides: { autonomy: "Autopilot" } },
    { type: "session.create", projectId: "p", overrides: {}, workspaceMode: "checkout" }, { type: "session.create", projectFolderId: "f", folderProjects: [] },
    { type: "session.configure", sessionId: "s", expectedRevision: 1, controls: current, rememberModelSelection: true },
    { type: "session.autonomy", sessionId: "s", expectedRevision: 1, autonomy: "Autopilot" }, { type: "session.yolo", sessionId: "s", expectedRevision: 1 },
    { type: "slash.control.enqueue", sessionId: "s", client: "cli", name: "autonomy", argument: "Autopilot" }, { type: "model.selection.remember" },
    { type: "queue.add", sessionId: "s", expectedRevision: 0, text: "/autonomy Autopilot" }, { type: "queue.edit", sessionId: "s", messageId: "q", expectedRevision: 0, text: "/yolo" },
    { type: "attachment.add", sessionId: "s", expectedRevision: 0, path: "fixture.txt" }, { type: "attachment.file.add", sessionId: "s", expectedRevision: 0, path: "/generated/file.txt", mode: "auto" },
    { type: "attachment.folder.add", sessionId: "s", expectedRevision: 0, path: "/generated", expectedDigest: "0".repeat(64), confirm: true },
    { type: "attachment.github.add", sessionId: "s", expectedRevision: 0, url: "https://github.com/generated-owner/fixture", access: "public", expectedDigest: "0".repeat(64), confirm: true },
    { type: "attachment.session.add", sessionId: "s", expectedRevision: 0, sourceSessionId: "o", expectedDigest: "0".repeat(64), confirm: true },
    { type: "attachment.image.add", sessionId: "s", expectedRevision: 0, data: "AAAA", name: "generated.png", path: "/generated/file.png" },
    { type: "attachment.upload.add", sessionId: "s", expectedRevision: 0, data: "AAAA", name: "generated.txt", mode: "document" },
    { type: "draft.paste", sessionId: "s" }, { type: "moguri.report" }, { type: "settings.update" }, { type: "policy.set", allowedEnvs: ["Local"] }];
  for (const value of refused) assert.ok(phoneScopeViolation(value), JSON.stringify(value));
  assert.equal(phoneSlashViolation("/effort high"), null); assert.equal(phoneSlashViolation("Explain /yolo to me."), null);
  assert.ok(phoneSlashViolation("/yolo")); assert.ok(phoneSlashViolation("/autonomy Manual"));
  for (const text of ["/approve", "/approve once", "/approve project tool"]) assert.match(phoneSlashViolation(text) ?? "", /cannot send \/approve/, text);
  for (const text of ["/kupo", "/kupo status", "/kupo history", "/kupo decision"]) assert.equal(phoneSlashViolation(text), null, text);
  for (const text of ["/kupo decision auto", "/kupo decision generated/model", "/kupo set {}"]) assert.match(phoneSlashViolation(text) ?? "", /change Kupo's settings/, text);
  for (const read of [{ type: "attachment.staged", sessionId: "s", captureId: "c" }, { type: "routing.options", sessionId: "s" }, { type: "routing.modes", sessionId: "s" }]) assert.equal(phoneQueryViolation(read), null);
  for (const read of [{ type: "attachment.read", sessionId: "s", attachmentId: "a" }, { type: "attachment.local.path", sessionId: "s", path: "/generated" },
    { type: "attachment.project.path", sessionId: "s", projectId: "p", path: "x" }, { type: "attachment.folder.preview", sessionId: "s", path: "/generated" },
    { type: "attachment.github.preview", sessionId: "s", url: "https://github.com/generated-owner/fixture", access: "public" }, { type: "attachment.session.preview", sessionId: "s", sourceSessionId: "o" },
    { type: "attachment.document.original", sessionId: "s", attachmentId: "a" }, { type: "moguri.diagnostics" }, { type: "moguri.report" }, { type: "routing.review" }]) assert.ok(phoneQueryViolation(read), JSON.stringify(read));
  const models = [{ id: "everywhere" }, { id: "local", environments: ["Local" as const] }, { id: "sandbox", environments: ["Sandbox" as const] }];
  assert.deepEqual(modelsForEnv(models, "Sandbox").map((model) => model.id), ["everywhere", "sandbox"]);
});

test("a paired phone chooses model, effort, Env and budget for new and running sessions within the profile's limits", options, async () => {
  const fixture = await setupFixture({ responseMode: "text", reasoning: true });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const sessions = () => fixture.service.controller.snapshot().sessions;
  try {
    const origin = await enable(sdk), device = await pair(sdk, origin), projectId = fixture.session().projectId;
    const snapshot = await (await call(origin, "/phone/v1/snapshot", { token: device.token })).json() as Snapshot;
    const model = modelsForEnv(snapshot.provider.models, "Local").find((value) => value.id === fixture.modelId);
    assert.ok(model, "the snapshot lists the selectable models");
    const effort = model.thinkingLevels?.[0];
    assert.ok(effort, "the generated reasoning model reports its efforts");
    const budget = { kind: "limited", usd: 2, basis: "estimate" };
    const created = await command(origin, device.token, { type: "session.create", projectId, overrides: { env: "Local", modelId: model.id, modelOptions: { thinkingEffort: effort }, budget } });
    assert.equal(created.status, 200);
    const { id: chatId } = await created.json() as { id: string }, chat = sessions().find((value) => value.id === chatId)!;
    assert.deepEqual([chat.controls.modelId, chat.controls.modelOptions?.thinkingEffort, chat.controls.budget, chat.controls.autonomy], [model.id, effort, budget, "Manual"]);
    const count = sessions().length;
    for (const refused of [{ type: "session.create", projectId, overrides: { autonomy: "Autopilot" } }, { type: "session.create", projectId, overrides: { modelId: model.id, verbosity: "minimal" } },
      { type: "session.create", projectId, overrides: { modelId: model.id }, title: "Generated phone chat" }, { type: "session.create", projectId, overrides: { modelId: model.id }, workspaceMode: "checkout" },
      { type: "session.autonomy", sessionId: chat.id, expectedRevision: chat.revision, autonomy: "Autopilot" }, { type: "session.yolo", sessionId: chat.id, expectedRevision: chat.revision },
      { type: "session.configure", sessionId: chat.id, expectedRevision: chat.revision, controls: chat.controls, rememberModelSelection: true },
      { type: "session.configure", sessionId: chat.id, expectedRevision: chat.revision, controls: { ...chat.controls, autonomy: "Autopilot", automaticApprovals: true } },
      { type: "session.configure", sessionId: chat.id, expectedRevision: chat.revision, controls: { ...chat.controls, verbosity: "detailed" } },
      { type: "queue.add", sessionId: chat.id, expectedRevision: chat.queueRevision, text: "/autonomy Autopilot" }]) {
      assert.deepEqual(await refusal(await command(origin, device.token, refused)), scope, JSON.stringify(refused));
    }
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.create", projectId, overrides: { modelId: "generated-missing-model" } })), [409, "model_unavailable"]);
    const invalidBudget = await command(origin, device.token, { type: "session.create", projectId, overrides: { budget: { kind: "limited" } } });
    assert.match(String(await errorCode(invalidBudget)), /^budget_/);
    assert.equal(invalidBudget.status >= 400 && invalidBudget.status < 500, true);
    await sdk.command({ type: "policy.set", allowedEnvs: ["Local"] });
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.create", projectId, overrides: { env: "Remote" } })), [403, "env_denied"]);
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.configure", sessionId: chat.id, expectedRevision: chat.revision, controls: { ...chat.controls, env: "Sandbox" } })), [403, "env_denied"]);
    assert.equal(sessions().length, count, "a refused choice never creates a session");
    assert.deepEqual(sessions().find((value) => value.id === chat.id)!.controls, chat.controls);

    const plain = await (await command(origin, device.token, { type: "session.create", projectId: null })).json() as { id: string };
    const running = () => sessions().find((value) => value.id === plain.id)!;
    const before = running();
    const stale = { type: "session.configure", sessionId: plain.id, expectedRevision: before.revision + 1, controls: { ...before.controls, modelId: model.id } };
    assert.deepEqual(await refusal(await command(origin, device.token, stale)), [409, "revision_conflict"]);
    assert.deepEqual(await refusal(await command(origin, device.token, { ...stale, sessionId: "generated-missing-session" })), [404, "not_found"]);
    assert.equal((await command(origin, device.token, { ...stale, expectedRevision: before.revision })).status, 200);
    assert.deepEqual([running().controls.modelId, running().controls.autonomy, running().controls.env], [model.id, before.controls.autonomy, "Local"]);
    const pool = await (await query(origin, device.token, { type: "routing.options", sessionId: plain.id })).json() as { report: { available: boolean; diagnostic: string | null } };
    assert.equal(pool.report.available, false, "pool options exist only for a Kupo session");
    assert.match(String(pool.report.diagnostic), /Select Kupo/);
    assert.equal((await query(origin, device.token, { type: "routing.modes", sessionId: plain.id })).status, 200);
    const tuned = running();
    assert.equal((await command(origin, device.token, { type: "session.configure", sessionId: plain.id, expectedRevision: tuned.revision,
      controls: { ...tuned.controls, modelOptions: { thinkingEffort: effort }, budget } })).status, 200);
    assert.deepEqual([running().controls.modelOptions?.thinkingEffort, running().controls.budget], [effort, budget]);
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.configure", sessionId: plain.id, expectedRevision: running().revision,
      controls: { ...running().controls, modelOptions: { thinkingEffort: effort, contextWindow: model.contextWindow * 2 } } })), [400, "model_context"]);
    assert.equal(fixture.service.controller.snapshot().lastModelSelection ?? null, null, "a phone's choice never becomes the default model of new chats");

    const settings = (await sdk.refresh(), sdk.settings.get()!);
    await sdk.settings.update({ ...settings.values, modelPreferences: { ...defaultModelPreferences(), disabledModels: [model.id] } }, settings.revision);
    assert.equal(running().controls.modelId, null, "disabling a model clears it from its sessions");
    const disabled = sessions().length;
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.create", projectId, overrides: { modelId: model.id } })), [409, "model_unavailable"]);
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.configure", sessionId: plain.id, expectedRevision: running().revision,
      controls: { ...running().controls, modelId: model.id } })), [409, "model_unavailable"]);
    assert.deepEqual([sessions().length, running().controls.modelId], [disabled, null], "a disabled model is refused and nothing is selected in its place");

    const drafted = running();
    assert.equal((await command(origin, device.token, { type: "draft.save", sessionId: plain.id, expectedRevision: drafted.draft.revision, text: "/yolo", attachments: [] })).status, 200);
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "message.send", sessionId: plain.id, expectedRevision: running().draft.revision, delivery: "auto" })), scope);
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "message.send", sessionId: plain.id, expectedRevision: running().draft.revision + 1, delivery: "auto" })), [409, "revision_conflict"]);
    assert.equal(running().controls.autonomy, before.controls.autonomy);
    const kupo = sdk.settings.get()!.revision;
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "queue.add", sessionId: plain.id, expectedRevision: 0, text: "/kupo decision auto" })), scope);
    assert.equal((await sdk.refresh(), sdk.settings.get()!.revision), kupo);
    const admitted = globalEvents(fixture.service.store).flatMap((event) => event.event_type === "application.phone_command_admitted" ? [event.payload.commandType] : []);
    assert.deepEqual(admitted, ["session.create", "session.configure", "session.create", "session.configure", "session.configure", "session.configure", "session.configure", "draft.save"],
      "only the commands the gateway let through are recorded as the phone's");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a paired phone starts Ask Moguri as a free chat and gains nothing else with it", options, async () => {
  const reference = await mkdtemp(join(tmpdir(), "moguri-generated-reference-"));
  await mkdir(join(reference, "docs"), { recursive: true });
  await Promise.all([writeFile(join(reference, "VERSION"), "0.40.0\n"), writeFile(join(reference, "docs", "generated.md"), "Generated Moguri docs.\n")]);
  const fixture = await setupFixture({ responseMode: "text", platform: { reference } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const sessions = () => fixture.service.controller.snapshot().sessions;
  try {
    const origin = await enable(sdk), device = await pair(sdk, origin), count = sessions().length;
    for (const refused of [{ type: "session.create", projectId: fixture.session().projectId, reference: "moguri" }, { type: "session.create", projectId: null, reference: "moguri", title: "Generated" },
      { type: "session.create", projectId: null, reference: "moguri", overrides: { autonomy: "Autopilot Max" } }, { type: "session.create", projectId: null, reference: "home" },
      { type: "settings.update", expectedRevision: 0, values: {} }, { type: "policy.set", allowedEnvs: ["Local", "Sandbox", "Remote"] }, { type: "approval.rule.add" }]) {
      assert.deepEqual(await refusal(await command(origin, device.token, refused)), scope, JSON.stringify(refused));
    }
    for (const read of [{ type: "moguri.diagnostics" }, { type: "moguri.report" }, { type: "settings.file.export" }]) assert.deepEqual(await refusal(await query(origin, device.token, read)), scope, JSON.stringify(read));
    assert.equal(sessions().length, count);
    const created = await command(origin, device.token, { type: "session.create", projectId: null, reference: "moguri" });
    assert.equal(created.status, 200);
    const { id } = await created.json() as { id: string }, chat = sessions().find((value) => value.id === id)!;
    assert.deepEqual([chat.kind, chat.projectId, chat.workspaceId, isAskMoguriSession(chat), chat.controls.autonomy], ["agent", null, null, true, "Manual"]);
    assert.equal((await command(origin, device.token, { type: "draft.save", sessionId: id, expectedRevision: chat.draft.revision, text: "How do I pair a generated phone?", attachments: [] })).status, 200);
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.configure", sessionId: id, expectedRevision: sessions().find((value) => value.id === id)!.revision,
      controls: { ...chat.controls, autonomy: "Autopilot" } })), scope);
    assert.deepEqual(await refusal(await command(origin, device.token, { type: "session.mode", sessionId: id, expectedRevision: chat.revision, mode: "agent" })), scope);
  } finally { sdk.disconnect(); await fixture.close(); await rm(reference, { recursive: true, force: true }); }
});

test("a paired phone attaches images, files and pasted text by content, within the size, count and type limits", options, async () => {
  const fixture = await setupFixture({ responseMode: "text", imageInput: true });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure();
    const origin = await enable(sdk), device = await pair(sdk, origin), sessionId = fixture.sessionId;
    const send = (value: Record<string, unknown>) => command(origin, device.token, value);
    const staged = async (response: Response, queueItemId?: string) => {
      if (response.status !== 200) assert.fail(JSON.stringify(await response.json()));
      const { id } = await response.json() as { id: string };
      const read = await query(origin, device.token, { type: "attachment.staged", sessionId, captureId: id, ...(queueItemId ? { queueItemId } : {}) });
      assert.equal(read.status, 200);
      return (await read.json() as { attachments: Attachment[] }).attachments;
    };
    const draft = { sessionId, expectedRevision: 0, stage: "draft" };
    const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: "#306030" } }).png().toBuffer();
    const [image] = await staged(await send({ type: "attachment.image.add", ...draft, data: base64(png), name: "Generated photo.png" }));
    assert.deepEqual([image?.kind, image?.path, source(image)?.kind], ["image", "Generated photo.png", "clipboard"]);
    const [photo] = await staged(await send({ type: "attachment.upload.add", ...draft, data: base64(await sharp(png).jpeg().toBuffer()), name: "IMG_0001.JPG" }));
    assert.deepEqual([photo?.kind, photo?.kind === "image" && [photo.width, photo.height], source(photo)], ["image", [8, 6], { kind: "upload", location: "IMG_0001.JPG", revision: photo?.digest }]);
    const [notes] = await staged(await send({ type: "attachment.upload.add", ...draft, data: base64("# Generated notes\n"), name: "notes.md" }));
    assert.deepEqual([notes?.kind, notes?.path, notes?.bytes], ["local_file", "notes.md", 18]);
    const [document] = await staged(await send({ type: "attachment.upload.add", ...draft, data: base64(generatedDocx()), name: "generated.docx", captureId: crypto.randomUUID() }));
    assert.deepEqual([document?.kind, document?.kind === "document" && document.format, source(document)?.kind], ["document", "docx", "upload"]);
    const [paste] = await staged(await send({ type: "attachment.paste.add", ...draft, text: Array.from({ length: 60 }, (_, line) => `Generated line ${line}`).join("\n") }));
    assert.equal(paste?.kind, "paste_file");
    const noise = await sharp(Buffer.from(Array.from({ length: 900 * 900 * 3 }, (_, index) => (index * 2654435761) >>> 24)), { raw: { width: 900, height: 900, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
    assert.ok(noise.length > 1024 * 1024 && noise.length < 8 * 1024 * 1024);
    const [large] = await staged(await send({ type: "attachment.upload.add", ...draft, data: base64(noise), name: "large.png" }));
    assert.equal(large?.kind, "image", "an attached image may be larger than the 1 MiB limit of every other phone request");

    const refusals: [Record<string, unknown>, unknown[]][] = [
      [{ type: "attachment.upload.add", ...draft, data: base64("x"), name: "../generated.txt" }, [400, "attachment_upload"]],
      [{ type: "attachment.upload.add", ...draft, data: base64("x"), name: "folder\\generated.txt" }, [400, "attachment_upload"]],
      [{ type: "attachment.upload.add", ...draft, data: base64("x"), name: ".." }, [400, "attachment_upload"]],
      [{ type: "attachment.upload.add", ...draft, data: "eA", name: "generated.txt" }, [400, "attachment_upload"]],
      [{ type: "attachment.upload.add", ...draft, data: base64("x"), name: "generated.mp4" }, [400, "attachment_upload"]],
      [{ type: "attachment.upload.add", ...draft, data: base64(Buffer.from([0, 159, 146, 150])), name: "generated.bin" }, [400, "file_limit"]],
      [{ type: "attachment.upload.add", ...draft, data: base64("x".repeat(128 * 1024 + 1)), name: "generated.txt" }, [400, "file_limit"]],
      [{ type: "attachment.upload.add", ...draft, data: base64("Generated not an image"), name: "generated.png" }, [400, "attachment_image"]],
      [{ type: "attachment.image.add", ...draft, data: base64("Generated not an image"), name: "generated.png" }, [400, "attachment_image"]],
      [{ type: "attachment.upload.add", ...draft, data: base64(Buffer.alloc(8 * 1024 * 1024 + 1)), name: "generated.png" }, [400, "file_limit"]],
      [{ type: "attachment.upload.add", ...draft, data: base64(Buffer.alloc(8 * 1024 * 1024 + 1)), name: "generated.pdf" }, [400, "file_limit"]],
      [{ type: "attachment.paste.add", ...draft, text: "Generated short text." }, [400, "invalid_request"]],
      [{ type: "attachment.file.add", ...draft, path: join(fixture.project, "fixture.txt"), mode: "auto" }, scope],
      [{ type: "attachment.add", sessionId, expectedRevision: 0, path: "fixture.txt", stage: "draft" }, scope],
      [{ type: "attachment.folder.add", ...draft, path: fixture.project, expectedDigest: "0".repeat(64), confirm: true }, scope],
      [{ type: "attachment.upload.add", ...draft, data: base64("x"), name: "generated.txt", path: join(fixture.project, "fixture.txt") }, scope],
      [{ type: "draft.save", sessionId, expectedRevision: fixture.session().draft.revision, text: "x".repeat(1024 * 1024), attachments: [] }, [413, "body_limit"]],
      [{ type: "attachment.upload.add", ...draft, data: "A".repeat(12 * 1024 * 1024 + 64 * 1024), name: "generated.txt" }, [413, "body_limit"]],
    ];
    for (const [value, expected] of refusals) assert.deepEqual(await refusal(await send(value)), expected, JSON.stringify(value).slice(0, 160));
    for (const read of [{ type: "attachment.read", sessionId, attachmentId: image!.id }, { type: "attachment.local.path", sessionId, path: fixture.project },
      { type: "attachment.folder.preview", sessionId, path: fixture.project }]) assert.deepEqual(await refusal(await query(origin, device.token, read)), scope, JSON.stringify(read));
    assert.deepEqual(fixture.session().draft.attachments, [], "a capture changes nothing until a draft.save lists it");

    const save = (attachments: unknown[], text = "Describe the generated attachments.") => send({ type: "draft.save", sessionId, expectedRevision: fixture.session().draft.revision, text, attachments });
    const forged = { ...notes!, id: crypto.randomUUID(), digest: "0".repeat(64) };
    assert.deepEqual(await refusal(await save([forged])), [403, "attachment_denied"]);
    const extra: Attachment[] = [];
    for (let index = 0; index < 13; index++) extra.push(...await staged(await send({ type: "attachment.upload.add", ...draft, data: base64(`Generated file ${index}\n`), name: `generated-${index}.txt` })));
    const response = await save([image, photo, notes, document, ...extra]);
    assert.equal(response.status >= 400 && response.status < 500, true, "a message holds at most 16 attachments");
    assert.equal((await save([image, photo, notes, document, paste])).status, 200);
    assert.deepEqual(fixture.session().draft.attachments.map((attachment) => attachment.id), [image, photo, notes, document, paste].map((attachment) => attachment!.id), "the snapshot lists the draft's attachments");
    assert.equal((await save([image, notes])).status, 200);
    assert.deepEqual(fixture.session().draft.attachments.map((attachment) => attachment.kind), ["image", "local_file"], "saving without one removes it");

    assert.equal((await send({ type: "queue.add", sessionId, expectedRevision: fixture.session().queueRevision, text: "Generated held phone prompt.", held: true })).status, 200);
    const item = fixture.session().queue.find((value) => value.text === "Generated held phone prompt.")!;
    const queued = { sessionId, queueItemId: item.id };
    const [queuedFile] = await staged(await send({ type: "attachment.upload.add", ...queued, expectedRevision: fixture.session().queueRevision, data: base64("Generated queued file\n"), name: "queued.txt" }), item.id);
    const edit = (attachments: unknown[]) => send({ type: "queue.edit", sessionId, messageId: item.id, expectedRevision: fixture.session().queueRevision, text: item.text, attachments });
    assert.deepEqual(await refusal(await edit([forged])), [403, "attachment_denied"], "a queued prompt takes only what the service captured");
    assert.equal((await edit([queuedFile])).status, 200);
    assert.deepEqual(fixture.session().queue.find((value) => value.id === item.id)!.attachments.map((attachment) => attachment.path), ["queued.txt"]);
    assert.equal((await edit([])).status, 200);
    assert.deepEqual(fixture.session().queue.find((value) => value.id === item.id)!.attachments, []);
    assert.equal((await send({ type: "queue.remove", sessionId, messageId: item.id, expectedRevision: fixture.session().queueRevision })).status, 200);

    assert.equal((await send({ type: "message.send", sessionId, expectedRevision: fixture.session().draft.revision, delivery: "auto" })).status, 200);
    await waitFor(() => fixture.requests.length === 1);
    const sent = fixture.session().messages.find((message) => message.role === "user");
    assert.deepEqual(sent?.attachments?.map((attachment) => attachment.path), ["Generated photo.png", "notes.md"], "the message is sent with its attachments");
    assert.match(JSON.stringify(fixture.requests[0]), /Generated notes/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("protocol 137 adds all its markers in one step and refuses a premature, missing or relabelled one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-phone-session-")), path = join(directory, "state.sqlite"), key = Buffer.alloc(32, 0x5d);
  const rewrite = (sql: string) => { const raw = new DatabaseSync(path); try { raw.exec(sql); } finally { raw.close(); } };
  const state = (db: DatabaseSync) => [db.prepare("PRAGMA user_version").get()?.user_version,
    protocol137SchemaMarkers.map((id) => db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(id)?.value)];
  const every = (value: string | undefined) => protocol137SchemaMarkers.map(() => value), later = [...protocol137SchemaMarkers, singleChatSchemaMarker], ids = `'${later.join("','")}'`;
  try {
    new EventStore(path, key).close();
    rewrite(`DELETE FROM retention_metadata WHERE id IN (${ids}); PRAGMA user_version=136;
      CREATE TRIGGER generated_failure BEFORE INSERT ON retention_metadata WHEN NEW.id='${protocol137SchemaMarkers.at(-1)}' BEGIN SELECT RAISE(ABORT,'Generated interruption'); END;`);
    assert.throws(() => new EventStore(path, key), /Generated interruption/);
    const failed = new DatabaseSync(path);
    try { assert.deepEqual(state(failed), [136, every(undefined)], "an interrupted upgrade changes nothing"); failed.exec("DROP TRIGGER generated_failure"); } finally { failed.close(); }
    const store = new EventStore(path, key);
    assert.deepEqual(state(store.db), [PROTOCOL_VERSION, every("1")]);
    store.commit([{ event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID, payload: { deviceId: "generated-device", profileId: "default",
      commandId: "generated-command", commandType: "session.configure", commandDigest: "0".repeat(64) } }]);
    store.close();
    for (const id of protocol137SchemaMarkers) {
      const label = id.replace(/_schema$/, "").replaceAll("_", " ");
      rewrite(`DELETE FROM retention_metadata WHERE id='${id}'`);
      assert.throws(() => new EventStore(path, key), new RegExp(`Missing or invalid ${label} schema marker`));
      rewrite(`DELETE FROM retention_metadata WHERE id IN (${ids}); INSERT INTO retention_metadata(id,value) VALUES ('${id}','1'); PRAGMA user_version=136`);
      assert.throws(() => new EventStore(path, key), new RegExp(`Premature ${label} schema marker`));
      rewrite(`INSERT OR IGNORE INTO retention_metadata(id,value) VALUES ${later.map((value) => `('${value}','1')`).join(",")}; PRAGMA user_version=${PROTOCOL_VERSION}`);
    }
    rewrite(`DELETE FROM retention_metadata WHERE id IN (${ids}); PRAGMA user_version=136`);
    assert.throws(() => new EventStore(path, key), /phone's session option or attachment commands cannot become a pre-137 lineage/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
