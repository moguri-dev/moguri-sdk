import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { withRelatedPullRequests } from "../apps/service/src/group-pull-requests.ts";
import { git, groupGithubFixture } from "./fixtures/group-github.ts";
import { ciTime } from "./fixtures/time-scale.ts";

test("the related list is replaced in place and leaves the rest of the body alone", () => {
  const first = withRelatedPullRequests("Generated body.\n", [{ repo: "generated/web", number: 2 }]);
  assert.match(first, /^Generated body\.\n\n<!-- related-pull-requests -->\n### Related pull requests\n\n- generated\/web#2\n<!-- \/related-pull-requests -->$/);
  const edited = `${first}\n\nGenerated footer.`, second = withRelatedPullRequests(edited, [{ repo: "generated/web", number: 3 }]);
  assert.equal(second, edited.replace("#2", "#3"));
  assert.equal(withRelatedPullRequests(second, [{ repo: "generated/web", number: 3 }]), second);
  assert.equal(withRelatedPullRequests("Generated body.", []), "Generated body.");
});

test("every changed repository of a group chat gets one linked draft pull request, and running it again only adds new commits", { timeout: ciTime(90_000) }, async () => {
  const fixture = await groupGithubFixture();
  try {
    const { sdk } = fixture, id = await fixture.chat("Generated cross-repository change"), state = async () => (await sdk.sessions.groupPrs(id)).map((entry) => [entry.name, entry.state, entry.commits]);
    assert.deepEqual(await state(), [["generated-api", "unchanged", 0], ["generated-web", "unchanged", 0], ["generated-docs", "unchanged", 0]]);
    await fixture.commit(id, "generated-api", "api.txt"); await fixture.commit(id, "generated-web", "web.txt");
    await writeFile(join(fixture.root(id, "generated-web"), "loose.txt"), "Generated loose file.\n");
    assert.deepEqual(await state(), [["generated-api", "ready", 1], ["generated-web", "uncommitted", 1], ["generated-docs", "unchanged", 0]]);
    const text = { title: "Generated change", body: "<!-- Generated template note -->\nGenerated description." };
    await assert.rejects(() => sdk.sessions.openGroupPrs(id, text, true), (error: Error & { code?: string }) => error.code === "group_prs_uncommitted" && /generated-web/.test(error.message));
    assert.deepEqual([fixture.writes, git(fixture.bare("generated-api"), "branch", "--format=%(refname:short)")], [[], "main"], "nothing is pushed while a repository has uncommitted changes");
    git(fixture.root(id, "generated-web"), "add", "."); git(fixture.root(id, "generated-web"), "commit", "-q", "-m", "Generated loose file");

    const opened = await sdk.sessions.openGroupPrs(id, { ...text, repositories: undefined }, true);
    assert.deepEqual(opened.map((outcome) => [outcome.name, outcome.result, outcome.reason]), [["generated-api", "opened", null], ["generated-web", "opened", null], ["generated-docs", "unchanged", null]]);
    const [api] = fixture.pulls.get("generated-api")!, [web] = fixture.pulls.get("generated-web")!;
    assert.deepEqual([api!.draft, web!.draft, api!.base, fixture.pulls.get("generated-docs")!.length], [true, true, "main", 0]);
    assert.match(api!.body, new RegExp(`^<!-- Generated template note -->\nGenerated description\\.[\\s\\S]*- generated-owner/generated-web#${web!.number}\n`));
    assert.match(web!.body, new RegExp(`- generated-owner/generated-api#${api!.number}\n`));
    assert.deepEqual(fixture.session(id).prAssociations?.map((association) => [association.scope.projectId, association.pullRequest.number]),
      [[fixture.projects[0]!.id, api!.number], [fixture.projects[1]!.id, web!.number]]);

    fixture.writes.length = 0;
    assert.deepEqual((await sdk.sessions.openGroupPrs(id, text, true)).map((outcome) => outcome.result), ["current", "current", "unchanged"]);
    assert.deepEqual(fixture.writes, [], "a repeated request writes nothing");
    const newer = await fixture.commit(id, "generated-api", "more.txt"); await fixture.commit(id, "generated-docs", "docs.txt");
    assert.deepEqual((await sdk.sessions.groupPrs(id)).map((entry) => [entry.state, entry.behind]), [["open", true], ["open", false], ["ready", false]]);
    assert.deepEqual((await sdk.sessions.openGroupPrs(id, text, true)).map((outcome) => outcome.result), ["updated", "current", "opened"]);
    assert.equal(fixture.headSha("generated-api", api!.head), newer);
    assert.match(web!.body, /generated-docs#31/); assert.equal(web!.body.match(/Related pull requests/g)?.length, 1);
    assert.equal(fixture.session(id).prAssociations?.length, 3);
  } finally { await fixture.close(); }
});

test("a failure in one repository is reported for it alone, and a retry finishes the rest", { timeout: ciTime(90_000) }, async () => {
  const fixture = await groupGithubFixture(["generated-api", "generated-web"]);
  try {
    const { sdk } = fixture, id = await fixture.chat("Generated partial change"), text = { title: "Generated change", body: "" };
    await fixture.commit(id, "generated-api", "api.txt"); await fixture.commit(id, "generated-web", "web.txt");
    fixture.fail("generated-web");
    const partial = await sdk.sessions.openGroupPrs(id, text, true);
    assert.deepEqual(partial.map((outcome) => outcome.result), ["opened", "failed"]); assert.ok(partial[1]!.reason);
    fixture.fail("generated-web", false);
    const retried = await sdk.sessions.openGroupPrs(id, { ...text, repositories: [{ repository: "generated-web", title: "Generated web part" }] }, true);
    assert.deepEqual(retried.map((outcome) => [outcome.name, outcome.result]), [["generated-web", "opened"]]);
    assert.equal(fixture.pulls.get("generated-web")![0]!.title, "Generated web part");
    assert.match(fixture.pulls.get("generated-api")![0]!.body, /generated-web#21/);
    await assert.rejects(() => sdk.sessions.openGroupPrs(id, { ...text, repositories: [{ repository: "generated-missing" }] }, true), { code: "group_prs_repository" });
  } finally { await fixture.close(); }
});

test("two chats of one group have their own branches and pull requests, and a deny rule stops every repository", { timeout: ciTime(90_000) }, async () => {
  const fixture = await groupGithubFixture(["generated-api", "generated-web"]);
  try {
    const { sdk } = fixture, first = await fixture.chat("Generated first"), second = await fixture.chat("Generated second"), text = { title: "Generated change", body: "" };
    const bindings = (id: string) => fixture.session(id).repositories!.map((binding) => binding.workspaceId!);
    assert.equal(new Set([...bindings(first), ...bindings(second)]).size, 4, "no worktree is shared");
    await fixture.commit(first, "generated-api", "first.txt"); await fixture.commit(second, "generated-api", "second.txt");
    await sdk.sessions.openGroupPrs(first, text, true); await sdk.sessions.openGroupPrs(second, text, true);
    const pulls = fixture.pulls.get("generated-api")!;
    assert.deepEqual([pulls.length, new Set(pulls.map((pull) => pull.head)).size], [2, 2]);
    assert.deepEqual([first, second].map((id) => fixture.session(id).prAssociations!.map((association) => association.pullRequest.number)), [[pulls[0]!.number], [pulls[1]!.number]]);
    const settings = sdk.settings.get()!, { permissions } = settings.values;
    await sdk.settings.update({ ...settings.values, permissions: { ...permissions, tools: [...permissions.tools, { id: "generated-deny", tool: "git_write", decision: "deny", pathPrefix: "" }] } }, settings.revision);
    await fixture.commit(first, "generated-web", "denied.txt");
    const denied = await sdk.sessions.openGroupPrs(first, text, true);
    assert.equal(denied.find((outcome) => outcome.name === "generated-web")?.result, "failed");
    assert.deepEqual([fixture.pulls.get("generated-web")!.length, git(fixture.bare("generated-web"), "branch", "--format=%(refname:short)")], [0, "main"]);
  } finally { await fixture.close(); }
});
