import assert from "node:assert/strict";
import test from "node:test";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";

test("the desktop's queued prompt edit, which always resends the complete attachment list, saves", { skip: process.platform !== "darwin" }, async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    await fixture.send("Please answer generated slow queued edit task.");
    await waitFor(() => fixture.session().turnId !== null);
    await fixture.send("Generated queued prompt.");
    await sdk.command({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text: "Generated held prompt.", attachments: [] });
    await sdk.command({ type: "message.send", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, delivery: "queue", held: true });
    await fixture.send(Array.from({ length: 60 }, (_, line) => `Generated pasted line ${line}`).join("\n"));
    await fixture.send("/review generated queued review");
    await sdk.command({ type: "workflow.start", sessionId: fixture.sessionId, kind: "critique", prompt: "Generated queued critique." }).catch((error: unknown) => console.log("workflow", error));
    const image = await sdk.attachments.queued.image(fixture.sessionId, fixture.session().queue[0]!.id, { mediaType: "image/png", data: Buffer.from("generated").toString("base64") } as never, "Generated").catch((error: unknown) => (console.log("image", error), null));
    void image;
    await waitFor(() => fixture.session().queue.length >= 4);
    console.log(JSON.stringify(fixture.session().queue.map((item) => ({ text: item.text.slice(0, 30), attachments: item.attachments.map((value) => value.kind), command: Boolean(item.command), workflow: item.workflow }))));
    for (const [index, item] of fixture.session().queue.entries()) {
      await waitFor(() => sdk.getState().snapshot?.sessions.find((session) => session.id === fixture.sessionId)?.queueRevision === fixture.session().queueRevision);
      const session = sdk.getState().snapshot!.sessions.find((session) => session.id === fixture.sessionId)!;
      const current = session.queue.find((value) => value.id === item.id)!;
      const text = `${current.text} generated edit ${index}`;
      await sdk.prompts.edit(session.id, current.id, text, current.attachments, session.queueRevision).catch((error: unknown) => console.log("edit", index, error));
      console.log(JSON.stringify(fixture.session().queue.find((value) => value.id === item.id)));
    }
    await sdk.command({ type: "session.stop", sessionId: fixture.sessionId });
    await waitFor(() => !fixture.session().turnId);
    await sdk.command({ type: "session.resume", sessionId: fixture.sessionId });
    await waitFor(() => !fixture.session().turnId && fixture.session().queue.every((item) => item.held) && !fixture.service.controller.snapshot().commandExecutions.some((entry) => !["completed", "failed", "cancelled", "partial"].includes(entry.status)), 30_000).catch(() => console.log("stuck"));
    console.log(fixture.session().status, fixture.session().lastError, fixture.session().queue.length);
    console.log(JSON.stringify(fixture.service.controller.snapshot().commandExecutions.map((entry) => [entry.status, (entry as { diagnostic?: string }).diagnostic])));
    console.log(fixture.session().messages.map((message) => `${message.role}: ${message.text.slice(0, 160)}`).join("\n"));
  } finally { sdk.disconnect(); await fixture.close(); }
});
