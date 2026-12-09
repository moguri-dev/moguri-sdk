import test from "node:test";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { harnessFixture } from "./fixtures/harness.ts";

async function probe(fixture: { sessionId: string; session: () => import("../packages/protocol/src/index.ts").Session; service: { connection: import("../packages/client/src/index.ts").MoguriConnection } }, slow: string) {
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const send = async (text: string, delivery: "auto" | "queue", held = false) => {
    await sdk.command({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text, attachments: [] });
    await sdk.command({ type: "message.send", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, delivery, held }).catch((error: unknown) => console.log("send", text, error instanceof Error ? error.message : error));
  };
  await send(slow, "queue");
  await waitFor(() => fixture.session().turnId !== null);
  await send("Generated auto prompt.", "auto");
  await send("Generated held prompt.", "auto", true);
  await new Promise((resolve) => setTimeout(resolve, 300));
  console.log("queue", JSON.stringify(fixture.session().queue.map((item) => [item.delivery, item.held, item.text.slice(0, 60)])), fixture.session().turnId);
  for (const item of fixture.session().queue) {
    await waitFor(() => sdk.getState().snapshot?.sessions.find((session) => session.id === fixture.sessionId)?.queueRevision === fixture.session().queueRevision);
    const session = sdk.getState().snapshot!.sessions.find((session) => session.id === fixture.sessionId)!, current = session.queue.find((value) => value.id === item.id);
    if (!current) { console.log("gone", item.id); continue; }
    const staged = await sdk.attachments.queued.file(session.id, current.id, "fixture.txt").then((value) => [value.attachment], (error: unknown) => { console.log("STAGE FAILED", error instanceof Error ? error.message : error); return []; });
    const image = await sdk.attachments.queued.image(session.id, current.id, "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "Generated").then((value) => [value.attachment], (error: unknown) => { console.log("IMAGE FAILED", error instanceof Error ? error.message : error); return []; });
    const latest = sdk.getState().snapshot!.sessions.find((value) => value.id === fixture.sessionId)!;
    await sdk.prompts.edit(session.id, current.id, `${current.text} edited`, [...current.attachments, ...staged, ...image], latest.queueRevision).then(() => console.log("edited", current.delivery), (error: unknown) => console.log("EDIT FAILED", current.delivery, error instanceof Error ? `${(error as { code?: string }).code}: ${error.message}` : error));
  }
  sdk.disconnect();
}
test("probe moguri loop", async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  try { await fixture.configure(); await probe(fixture, "Please answer generated slow task."); } finally { await fixture.close(); }
});
test("probe claude agent", async () => {
  const fixture = await harnessFixture("claude stream-json");
  try { await probe(fixture, "generated claude hang"); } finally { await fixture.close(); }
});
