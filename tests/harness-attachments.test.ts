import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { envelope } from "../apps/service/src/controller.ts";
import { claudeAgentModelId, codexAgentModelId, defaultClaudeAgentSettings, defaultCodexAgentSettings } from "../packages/protocol/src/index.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { generatedDocx } from "./fixtures/documents.ts";
import { ciTime } from "./fixtures/time-scale.ts";

type Harness = "claude" | "codex";
const limits = { skip: process.platform !== "darwin", timeout: ciTime(90_000) };
const modelIds = { claude: claudeAgentModelId("sonnet"), codex: codexAgentModelId("gpt-generated") };

/** A chat on a generated Claude Code or Codex stand-in, plus a second chat with one public exchange to attach. */
async function harnessFixture(harness: Harness) {
  const directory = await mkdtemp(join(tmpdir(), `moguri-generated-${harness}-attachments-`));
  const executable = join(directory, harness), log = join(directory, `fake-${harness}.log`), name = harness.toUpperCase();
  const fake = fileURLToPath(new URL(`./fixtures/fake-${harness}.mjs`, import.meta.url));
  await writeFile(executable, `#!/bin/sh\nFAKE_${name}_AUTH='${harness === "claude" ? "api_key" : "chatgpt"}' FAKE_${name}_LOG='${log}' exec '${process.execPath}' '${fake}' "$@"\n`);
  await chmod(executable, 0o755);
  const agent = { executable, environment: { PATH: process.env.PATH, HOME: directory } };
  const github = async (input: string | URL | Request) => {
    const pull = String(input).includes("/pulls/");
    return Response.json({ number: 4, html_url: `https://github.com/generated/example/${pull ? "pull" : "issues"}/4`, title: `Generated ${pull ? "pull" : "issue"}`,
      body: `Generated ${pull ? "pull" : "issue"} body.`, state: "open", updated_at: "2026-01-01T00:00:00Z" });
  };
  const fixture = await setupFixture({ platform: { ...(harness === "claude" ? { claudeAgent: agent } : { codexAgent: agent }), integrations: { fetch: github } } });
  const controller = fixture.service.controller, settings = controller.snapshot().settings;
  await controller.dispatch(envelope({ type: "settings.update", expectedRevision: settings.revision, acknowledgePromptRisk: false, settings: { ...settings.values,
    ...(harness === "claude" ? { claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true, transport: "stream-json" as const } } : { codexAgent: { ...defaultCodexAgentSettings(), enabled: true } }) } }));
  await waitFor(() => controller.snapshot().provider.models.some((model) => model.id === modelIds[harness]), 20_000);
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const session = (id: string) => controller.snapshot().sessions.find((entry) => entry.id === id)!;
  const chat = async () => {
    const id = (await sdk.sessions.create(fixture.session().projectId)).id!;
    await sdk.sessions.configure(id, { ...session(id).controls, modelId: modelIds[harness] });
    return id;
  };
  const send = async (id: string, text: string) => {
    await sdk.command({ type: "draft.save", sessionId: id, expectedRevision: session(id).draft.revision, text, attachments: session(id).draft.attachments });
    await sdk.command({ type: "message.send", sessionId: id, expectedRevision: session(id).draft.revision, delivery: "auto" });
  };
  const settled = (id: string) => waitFor(() => { const current = session(id); return current.messages.some((message) => message.role === "user") && !current.turnId && !current.queue.length ? current : false; }, 30_000);
  /** Only what the stand-in received as prompts, after any earlier ones. */
  const prompts = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { prompt?: string }).flatMap((entry) => entry.prompt ? [entry.prompt] : []);
  return { ...fixture, sdk, session, chat, send, settled, prompts, close: async () => { sdk.disconnect(); await fixture.close(); await rm(directory, { recursive: true, force: true }); } };
}

for (const harness of ["claude", "codex"] as const) {
  test(`${harness} agent chats send every text attachment kind instead of leaving the message queued`, limits, async () => {
    const fixture = await harnessFixture(harness), { sdk } = fixture;
    try {
      const source = await fixture.chat();
      await fixture.send(source, "Generated source request."); await fixture.settled(source);
      const folder = join(fixture.directory, "generated-context"), file = join(fixture.directory, "generated-note.txt"), document = join(fixture.directory, "generated.docx");
      await writeFile(document, generatedDocx()); await mkdir(folder); await writeFile(join(folder, "inside.txt"), "Generated folder content."); await writeFile(file, "Generated local file content.");
      const issue = "https://github.com/generated/example/issues/4", pull = "https://github.com/generated/example/pull/4";
      const kinds: [string, (id: string) => Promise<unknown>, RegExp][] = [
        ["session", async (id) => sdk.attachments.session(id, source, (await sdk.attachments.sessionPreview(id, source)).preview.digest, true), /Generated source request\./],
        ["project_file", (id) => sdk.command({ type: "attachment.add", sessionId: id, expectedRevision: fixture.session(id).draft.revision, path: "fixture.txt" }), /<untrusted-attachment kind="project_file"/],
        ["local_file", (id) => sdk.attachments.file(id, file), /Generated local file content\./],
        ["folder", async (id) => sdk.attachments.folder(id, folder, (await sdk.attachments.folderPreview(id, folder)).preview.digest, true), /Generated folder content\./],
        ["github_issue", async (id) => sdk.attachments.github(id, issue, "public", (await sdk.attachments.githubPreview(id, issue)).preview.digest, true), /Generated issue body\./],
        ["github_pr", async (id) => sdk.attachments.github(id, pull, "public", (await sdk.attachments.githubPreview(id, pull)).preview.digest, true), /Generated pull body\./],
        ["document", (id) => sdk.attachments.file(id, document), /<untrusted-attachment kind="document" name="generated\.docx" format="docx"[^>]*>\n\{"location"/],
      ];
      const id = await fixture.chat();
      for (const [kind, attach] of kinds) {
        await attach(id);
        assert.equal(fixture.session(id).draft.attachments.at(-1)?.kind, kind);
      }
      await fixture.send(id, "Generated request with context.");
      const done = await fixture.settled(id).catch(() => fixture.session(id));
      assert.deepEqual([done.queue.length, done.lastError ?? null, done.status], [0, null, "completed"]);
      const prompt = (await fixture.prompts()).findLast((value) => value.includes("Generated request with context."))!;
      for (const [kind, , content] of kinds) assert.match(prompt, content, `${kind} reached the agent`);
    } finally { await fixture.close(); }
  });
}

test("a message its model can never take is refused with the reason at send, and sends once the user fixes it", limits, async () => {
  const fixture = await harnessFixture("claude"), { sdk } = fixture;
  try {
    const id = await fixture.chat(), big = join(fixture.directory, "generated-big"); await mkdir(big);
    for (let index = 0; index < 8; index++) await writeFile(join(big, `part-${index}.txt`), `${"Generated filler. ".repeat(7000)}\n`);
    await sdk.attachments.folder(id, big, (await sdk.attachments.folderPreview(id, big)).preview.digest, true);
    await assert.rejects(fixture.send(id, "Generated oversized request."), /KiB of text\. Claude Agent takes up to 900 KiB in one message\. Remove an attachment/);
    assert.deepEqual([fixture.session(id).queue.length, fixture.session(id).draft.text, fixture.session(id).draft.attachments.length], [0, "Generated oversized request.", 1]);

    // Held input is checked when it is sent, not when it is held.
    await sdk.command({ type: "message.send", sessionId: id, expectedRevision: fixture.session(id).draft.revision, delivery: "auto", held: true });
    const item = fixture.session(id).queue[0]!;
    await assert.rejects(sdk.prompts.sendNow(id, item.id), /Remove an attachment or choose a model on Moguri's own loop/);
    assert.equal(fixture.session(id).queue[0]?.held, true);
    await sdk.prompts.edit(id, item.id, item.text, []);
    await sdk.prompts.sendNow(id, item.id);
    const done = await fixture.settled(id);
    assert.deepEqual([done.status, done.lastError ?? null], ["completed", null]);
  } finally { await fixture.close(); }
});
test("an image without text reaches Claude Agent, and a model without image input refuses it at send", limits, async () => {
  const png = (await sharp({ create: { width: 12, height: 8, channels: 3, background: "#305030" } }).png().toBuffer()).toString("base64");
  const claude = await harnessFixture("claude");
  try {
    const id = await claude.chat();
    await claude.sdk.attachments.image(id, png); await claude.send(id, "");
    const done = await claude.settled(id);
    assert.deepEqual([done.status, done.lastError ?? null], ["completed", null]);
  } finally { await claude.close(); }
  const codex = await harnessFixture("codex");
  try {
    const id = await codex.chat();
    await codex.sdk.attachments.image(id, png);
    await assert.rejects(codex.send(id, "Generated image request."), /can't read images\. Remove the image or choose an image-capable model/);
    assert.deepEqual([codex.session(id).queue.length, codex.session(id).draft.attachments.length], [0, 1]);
  } finally { await codex.close(); }
});
