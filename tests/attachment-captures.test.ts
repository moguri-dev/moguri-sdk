import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { AttachmentCaptures, DraftEditor, MoguriSdk, type Attachment, type AttachmentSource, type EventInput } from "../packages/sdk/src/index.ts";
import { generatedDocx } from "./fixtures/documents.ts";
import { assertOperationLatency, LATENCY_SAMPLES } from "./fixtures/latency-budgets.ts";
import { generatedIssueRevisions, generatedResponsiveHistory } from "./fixtures/responsive-history.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { setupFixture, waitFor } from "./fixture.ts";

const mac = { skip: process.platform !== "darwin", timeout: ciTime(120_000) };
const approve = async () => true;
const screenshot = (color = "#306030") => sharp({ create: { width: 2880, height: 1800, channels: 3, background: color } }).png().toBuffer();
/** Answers GitHub reads for generated/example: issue 4, pull request 5 and no other reference. */
const github = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input)), number = Number(url.pathname.split("/").at(-1)), pull = url.pathname.includes("/pulls/");
  return Response.json({ number, html_url: `https://github.com/generated/example/${pull ? "pull" : "issues"}/${number}`, title: "Generated reference",
    body: "Generated body. ".repeat(500), state: "open", updated_at: "2026-01-01T00:00:00Z" });
}) as typeof fetch;

test("every attachment form is visible at once and finished within budget beside a large history", mac, async () => {
  const fixture = await setupFixture({ imageInput: true, platform: { integrations: { fetch: github } } });
  const projectId = fixture.session().projectId!;
  fixture.service.store.commit([...generatedIssueRevisions(projectId), ...generatedResponsiveHistory("generated-history", projectId)]
    .filter((event: EventInput) => event.event_type !== "project.added"));
  fixture.service.controller.refreshProfile();
  const sdk = await new MoguriSdk(fixture.service.connection).ready(), editor = new DraftEditor(sdk, fixture.sessionId, fixture.session().draft);
  try {
    const path = (name: string) => join(fixture.directory, name);
    await Promise.all([writeFile(path("notes.txt"), "Generated text.\n".repeat(2000)), writeFile(path("notes.docx"), generatedDocx()), mkdir(path("folder")),
      writeFile(path("shot.png"), await screenshot()), writeFile(join(fixture.project, "source.ts"), "export const generated = 1;\n".repeat(500)),
      writeFile(path("photo.jpg"), await sharp(await screenshot("#804020")).jpeg().toBuffer())]);
    await writeFile(join(path("folder"), "inner.txt"), "Generated folder text.");
    const pasted = (await screenshot("#203080")).toString("base64");
    const forms: { name: string; source: AttachmentSource; kind: Attachment["kind"] }[] = [
      { name: "session", source: { kind: "session", sourceSessionId: "generated-history-session-0" }, kind: "session" },
      { name: "text file", source: { kind: "file", path: path("notes.txt") }, kind: "local_file" },
      { name: "project file", source: { kind: "project_file", path: "source.ts" }, kind: "project_file" },
      { name: "image file", source: { kind: "file", path: path("shot.png") }, kind: "image" },
      { name: "photo", source: { kind: "file", path: path("photo.jpg") }, kind: "image" },
      { name: "pasted image", source: { kind: "image", data: pasted, name: "Generated clipboard image" }, kind: "image" },
      { name: "pasted text", source: { kind: "paste", text: "Generated line\n".repeat(400) }, kind: "paste_file" },
      { name: "folder", source: { kind: "folder", path: path("folder") }, kind: "folder" },
      { name: "issue", source: { kind: "github", url: "https://github.com/generated/example/issues/4", access: "public" }, kind: "github_issue" },
      { name: "pull request", source: { kind: "github", url: "https://github.com/generated/example/pull/5", access: "public" }, kind: "github_pr" },
      { name: "document", source: { kind: "file", path: path("notes.docx") }, kind: "document" },
    ];
    for (const { name, source, kind } of forms) for (let sample = 0; sample < LATENCY_SAMPLES; sample++) {
      const began = performance.now(), attaching = editor.attach(source, { review: approve });
      assert.equal(editor.getState().pendingAttachments.length, 1, name);
      assertOperationLatency("attachment.visible", performance.now() - began);
      const again = editor.attach(source, { review: approve });
      if (source.kind !== "paste") { assert.equal(again, attaching, `${name} is captured once`); assert.equal(editor.getState().pendingAttachments.length, 1, name); }
      await attaching;
      const elapsed = performance.now() - began;
      console.log(JSON.stringify({ attachment: name, sample, finishedMs: Math.round(elapsed) }));
      assertOperationLatency(source.kind === "file" && source.path.endsWith(".docx") ? "attachment.document" : "attachment.finished", elapsed);
      await again;
      assert.deepEqual(fixture.session().draft.attachments.map((attachment) => attachment.kind), [kind], name);
      assert.deepEqual(editor.getState().pendingAttachments, []);
      await editor.attach(source, { review: approve });
      assert.equal(fixture.session().draft.attachments.length, 1, `${name} attached again changes nothing`);
      assert.equal(editor.getState().conflict, false);
      editor.edit("", []); await editor.flush();
    }
  } finally { editor.dispose(); sdk.disconnect(); await fixture.close(); }
});

test("typing here and an edit in another window during a capture both survive, and a real conflict is still shown", mac, async (t) => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready(), other = await new MoguriSdk(fixture.service.connection).ready();
  const editor = new DraftEditor(sdk, fixture.sessionId, fixture.session().draft), command = sdk.command.bind(sdk);
  let gate = Promise.withResolvers<void>();
  t.mock.method(sdk, "command", async (...args: Parameters<typeof command>) => { if (args[0].type === "attachment.session.add") await gate.promise; return command(...args); });
  const elsewhere = (text: string) => other.command({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text, attachments: fixture.session().draft.attachments });
  try {
    const source = (await sdk.sessions.create(fixture.session().projectId, "Generated source")).id!, second = (await sdk.sessions.create(fixture.session().projectId, "Generated second source")).id!;
    let attaching = editor.attach({ kind: "session", sourceSessionId: source });
    await elsewhere("Generated text from another window"); await sdk.refresh(); editor.receive(fixture.session().draft);
    gate.resolve(); await attaching;
    assert.equal(editor.getState().conflict, false);
    assert.equal(fixture.session().draft.text, "Generated text from another window");
    assert.equal(fixture.session().draft.attachments.length, 1);
    gate = Promise.withResolvers<void>();
    attaching = editor.attach({ kind: "session", sourceSessionId: second });
    await elsewhere("Generated newer text from another window");
    editor.edit("Generated text typed here");
    gate.resolve(); await assert.rejects(attaching, /changed/);
    assert.equal(editor.getState().conflict, true);
    assert.equal(editor.getState().text, "Generated text typed here");
    assert.equal(fixture.session().draft.text, "Generated newer text from another window");
    assert.equal(fixture.session().draft.attachments.length, 1);
    editor.receive(fixture.session().draft); await editor.keepMine();
    assert.equal(fixture.session().draft.attachments.length, 2, "keeping this window's draft keeps its capture");
  } finally { gate.resolve(); editor.dispose(); sdk.disconnect(); other.disconnect(); await fixture.close(); }
});

test("a message sent during a capture waits for it, and comes back with the reason when the capture fails", mac, async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  const editor = new DraftEditor(sdk, fixture.sessionId, fixture.session().draft);
  try {
    await fixture.configure(); await sdk.refresh();
    const path = join(fixture.directory, "notes.txt"); await writeFile(path, "Generated attached notes.");
    editor.edit("Generated request with notes."); const attaching = editor.attach({ kind: "file", path });
    const sending = editor.send("auto");
    assert.equal(editor.getState().text, ""); assert.deepEqual(editor.getState().pendingAttachments, []);
    await sending; await attaching;
    await waitFor(() => fixture.session().status === "completed");
    assert.deepEqual(fixture.session().messages.find((message) => message.role === "user")?.attachments?.map((attachment) => attachment.path), ["notes.txt"]);
    assert.match(JSON.stringify(fixture.requests.at(-1)!.messages), /Generated attached notes/);
    const requests = fixture.requests.length;
    editor.edit("Generated request with missing notes."); void editor.attach({ kind: "file", path: join(fixture.directory, "missing.txt") });
    await assert.rejects(editor.send("auto"));
    assert.equal(editor.getState().text, "Generated request with missing notes.");
    assert.ok(editor.getState().error);
    assert.equal(fixture.session().queue.length, 0); assert.equal(fixture.requests.length, requests);
  } finally { editor.dispose(); sdk.disconnect(); await fixture.close(); }
});

test("a changed source takes the place of its old snapshot, a replacement keeps its position, and neither can touch a sent image", mac, async () => {
  const fixture = await setupFixture({ imageInput: true, responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  const editor = new DraftEditor(sdk, fixture.sessionId, fixture.session().draft);
  try {
    await fixture.configure(); await sdk.refresh();
    const path = join(fixture.directory, "notes.txt"); await writeFile(path, "Generated first version.");
    const [image] = await editor.attach({ kind: "image", data: (await screenshot()).toString("base64"), name: "Generated image" });
    await editor.attach({ kind: "file", path }); await writeFile(path, "Generated second version."); await editor.attach({ kind: "file", path });
    assert.deepEqual(fixture.session().draft.attachments.map((attachment) => attachment.path), ["Generated image", "notes.txt"]);
    const text = await sdk.attachments.read(fixture.sessionId, fixture.session().draft.attachments[1]!.id);
    assert.deepEqual(text.content, { kind: "text", text: "Generated second version." });
    const marked = { kind: "image", data: (await screenshot("#000000")).toString("base64"), name: "Generated image" } as const;
    await editor.attach(marked, { replace: image!.id });
    const [replaced] = fixture.session().draft.attachments;
    assert.equal(fixture.session().draft.attachments.length, 2);
    assert.notEqual(replaced!.digest, image!.digest);
    editor.edit("Generated request with an image."); await editor.send("auto");
    await waitFor(() => fixture.session().status === "completed");
    await assert.rejects(editor.attach(marked, { replace: replaced!.id }), /no longer in this message/);
    assert.deepEqual(fixture.session().draft.attachments, []);
    assert.equal(fixture.session().messages.find((message) => message.role === "user")?.attachments?.[0]?.digest, replaced!.digest);
  } finally { editor.dispose(); sdk.disconnect(); await fixture.close(); }
});

test("declining, cancelling and a source that keeps changing leave no partial attachment", mac, async (t) => {
  const fixture = await setupFixture({ platform: { integrations: { fetch: github } } }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  const editor = new DraftEditor(sdk, fixture.sessionId, fixture.session().draft), query = sdk.query.bind(sdk);
  let renames = 0;
  try {
    const url = "https://github.com/generated/example/issues/4", source = (await sdk.sessions.create(fixture.session().projectId, "Generated source")).id!;
    await assert.rejects(editor.attach({ kind: "github", url, access: "public" }), /Review this source/);
    assert.deepEqual(await editor.attach({ kind: "github", url, access: "public" }, { review: async () => false }), []);
    const reviewing = editor.attach({ kind: "github", url, access: "public" }, { review: approve });
    editor.cancelAttachment(editor.getState().pendingAttachments[0]!.id);
    assert.deepEqual(editor.getState().pendingAttachments, []); assert.deepEqual(await reviewing, []);
    assert.equal(fixture.session().draft.attachments.length, 0);
    t.mock.method(sdk, "query", async (...args: Parameters<typeof query>) => {
      const result = await query(...args);
      // The source chat changes right after its first read, as a working chat does.
      if (args[0].type === "attachment.session.preview" && !renames++) {
        await sdk.sessions.organize(source, { title: "Generated source, renamed" });
      }
      return result;
    });
    await editor.attach({ kind: "session", sourceSessionId: source });
    assert.equal(renames, 2); assert.equal(fixture.session().draft.attachments[0]?.path, "Generated source, renamed");
  } finally { editor.dispose(); sdk.disconnect(); await fixture.close(); }
});

test("a queued prompt's edit captures in the background too, and only its save keeps the result", mac, async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    const item = (await sdk.prompts.add(fixture.sessionId, "Generated held prompt.", { held: true })).id!, path = join(fixture.directory, "notes.txt");
    await writeFile(path, "Generated queued notes.");
    const captures = new AttachmentCaptures(sdk, { sessionId: fixture.sessionId, queueItemId: item }, () => {});
    const first = captures.start({ kind: "file", path }), second = captures.start({ kind: "file", path });
    assert.equal(second.capture, first.capture); assert.equal(second.joined, true); assert.equal(captures.pending.length, 1);
    await sdk.prompts.add(fixture.sessionId, "Generated other held prompt.", { held: true });
    const attachments = await first.capture.captured;
    assert.deepEqual(fixture.session().queue.find((entry) => entry.id === item)?.attachments, []);
    await sdk.prompts.edit(fixture.sessionId, item, "Generated held prompt.", attachments, fixture.session().queueRevision);
    assert.deepEqual(fixture.session().queue.find((entry) => entry.id === item)?.attachments, attachments);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a repeated command on a stale draft revision is a no-op for something already attached and a conflict for anything else", mac, async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const path = join(fixture.directory, "notes.txt"), other = join(fixture.directory, "other.txt");
    await writeFile(path, "Generated notes."); await writeFile(other, "Generated other notes.");
    const first = await sdk.attachments.file(fixture.sessionId, path, "auto", 0);
    assert.deepEqual(await sdk.attachments.file(fixture.sessionId, path, "auto", 0), first);
    await assert.rejects(sdk.attachments.file(fixture.sessionId, other, "auto", 0), /destination draft changed/);
    assert.equal(fixture.session().draft.attachments.length, 1); assert.equal(fixture.session().draft.revision, 1);
  } finally { sdk.disconnect(); await fixture.close(); }
});
