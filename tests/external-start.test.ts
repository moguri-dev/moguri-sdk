import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { phoneExternalViolation, type ExternalSessionCommand, type Project } from "../packages/protocol/src/index.ts";
import { externalFixture, listed, NATIVE } from "./fixtures/external-sessions.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const start = (text: string, projectId = "generated-project"): ExternalSessionCommand => ({ type: "external.start", projectId, text });
const background = (cwd: string) => listed({ id: "7c5dcf5d", kind: "background", sessionId: NATIVE.background, cwd, state: "working", name: "Generated background" });

async function projectFixture(options: Parameters<typeof externalFixture>[0] = {}, settings: Parameters<typeof externalFixture>[1] = { enabled: true }) {
  const fixture = await externalFixture(options, settings), path = join(fixture.directory, "project");
  await mkdir(path);
  fixture.projects.push({ id: "generated-project", name: "Generated", path } as Project, { id: "generated-missing", name: "Missing", path: join(fixture.directory, "missing") } as Project);
  return { ...fixture, path, started: async () => (await fixture.calls()).filter((call) => call.args[0] !== "agents") };
}

test("a new Claude Code session starts in the project's folder and is the one the listing then shows", async () => {
  const fixture = await projectFixture();
  try {
    fixture.runtime.start();
    await fixture.list([listed(), background(fixture.path)]);
    const result = await fixture.runtime.execute(start("  Fix the generated parser\nand test it.  "), fixture.finish);
    const [call, ...others] = await fixture.started();
    assert.deepEqual([call?.args, call?.cwd.endsWith("project"), call?.managed, others.length], [["--bg", "Fix the generated parser\nand test it."], true, null, 0]);
    const session = fixture.external().sessions.find((entry) => entry.id === result.id);
    assert.deepEqual([session?.nativeId, session?.background, session?.projectId], [NATIVE.background, true, "generated-project"]);
    assert.ok(!JSON.stringify(fixture.events).includes("Fix the generated parser"), "the prompt is Claude Code's, not stored by Moguri");

    await fixture.runtime.execute(start("--dangerously-skip-permissions"), fixture.finish);
    assert.deepEqual((await fixture.started()).at(-1)?.args, ["--bg", " --dangerously-skip-permissions"], "a prompt is never read as an option");
    await fixture.list([]);
    assert.deepEqual(await fixture.runtime.execute(start("Generated unlisted"), fixture.finish), {}, "a session not listed yet has no id to open");
  } finally { await fixture.close(); }
});

test("a session that can't start says why, and one that may have started is not started again", async () => {
  const fixture = await projectFixture({ actionTimeoutMs: ciTime(700) });
  try {
    fixture.runtime.start();
    await assert.rejects(fixture.runtime.execute(start("generated", "generated-unknown"), fixture.finish), /not in this profile\. Nothing was started/);
    await assert.rejects(fixture.runtime.execute(start("generated", "generated-missing"), fixture.finish), /folder is not there any more\. Nothing was started/);
    await assert.rejects(fixture.runtime.execute(start("   "), fixture.finish), /Write the prompt first/);
    assert.deepEqual(await fixture.started(), []);
    await assert.rejects(fixture.runtime.execute(start("generated refusal"), fixture.finish), /did not start a session \(exit 1\): Workspace not trusted\. Run claude once in .*project, accept the folder/);
    const slow = fixture.runtime.execute(start("generated hang"), fixture.finish);
    await assert.rejects(fixture.runtime.execute(start("generated second"), fixture.finish), /still starting a session in this project/);
    await assert.rejects(slow, /does not know whether the session started\. Look for it under External/);
    assert.equal((await fixture.started()).filter((call) => call.args.at(-1) === "generated hang").length, 1);
  } finally { await fixture.close(); }
});

test("nothing starts while external sessions are off, or from a phone", async () => {
  const fixture = await projectFixture({}, { enabled: false });
  try {
    fixture.runtime.start();
    await assert.rejects(fixture.runtime.execute(start("generated"), fixture.finish), /Turn on external sessions first/);
    assert.deepEqual(await fixture.calls(), []);
    assert.match(phoneExternalViolation(start("generated")) ?? "", /starting a session and taking one over are done on your computer/);
  } finally { await fixture.close(); }
});
