import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PHONE_COMMAND_TYPES, PHONE_PANE_COMMAND_TYPES, PROTOCOL_VERSION, phoneGithubTarget, phoneQueryViolation, phoneScopeViolation, type GithubPreview } from "../packages/protocol/src/index.ts";
import { githubApplicationFixture } from "./github-workflows-fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { globalEvents } from "./fixture.ts";

const owner = "owner@generated.invalid", identity = { repository: "generated-owner/fixture", account: "generated-owner" };
const scope = { env: "Local", projectId: "p", sessionId: "s" };

test("pane reads and changes are allowed one by one, and everything else is refused", () => {
  const read = (query: Record<string, unknown>) => phoneQueryViolation(query) === null;
  assert.ok(read({ type: "session.git", sessionId: "s", diff: true }));
  assert.ok(read({ type: "github.browse", scope, input: { resource: "files" } }));
  assert.ok(read({ type: "github.preview", scope, action: { kind: "github.pr.merge" } }));
  for (const query of [{ type: "settings.file.export" }, { type: "session.media", sessionId: "s", path: "a.png" }, { type: "github.repositories" }, { type: "github.history" }, { type: "git.read", scope },
    { type: "activity.list", sessionId: "s" }, { type: "github.project", scope: { env: "Local", projectId: "p" } }, { type: "github.browse", scope, input: { resource: "logs" } },
    { type: "github.browse", scope, input: { resource: "settings" } }, { type: "github.preview", scope, action: { kind: "git.push", forceWithLease: true } }, { type: "github.preview", scope, action: { kind: "git.commit" } }, { type: "github.preview", scope, action: { kind: "github.repo.settings" } }, {}]) {
    assert.ok(phoneQueryViolation(query), JSON.stringify(query));
  }
  const send = (command: { type: string } & Record<string, unknown>) => phoneScopeViolation(command) === null;
  assert.deepEqual(PHONE_PANE_COMMAND_TYPES.filter((type) => !PHONE_COMMAND_TYPES.includes(type)), []);
  assert.ok(send({ type: "workflow.start", sessionId: "s", kind: "fix-ci", prompt: "x" }));
  assert.ok(send({ type: "session.organize", sessionId: "s", changes: { workItemUrl: null } }));
  assert.ok(send({ type: "workflow.start", sessionId: "s", kind: "pr-tour", prompt: "x" }));
  assert.ok(send({ type: "github.execute", scope, action: { kind: "github.pr.draft" } }));
  assert.ok(send({ type: "github.execute", scope, action: { kind: "git.push", remote: "origin", forceWithLease: false } }));
  const refused: ({ type: string } & Record<string, unknown>)[] = [{ type: "workflow.start", kind: "orchestrate" }, { type: "workflow.start", kind: "fix-ci", consumeDraft: { expectedRevision: 1 } },
    { type: "session.organize", changes: { title: "x" } }, { type: "session.organize", changes: { workItemId: "i", pinned: true } }, { type: "session.organize", changes: {} },
    { type: "session.side.prompt", prompt: "x" }, { type: "github.execute", scope, action: { kind: "git.push" } }, { type: "github.execute", scope, action: { kind: "git.remote.set" } },
    { type: "session.from-work", projectId: "p", prUrl: "https://github.com/generated-owner/fixture/pull/11" }, { type: "session.from-work", projectId: "p", issueId: "i", github: { repository: "generated-owner/fixture" } },
    { type: "github.execute", scope: { env: "Local", projectId: "p" }, action: { kind: "github.pr.merge" } }, { type: "github.execute", scope, action: { kind: "github.release.publish" } },
    { type: "settings.update" }, { type: "session.delete" }, { type: "session.resume" }, { type: "project.trust" }];
  for (const command of refused) assert.ok(phoneScopeViolation(command), JSON.stringify(command));
  const target = (action: Record<string, unknown>) => phoneGithubTarget({ type: "github.execute", action });
  assert.deepEqual(target({ kind: "git.push", remote: "origin" }), { remote: "origin" });
  assert.equal(target({ kind: "git.branch.create" }), "checkout");
  assert.equal(target({ kind: "github.pr.merge" }), null, "a change without a repository has no target and is refused");
});

test("a paired phone reviews a pull request with the desktop's confirmations, in the session's repository only", { timeout: ciTime(60_000) }, async () => {
  const f = await githubApplicationFixture();
  try {
    let status = (await f.sdk.application.phone.status()).gateway;
    await f.sdk.application.phone.configure({ enabled: true, allowedLogins: [owner] }, status.revision);
    status = (await f.sdk.application.phone.status()).gateway;
    const origin = `http://127.0.0.1:${status.listening!.port}`, headers = { "Tailscale-User-Login": owner, "Content-Type": "application/json" };
    const post = async (path: string, body: unknown, extra: Record<string, string> = {}) => {
      const response = await fetch(`${origin}${path}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> & { error?: { code: string; message: string } } };
    };
    const { code } = await f.sdk.application.phone.pair();
    const device = (await post("/phone/v1/pair", { code, deviceName: "Generated phone", protocolVersion: PROTOCOL_VERSION })).body as unknown as { deviceId: string; token: string };
    const session = { Authorization: `Bearer ${device.token}`, "X-Moguri-Profile": "default" };
    const query = (body: unknown) => post("/phone/v1/query", body, session);
    const command = (value: unknown) => post("/phone/v1/commands", { id: crypto.randomUUID(), profileId: "default", command: value }, session);

    // A phone that leaves a pane cancels its read by ID; an ID that is already done or belongs to nobody is not an error.
    assert.deepEqual((await post("/phone/v1/query-cancel", { requestId: crypto.randomUUID() }, session)).body, { requested: true });
    assert.equal((await post("/phone/v1/query-cancel", { requestId: "not-an-id" }, session)).status, 400);

    // Workspace reads need no terminal switch, but stay in the session's own root.
    await writeFile(join(f.root, "fixture.txt"), "generated change\n");
    const changes = await query({ type: "session.git", sessionId: f.sessionId, diff: true });
    assert.equal(changes.status, 200); assert.match(String(changes.body.diff), /\+generated change/);
    assert.equal((await query({ type: "session.file", sessionId: f.sessionId, path: "fixture.txt" })).body.text, "generated change\n");
    assert.notEqual((await query({ type: "session.file", sessionId: f.sessionId, path: "../state/state.sqlite" })).status, 200);
    assert.notEqual((await query({ type: "session.git", sessionId: "another-session", diff: true })).status, 200);
    assert.equal((await query({ type: "terminal.read", terminalId: "generated", offset: 0, limit: 10 })).body.error?.code, "phone_terminals_off");

    assert.equal((await query({ type: "github.project", scope: f.scope })).body.repository, identity.repository);
    const source = await query({ type: "github.source", scope: f.scope, source: { kind: "pull", ...identity, number: 11 } });
    assert.equal((source.body.item as { number: number }).number, 11);
    const labels = { resource: "labels", page: 1, perPage: 30 };
    assert.equal((await query({ type: "github.browse", scope: f.scope, input: { ...labels, ...identity } })).status, 200);
    const calls = f.calls.length;
    assert.equal((await query({ type: "github.browse", scope: f.scope, input: { ...labels, ...identity, repository: "generated-owner/another" } })).body.error?.code, "phone_scope");
    const action = { kind: "github.pr.draft", ...identity, number: 11, draft: false };
    assert.equal((await query({ type: "github.preview", scope: f.scope, action: { ...action, repository: "generated-owner/another" } })).body.error?.code, "phone_scope");
    assert.equal(f.calls.length, calls, "another repository is refused before GitHub is asked");

    const { preview } = (await query({ type: "github.preview", scope: f.scope, action })).body as unknown as { preview: GithubPreview };
    const execute = { type: "github.execute", scope: preview.document.scope, action: preview.document.action, expectedDigest: preview.digest, confirm: true };
    assert.ok(preview.document.confirmations.length > 0);
    assert.notEqual((await command({ ...execute, confirmations: [] })).status, 200, "the desktop's confirmations are required");
    assert.equal(f.workItem(11)?.draft, true);
    const started = await command({ ...execute, confirmations: preview.document.confirmations });
    assert.equal(started.status, 200);
    const operationId = String(started.body.id);
    await f.sdk.github.wait(operationId, { timeoutMs: ciTime(10_000) });
    assert.equal(f.workItem(11)?.draft, false);
    assert.equal(((await query({ type: "github.read", operationId })).body.operation as { status: string }).status, "completed");
    assert.equal((await query({ type: "github.read", operationId: "another-operation" })).body.error?.code, "phone_scope");
    assert.equal((await command({ type: "job.cancel", jobId: "another-job" })).body.error?.code, "phone_scope");
    const preflight = (change: Record<string, unknown>) => query({ type: "github.preview", scope: f.scope, action: change });
    assert.equal((await preflight({ kind: "git.push", remote: "another-remote", branch: "main", forceWithLease: false })).body.error?.code, "phone_scope");
    const branch = await preflight({ kind: "git.branch.create", branch: "generated-branch", start: "main", checkout: false });
    assert.equal(branch.status, 200, branch.body.error?.message ?? "");
    const from = { type: "session.from-work", projectId: f.projectId, github: { kind: "issue", number: 7, ...identity, expectedDigest: "0".repeat(64) } };
    assert.equal((await command({ ...from, github: { ...from.github, repository: "generated-owner/another" } })).body.error?.code, "phone_scope");

    const linked = await command({ type: "session.organize", sessionId: f.sessionId, expectedRevision: f.session().revision, changes: { workItemUrl: `https://github.com/${identity.repository}/issues/7` } });
    assert.equal(linked.status, 200, linked.body.error?.message ?? "");
    const admitted = globalEvents(f.service.store).flatMap((event) => event.event_type === "application.phone_command_admitted" ? [event.payload] : []);
    assert.ok(admitted.every((entry) => entry.deviceId === device.deviceId));
    assert.deepEqual(admitted.map((entry) => entry.commandType), ["github.execute", "github.execute", "session.organize"]);
  } finally { await f.close(); }
});
