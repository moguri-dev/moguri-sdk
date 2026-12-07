import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture } from "./fixture.ts";

async function reference(directory: string, version: string) {
  const root = join(directory, `reference-${version}`);
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "VERSION"), `${version}\n`); await writeFile(join(root, "docs", "generated.md"), `Generated Moguri docs ${version}.\n`);
  return root;
}

test("ask Moguri starts an ordinary project-free chat in a private copy of the bundled docs and code", async () => {
  const fixture = await setupFixture();
  await fixture.service.close();
  const source = await reference(fixture.directory, "0.40.0");
  const { startService } = await import("../apps/service/src/server.ts");
  const service = await startService({ stateDir: join(fixture.directory, "ask-state"), provider: fixture.provider, retentionKey: fixture.retentionKey, platform: { reference: source } });
  const sdk = await new MoguriSdk(service.connection).ready();
  try {
    const created = await sdk.sessions.askMoguri();
    const session = service.controller.snapshot().sessions.find((value) => value.id === created.id)!;
    assert.deepEqual([session.kind, session.projectId, session.title, session.workspaceId], ["agent", null, "ask Moguri", null]);
    const root = await realpath(join(fixture.directory, "ask-state", "moguri-reference", "0.40.0"));
    assert.equal(session.homeRoot?.root, root);
    assert.equal(await readFile(join(root, "docs", "generated.md"), "utf8"), "Generated Moguri docs 0.40.0.\n");
    await writeFile(join(source, "docs", "generated.md"), "Changed source.\n");
    const second = await sdk.sessions.askMoguri(), again = service.controller.snapshot().sessions.find((value) => value.id === second.id)!;
    assert.deepEqual(again.homeRoot, session.homeRoot);
    assert.equal(await readFile(join(root, "docs", "generated.md"), "utf8"), "Generated Moguri docs 0.40.0.\n");
    await assert.rejects(() => sdk.command({ type: "session.create", projectId: fixture.session().projectId, reference: "moguri" }), /project-free chat/);
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("ask Moguri explains a build without bundled docs instead of falling back to Home", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const sessions = fixture.service.controller.snapshot().sessions.length;
    await assert.rejects(() => sdk.sessions.askMoguri(), /no bundled Moguri docs and code/);
    assert.equal(fixture.service.controller.snapshot().sessions.length, sessions);
  } finally { sdk.disconnect(); await fixture.close(); }
});
