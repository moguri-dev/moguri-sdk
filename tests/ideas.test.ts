import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { MoguriSdk, projectIdea, type Idea } from "../packages/sdk/src/index.ts";
import { mentionedProject } from "../apps/service/src/linked-project.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const at = "2030-01-01T10:00:00.000Z";
const idea = (changes: Partial<Idea> = {}): Idea => ({ version: 1, id: "generated-idea", revision: 0, profileId: "default", text: "Generated idea", projectId: null, status: "open", sessionId: null, createdAt: at, updatedAt: at, ...changes });
function repository(root: string, name: string, remote: string) {
  const path = join(root, name); mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", path]); execFileSync("git", ["-C", path, "remote", "add", "origin", remote]);
  execFileSync("git", ["-C", path, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "Generated"]);
  return path;
}

test("an idea starts open, keeps its order of revisions and is final once deleted", () => {
  assert.deepEqual(projectIdea(undefined, idea()), idea());
  assert.throws(() => projectIdea(undefined, idea({ status: "started", sessionId: "generated-chat" })), /idea/i);
  assert.throws(() => projectIdea(idea(), idea({ revision: 2 })), /idea/i);
  assert.throws(() => projectIdea(idea(), idea({ revision: 1, status: "started" })), /idea/i, "started work names its chat");
  const deleted = projectIdea(idea(), idea({ revision: 1, status: "deleted" }));
  assert.throws(() => projectIdea(deleted, idea({ revision: 2 })), /idea/i);
});

test("a project is found by @owner/repository, by @name or by a link, and only when one matches", async () => {
  const fixture = await setupFixture();
  try {
    const project = (id: string, name: string, remote: string) => ({ id, name, path: repository(fixture.directory, id, remote) });
    const projects = [project("one", "Generated App", "https://github.com/generated-owner/generated-app.git"), project("two", "tools", "git@github.com:generated-owner/generated-tools.git"),
      project("three", "tools", "https://github.com/other-owner/tools.git")];
    const found = (text: string) => mentionedProject(text, projects)?.id ?? null;
    assert.equal(found("Make @Generated-Owner/generated-app faster."), "one");
    assert.equal(found("@generated-app: add a menu"), "one", "the repository's name");
    assert.equal(found("for @Generated-App"), "one");
    assert.equal(found("See https://github.com/other-owner/tools/issues/4"), "three");
    assert.equal(found("@tools needs work"), null, "two projects match");
    assert.equal(found("@generated-owner/unknown needs work"), null);
    assert.equal(found("mail someone@generated-app.example"), null);
    assert.equal(found("`@generated-app` in code"), null);
    assert.equal(found("@generated-owner/generated-app and @other-owner/tools"), null);
  } finally { await fixture.close(); }
});

test("an idea is kept without a model call, and starting it sends it to a new chat of its project once", { timeout: ciTime(60_000) }, async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure();
    await sdk.projects.add(repository(fixture.directory, "generated-app", "https://github.com/generated-owner/generated-app.git"));
    await sdk.refresh();
    const projectId = sdk.getState().snapshot!.projects.find((value) => value.path.endsWith("generated-app"))!.id, requests = fixture.requests.length, sessions = sdk.getState().snapshot!.sessions.length;
    await assert.rejects(() => sdk.ideas.create("   "), /text/i);
    const { id } = await sdk.ideas.create("@generated-owner/generated-app add a dark theme");
    const free = await sdk.ideas.create("Write a poem", null);
    await sdk.refresh();
    assert.equal(sdk.ideas.get(id!).projectId, projectId); assert.equal(sdk.ideas.get(free.id!).projectId, null);
    await sdk.ideas.update(id!, { text: "Add a light theme" }); await sdk.refresh();
    assert.deepEqual([sdk.ideas.get(id!).text, sdk.ideas.get(id!).projectId], ["Add a light theme", projectId], "editing the text keeps the chosen project");
    await assert.rejects(() => sdk.ideas.update(id!, { text: "Stale" }, 0), /changed this idea/);
    await assert.rejects(() => sdk.ideas.update(id!, { projectId: "generated-missing" }), /project/i);
    assert.equal(fixture.requests.length, requests, "no model saw an idea");
    assert.equal(sdk.getState().snapshot!.sessions.length, sessions, "no chat was made");

    const { sessionId } = await sdk.ideas.start(id!, { overrides: { modelId: fixture.session().controls.modelId } }); await sdk.refresh();
    const session = await waitFor(() => { const value = fixture.service.controller.snapshot().sessions.find((entry) => entry.id === sessionId); return value?.messages.some((message) => message.role === "user") ? value : undefined; });
    assert.equal(session.projectId, projectId);
    assert.equal(session.messages.find((message) => message.role === "user")!.text, "Add a light theme");
    assert.deepEqual([sdk.ideas.get(id!).status, sdk.ideas.get(id!).sessionId], ["started", sessionId]);
    await assert.rejects(() => sdk.ideas.start(id!), /already started/);
    await sdk.ideas.reopen(id!); await sdk.refresh();
    assert.deepEqual([sdk.ideas.get(id!).status, sdk.ideas.get(id!).sessionId], ["open", null]);
    await sdk.ideas.delete(free.id!); await sdk.refresh();
    assert.deepEqual(sdk.ideas.list().map((value) => value.id), [id]);
  } finally { sdk.disconnect(); await fixture.close(); }
});
