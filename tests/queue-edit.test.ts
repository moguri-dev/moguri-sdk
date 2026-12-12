import assert from "node:assert/strict";
import test from "node:test";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";

test("editing a queued prompt survives another prompt being claimed meanwhile, but not a change to that prompt", { skip: process.platform !== "darwin" }, async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    await fixture.send("Please answer generated slow queued edit task.");
    await waitFor(() => fixture.session().turnId !== null);
    await fixture.send("Generated first queued prompt.");
    await fixture.send("Generated second queued prompt.");
    const [first, second] = fixture.session().queue;
    // The desktop opens the editor on the second prompt at this revision.
    const opened = fixture.session().queueRevision;
    // Meanwhile the first prompt leaves the queue, as when the running turn finishes and the next one starts.
    await sdk.command({ type: "queue.remove", sessionId: fixture.sessionId, messageId: first!.id, expectedRevision: fixture.session().queueRevision });
    assert.notEqual(fixture.session().queueRevision, opened);
    await sdk.prompts.edit(fixture.sessionId, second!.id, "Generated second prompt, edited.", second!.attachments, opened);
    assert.equal(fixture.session().queue.find((item) => item.id === second!.id)?.text, "Generated second prompt, edited.");
    // Another client's edit of the same prompt still conflicts with the stale editor, and so does a revision from the future.
    await assert.rejects(sdk.prompts.edit(fixture.sessionId, second!.id, "Generated stale overwrite.", second!.attachments, opened), /changed in another client/);
    await assert.rejects(sdk.prompts.edit(fixture.sessionId, second!.id, "Generated future edit.", second!.attachments, fixture.session().queueRevision + 1), /changed in another client/);
    assert.equal(fixture.session().queue.find((item) => item.id === second!.id)?.text, "Generated second prompt, edited.");
    // Reorder still needs the exact whole-queue revision.
    await assert.rejects(sdk.command({ type: "queue.reorder", sessionId: fixture.sessionId, messageIds: [second!.id], expectedRevision: opened }), /Another client changed/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("queue.add queues prompts and slash commands at the exact queue revision without reading or changing the saved draft", { skip: process.platform !== "darwin" }, async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    await fixture.send("Please answer generated slow direct queue task.");
    await waitFor(() => fixture.session().turnId !== null);
    await sdk.command({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text: "Generated unsent draft.", attachments: [] });
    const draft = structuredClone(fixture.session().draft), revision = fixture.session().queueRevision;
    const held = await sdk.prompts.add(fixture.sessionId, "Generated held direct prompt.", { held: true, client: "tui" });
    await assert.rejects(sdk.prompts.add(fixture.sessionId, "Generated stale prompt.", { expectedRevision: revision }), /changed|revision/i);
    const queued = await sdk.prompts.add(fixture.sessionId, "Generated queued direct prompt.");
    const command = await sdk.prompts.add(fixture.sessionId, "/review generated direct command");
    await assert.rejects(sdk.prompts.add(fixture.sessionId, "/stop"), /can't be queued/);
    await assert.rejects(sdk.prompts.add(fixture.sessionId, "/"), /complete slash command/);
    const queue = fixture.session().queue;
    assert.equal(queue.find((item) => item.id === held.id)?.held, true);
    assert.equal(queue.find((item) => item.id === queued.id)?.text, "Generated queued direct prompt.");
    assert.equal(queue.find((item) => item.id === command.id)?.command?.name, "review");
    assert.deepEqual(fixture.session().draft, draft, "the saved draft is untouched");
  } finally { sdk.disconnect(); await fixture.close(); }
});
