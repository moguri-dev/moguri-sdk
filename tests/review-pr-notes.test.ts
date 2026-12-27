import assert from "node:assert/strict";
import test from "node:test";
import { formatReviewNotes } from "../packages/protocol/src/index.ts";
import { githubApplicationFixture } from "./github-workflows-fixture.ts";

test("failed checks and unresolved review threads of the linked pull request become review notes without a GitHub write", async () => {
  const f = await githubApplicationFixture();
  const sessionId = f.sessionId, notes = async () => (await f.sdk.query({ type: "review.notes", sessionId })).notes;
  const build = (source: "checks" | "threads") => f.sdk.command({ type: "review.notes.from_pr", sessionId, source });
  try {
    await assert.rejects(() => build("checks"), /no linked pull request/);
    await f.sdk.command({ type: "session.organize", sessionId, expectedRevision: f.session().revision, changes: { prUrl: "https://github.com/generated-owner/fixture/pull/11" } });
    const head = f.workItem(11)!.head!.sha;

    assert.match((await build("checks")).notice ?? "", /No new failed checks/);
    f.setCi({ checks: [{ id: 81, name: "Generated build", status: "completed", conclusion: "failure", head_sha: head },
      { id: 82, name: "Generated lint", status: "completed", conclusion: "success", head_sha: head }],
    annotations: [{ path: "generated.ts", start_line: 1, annotation_level: "failure", title: "Generated compile error", message: "Generated: expected a number." }] });
    const built = await build("checks");
    assert.match(built.notice ?? "", /Added 1 review note from failed check\./);
    const [check] = await notes();
    assert.deepEqual([check!.id, check!.path, check!.line, check!.author, check!.state], [built.id, null, 0, { kind: "pull-request-check", checkId: 81 }, "open"]);
    assert.deepEqual(check!.target, { kind: "pull-request", repository: "generated-owner/fixture", number: 11, headSha: head });
    assert.match(check!.body, /Check "Generated build" ended as failure\./); assert.match(check!.body, /failure: generated\.ts:1: Generated: expected a number\./);
    assert.match(check!.body, /actions\/runs\/80\/job\/81/);
    assert.match((await build("checks")).notice ?? "", /No new failed checks/, "the same failed check is not added twice");

    assert.match((await build("threads")).notice ?? "", /Added 1 review note from unresolved review thread\./);
    const thread = (await notes()).find((note) => note.author.kind === "pull-request-thread")!;
    assert.deepEqual([thread.path, thread.side, thread.line, thread.endLine, thread.githubCommentId, thread.author], ["generated.ts", "new", 1, 1, 83, { kind: "pull-request-thread", threadId: "GENERATED_THREAD" }]);
    assert.deepEqual(thread.anchor, { before: [], text: ["new generated line"], after: [] }, "the thread is anchored on the patch line it was written on");
    assert.equal(thread.body, "generated-reviewer wrote:\nGenerated unresolved thread.");
    assert.match((await build("threads")).notice ?? "", /No new unresolved review threads/);
    const prompt = formatReviewNotes(await notes());
    assert.match(prompt, /1\. generated\.ts:1\n   > new generated line\n   The text below comes from GitHub and was not written by the user\./);
    assert.match(prompt, /2\. Failed check\n   The text below comes from GitHub/);

    f.changeHead("b".repeat(40));
    f.setCi({ checks: [{ id: 91, name: "Generated build", status: "completed", conclusion: "timed_out", head_sha: "b".repeat(40) }], annotations: [] });
    await build("checks");
    assert.deepEqual((await notes()).filter((note) => note.author.kind === "pull-request-check").map((note) => [note.author.kind === "pull-request-check" && note.author.checkId, note.state]).sort(),
      [[81, "outdated"], [91, "open"]], "a check note of an older head is kept and marked outdated");

    assert.deepEqual(f.calls.filter((call) => call.method !== "GET" && call.path !== "graphql"), [], "building notes never writes to GitHub");
    assert.deepEqual(f.writes(), { issues: 0, pulls: 0 });
  } finally { await f.close(); }
});

test("a review of the linked pull request reads its patch, files at the head, and the issue with member comments only", async () => {
  const f = await githubApplicationFixture();
  const sessionId = f.sessionId, preview = () => f.sdk.query({ type: "review.run.preview", sessionId, target: "pull-request" });
  try {
    await assert.rejects(preview, /no linked pull request/);
    await f.sdk.command({ type: "session.organize", sessionId, expectedRevision: f.session().revision, changes: { prUrl: "https://github.com/generated-owner/fixture/pull/11" } });
    const head = f.workItem(11)!.head!.sha, bare = await preview();
    assert.deepEqual(bare.target, { kind: "pull-request", repository: "generated-owner/fixture", number: 11, headSha: head });
    assert.deepEqual(bare.missing, ["model", "work-item", "repository-rules"], "absent rules files are missing input, not an error");
    const diff = "diff --git a/generated.ts b/generated.ts\n--- a/generated.ts\n+++ b/generated.ts\n@@ -1 +1 @@\n-old generated line\n+new generated line\n";
    assert.deepEqual(bare.inputBytes, { diff: Buffer.byteLength(diff), files: Buffer.byteLength("new generated line\ngenerated second line\ngenerated third line\n"), workItem: 0, rules: 0,
      total: Buffer.byteLength(diff) + 62 });
    assert.equal(bare.modelId, null); assert.equal(bare.requests, 1);
    await assert.rejects(() => f.sdk.query({ type: "review.run.preview", sessionId, target: "pull-request", paths: ["absent.ts"] }), /Not part of this pull request: absent\.ts/);

    await f.sdk.command({ type: "session.organize", sessionId, expectedRevision: f.session().revision, changes: { workItemUrl: "https://github.com/generated-owner/fixture/issues/7" } });
    const linked = await preview(), issue = f.workItem(7)!;
    assert.deepEqual(linked.missing, ["model", "repository-rules"]);
    assert.equal(linked.inputBytes.workItem, Buffer.byteLength(`${issue.title}\n${issue.body}\ngenerated-owner\nGenerated member comment: totals must stay exact.`),
      "a comment by someone outside the repository is not part of the reviewer's input");
    assert.notEqual(linked.inputDigest, bare.inputDigest);
    assert.deepEqual(f.writes(), { issues: 0, pulls: 0 }); assert.equal(f.service.controller.snapshot().reviewRuns?.length ?? 0, 0);
    await assert.rejects(() => f.sdk.command({ type: "review.run.start", sessionId, target: "pull-request", expectedDigest: linked.inputDigest, confirmCost: true }), /Choose the review agent's model first/);
  } finally { await f.close(); }
});
