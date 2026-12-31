import assert from "node:assert/strict";
import test from "node:test";
import { ProjectIntegrations } from "../apps/service/src/project-integrations.ts";
import { arrangeGithubFeed, createdPullRequests, phoneQueryViolation, type PublicMessage } from "../packages/sdk/src/index.ts";

const HEAD = "a".repeat(40), PULL = "https://github.com/generated-owner/generated-repo/pull/7", ISSUE = "https://github.com/generated-owner/generated-repo/issues/3";
const vault = { read: async () => null, write: async () => {}, remove: async () => {} };
function reader(answers: Record<string, unknown>) {
  const reads: string[] = [];
  return { reads, integrations: new ProjectIntegrations(vault, { fetch: async (input) => {
    const path = String(input).replace("https://api.github.com/", ""); reads.push(path);
    const answer = answers[path.split("?")[0]!];
    return answer === undefined ? new Response("{}", { status: 404 }) : Response.json(answer);
  } }) };
}
const pull = { number: 7, html_url: PULL, title: "Generated title", body: "x".repeat(5000), state: "open", draft: true, merged: false, merged_at: null, user: { login: "generated-user" }, updated_at: "2026-01-02T10:00:00Z",
  additions: 12, deletions: 3, changed_files: 2, comments: 1, head: { sha: HEAD, ref: "generated-branch" }, base: { ref: "main" }, mergeable: true, mergeable_state: "draft", labels: [{ name: "generated" }] };

test("a pull request card has its state, size, checks and a bounded text, and one read serves repeats", async () => {
  const { reads, integrations } = reader({ "repos/generated-owner/generated-repo/pulls/7": pull,
    [`repos/generated-owner/generated-repo/commits/${HEAD}/check-runs`]: { total_count: 1, check_runs: [{ name: "unit", status: "completed", conclusion: "failure", head_sha: HEAD }] },
    [`repos/generated-owner/generated-repo/commits/${HEAD}/status`]: { total_count: 0, statuses: [] } });
  const card = await integrations.card(PULL, "public", null, AbortSignal.timeout(5000));
  const { readAt, text, ...rest } = card;
  assert.ok(Number.isFinite(Date.parse(readAt))); assert.equal(text.length, 2000);
  assert.deepEqual(rest, { kind: "pull", url: PULL, repository: "generated-owner/generated-repo", number: 7, title: "Generated title", state: "open", draft: true, author: "generated-user", updatedAt: "2026-01-02T10:00:00.000Z",
    labels: ["generated"], comments: 1, branch: "generated-branch", base: "main", additions: 12, deletions: 3, changedFiles: 2, checks: { total: 1, truncated: false, running: 0, failed: 1 } });
  const before = reads.length;
  assert.deepEqual(await integrations.card(`${PULL}/`, "public", null, AbortSignal.timeout(5000)), card);
  assert.equal(reads.length, before);
});
test("an issue card, and a pull request opened through its issue address stays an issue read", async () => {
  const issue = { number: 3, html_url: ISSUE, title: "Generated issue", body: null, state: "closed", state_reason: "completed", user: { login: "generated-user" }, updated_at: "2026-01-02T10:00:00Z", comments: 0, labels: ["plain"] };
  const { integrations } = reader({ "repos/generated-owner/generated-repo/issues/3": issue });
  const card = await integrations.card(ISSUE, "public", null, AbortSignal.timeout(5000));
  assert.deepEqual([card.kind, card.state, card.text, card.labels, card.checks, card.branch], ["issue", "closed", "", ["plain"], undefined, undefined]);
});
test("anything that is not an exact GitHub item, or answers for another one, is refused and not remembered", async () => {
  const { reads, integrations } = reader({ "repos/generated-owner/generated-repo/pulls/7": { ...pull, html_url: "https://github.com/generated-owner/generated-repo/pull/8", number: 8 } });
  for (const url of ["https://example.com/a/b/pull/1", "https://github.com/a/b", "http://github.com/a/b/pull/1"]) await assert.rejects(() => integrations.card(url, "public", null, AbortSignal.timeout(5000)), /github\.com|GitHub/);
  assert.equal(reads.length, 0);
  await assert.rejects(() => integrations.card(PULL, "public", null, AbortSignal.timeout(5000)), /did not verify/);
  await assert.rejects(() => integrations.card(PULL, "public", null, AbortSignal.timeout(5000)), /did not verify/);
  assert.equal(reads.length, 2, "a failure is read again");
});
test("the pull requests a chat opened come from its own gh pr create output, latest last", () => {
  const call = (id: string, command: string, output: string, outcome = "completed", name = "Bash"): PublicMessage[] => [
    { id: `m-${id}`, role: "assistant", text: "", timestamp: "2026-01-02T10:00:00.000Z", toolCalls: [{ id, name, arguments: { command }, harness: "claude-agent" }] } as unknown as PublicMessage,
    { id, role: "tool", text: output, timestamp: "2026-01-02T10:00:01.000Z", outcome } as unknown as PublicMessage];
  const url = (number: number) => `https://github.com/generated-owner/generated-repo/pull/${number}`;
  const messages = [...call("1", "gh pr create --draft --title x", `Creating...\n${url(1)}\n`), ...call("2", "gh pr list", url(99)), ...call("3", "cd x && gh pr create -f", `${url(2)}\nWarning: 1 uncommitted change\n`),
    ...call("4", "gh pr create", `a pull request already exists:\n${url(50)}`, "failed"), ...call("5", "gh pr create", url(1)),
    { id: "u", role: "user", text: `gh pr create ${url(77)}`, timestamp: "2026-01-02T10:00:00.000Z" } as unknown as PublicMessage];
  assert.deepEqual(createdPullRequests({ messages }), [url(2), url(1)]);
  assert.deepEqual(createdPullRequests({ messages: [] }), []);
});
test("a paired phone cannot read cards, which reach everything this computer's GitHub account can", () => {
  assert.match(phoneQueryViolation({ type: "github.card", url: PULL }) ?? "", /cannot read that/);
});

test("a project's feed tells updates from other pull requests, keeps alerts, and says which list failed", async () => {
  const base = "https://github.com/generated-owner/generated-repo", row = (number: number, login: string, day: number) => ({ number, html_url: `${base}/pull/${number}`, title: `Generated ${number}`, draft: number === 2, user: { login }, updated_at: `2026-01-0${day}T10:00:00Z` });
  const answers: Record<string, unknown> = { "repos/generated-owner/generated-repo/pulls": [row(1, "generated-user", 1), row(2, "dependabot[bot]", 3), { ...row(3, "generated-user", 2), html_url: "https://github.com/other/repo/pull/3" }],
    "repos/generated-owner/generated-repo/dependabot/alerts": [{ number: 4, html_url: `${base}/security/dependabot/4`, updated_at: "2026-01-02T10:00:00Z", security_advisory: { summary: "Generated advisory", severity: "high" }, dependency: { package: { name: "generated-package" } } }] };
  const integrations = new ProjectIntegrations(vault, { githubCliRead: async (endpoint) => { const answer = answers[endpoint.split("?")[0]!]; if (!answer) throw new Error("Generated refusal."); return answer; } });
  const read = () => integrations.feed("one", "generated-owner/generated-repo", ["dependabot[bot]"], "gh-cli", "/generated", AbortSignal.timeout(5000));
  const { items, problems } = await read();
  assert.deepEqual(problems, []); assert.deepEqual(items.map((item) => [item.kind, item.number]), [["pull", 1], ["dependency", 2], ["vulnerability", 4]], "another repository's address is dropped");
  assert.deepEqual(arrangeGithubFeed(items, { group: "none" })[0]!.items.map((item) => item.number), [2, 4, 1]);
  assert.deepEqual(arrangeGithubFeed(items, { group: "none", sort: "severity" })[0]!.items.map((item) => item.number), [4, 2, 1]);
  assert.deepEqual(arrangeGithubFeed(items, { group: "kind", kinds: ["vulnerability", "pull"] }).map((group) => group.key), ["vulnerability", "pull"]);
  assert.deepEqual(arrangeGithubFeed(items, { text: "generated-package" }).map((group) => [group.key, group.items.length]), [["one", 1]]);
  delete answers["repos/generated-owner/generated-repo/dependabot/alerts"];
  const partial = await read(); assert.equal(partial.items.length, 2); assert.deepEqual(partial.problems, [{ projectId: "one", list: "vulnerabilities", message: "Generated refusal." }]);
});
