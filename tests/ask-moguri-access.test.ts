import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudePolicyCall } from "../apps/service/src/claude-agent.ts";
import { codexPolicyCalls } from "../apps/service/src/codex-agent.ts";
import { envelope } from "../apps/service/src/controller.ts";
import { readMoguriGithub } from "../apps/service/src/moguri-github.ts";
import { moguriReadCommand } from "../apps/service/src/moguri-read-command.ts";
import { pathInRoot } from "../packages/client/src/private-files.ts";
import { waitFor } from "./fixture.ts";
import { harnessFixture } from "./fixtures/harness.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const folder = async () => realpath(await mkdtemp(join(tmpdir(), "moguri-generated-access-")));

test("a folder reported in another letter case is the same folder only when the disk says so", async () => {
  const directory = await folder(), root = join(directory, "Generated-Root"), other = join(directory, "generated-root");
  try {
    await mkdir(join(root, "docs"), { recursive: true });
    const same = existsSync(other);
    if (!same) await mkdir(other);
    assert.equal(pathInRoot(root, join(root, "docs", "a.md")), "docs/a.md"); assert.equal(pathInRoot(root, "docs/a.md"), "docs/a.md"); assert.equal(pathInRoot(root, root), "");
    assert.equal(pathInRoot(root, join(other, "docs", "a.md")), same ? "docs/a.md" : "../generated-root/docs/a.md");
    assert.equal(pathInRoot(root, other), same ? "" : "../generated-root");
    assert.equal(pathInRoot(root, `${other}-next/a.md`), "../generated-root-next/a.md"); assert.equal(pathInRoot(root, join(other, "..", "a.md")), "../a.md");
    const read = { id: "generated", name: "Read", arguments: { file_path: join(other, "docs", "a.md") } };
    assert.equal(claudePolicyCall(read, root).arguments.path, same ? "docs/a.md" : "../generated-root/docs/a.md");
    const write = { id: "generated", name: "file_change", arguments: { changes: [{ path: join(other, "a.md") }] } };
    assert.equal(codexPolicyCalls(write, root)[0]!.arguments.path, same ? "a.md" : "../generated-root/a.md");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("only commands that read and search the folder count as read-only", { skip: process.platform === "win32" }, async () => {
  const directory = await folder(), root = join(directory, "reference");
  try {
    await mkdir(join(root, "desktop"), { recursive: true }); await writeFile(join(directory, "private.txt"), "Generated private text.\n"); await writeFile(join(root, "README.md"), "Generated.\n");
    await symlink(join(directory, "private.txt"), join(root, "link.txt"));
    for (const command of [
      "pwd", "ls -la", "ls desktop sdk 2>/dev/null", "cat README.md", `cat ${join(root, "README.md")}`, "grep -rn 'theme|accent' desktop --include=*.md | head -20", 'grep -rniE "snooze|inbox" .', "grep -rn --include='*.{ts,tsx}' foo sdk",
      "rg -n --glob '!*.test.ts' 'defaultDecision' sdk | sort | head -n 5", "find . -name '*.md' -not -path '*/node_modules/*' -type f", "find desktop \\( -name a -o -name b \\)", "cd desktop && ls docs/*.md", "sed -n '10,40p' README.md", "sed -n 5p README.md",
      "wc -l README.md; head -40 README.md", "grep -rn 'a$' . || echo none", 'grep -n "price: $" README.md', `/bin/zsh -lc 'rg -n "theme" desktop'`, "bash -c 'cat README.md'", "ls ; pwd ;",
    ]) assert.equal(moguriReadCommand(command, root), true, command);
    for (const command of [
      "", "   ", "echo changed > README.md", "cat README.md >> out", "cat < README.md", "cat ../private.txt", "cat /etc/hosts", `cat ${join(directory, "private.txt")}`, "cat link.txt", "cat ~/.ssh/config", "cat $HOME/x", 'cat "$HOME/x"', "cat `pwd`", "cat $(pwd)", 'echo "$(id)"',
      "ls /", "echo /*", "echo ../*", "echo .*", "grep -e /etc/* x", "grep x /etc/*", "grep -f /etc/hosts README.md", "grep -r x ..", "cd .. && ls", "cd / ; ls", "find / -name x", "find . -delete", "find . -name x -exec rm {} +", "find . -fprint out",
      "sort -o README.md README.md", "sort {-o,README.md}", "sort --compress-program=sh README.md", "rg --pre sh x", "rg --pre=sh x", "sed -i s/a/b/ README.md", "sed -n 'w out' README.md", "sed -n '1p;e id' README.md", "sed s/a/b/ README.md", "uniq README.md out", "tee out", "awk 1 README.md",
      "gh api repos/generated/repo", "curl https://generated.example", "node -e 1", "FOO=1 cat README.md", "cat README.md & rm README.md", "cat README.md\nrm README.md", "cat README.md && rm README.md", "ls | sh", "sh -c 'rm README.md'", "sh -c \"sh -c 'ls'\"", "env ls", "./ls", "=ls", "cat 'README.md", "tail -f README.md", "(ls)", "{ ls; }", "! ls", "ls && ", "| ls", "constructor", "cat .{.,x}/private.txt", "cat \\\n/etc/hosts",
    ]) assert.equal(moguriReadCommand(command, root), false, command);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
/** GitHub's public REST API with generated answers. */
function github() {
  const requests: { url: URL; headers: Headers }[] = [];
  const release = (index: number) => ({ tag_name: `v0.${100 - index}.0`, published_at: "2026-01-01T00:00:00Z", html_url: "https://github.com/generated", body: "Generated notes.",
    assets: [{ name: "Generated.dmg", download_count: 3 }, { name: "Generated.dmg.sha256", download_count: 90 }, { name: "attestation.json", download_count: 90 }] });
  const issue = { number: 7, title: "Generated issue", state: "open", comments: 1, labels: [{ name: "bug" }], body: "Generated body.", html_url: "https://github.com/generated/7" };
  const fetcher = (async (input: string, init: RequestInit) => {
    const url = new URL(input); requests.push({ url, headers: new Headers(init.headers) });
    if (url.pathname.endsWith("/releases")) return json(Number(url.searchParams.get("page") ?? 1) === 1 ? Array.from({ length: Number(url.searchParams.get("per_page")) }, (_, index) => release(index)) : [release(50)]);
    if (url.pathname === "/search/issues") return json({ total_count: 1, items: [issue] });
    if (url.pathname.endsWith("/comments")) return json([{ user: { login: "generated-user" }, body: "Generated comment." }]);
    if (url.pathname.endsWith("/issues/7")) return json(issue);
    if (url.pathname.endsWith("/issues/8")) return json({ message: "rate limited" }, 429);
    return json({ stargazers_count: 12, forks_count: 2, subscribers_count: 1, open_issues_count: 4 });
  }) as typeof fetch;
  return { requests, fetcher };
}

test("GitHub reads stay in Moguri's repositories and carry no account", async () => {
  const { requests, fetcher } = github(), signal = AbortSignal.timeout(10_000);
  const overview = await readMoguriGithub({ repository: "moguri", view: "overview" }, signal, fetcher);
  assert.deepEqual([overview.repository, overview.stars, overview.forks, overview.releases, overview.downloads, overview.allReleasesRead], ["moguri-dev/moguri", 12, 2, 31, 93, true]);
  const found = await readMoguriGithub({ repository: "moguri-sdk", view: "issues", state: "open", query: "inbox repo:generated/private user:someone snooze" }, signal, fetcher);
  assert.equal(found.total, 1); assert.equal(requests.at(-1)!.url.searchParams.get("q"), "repo:moguri-dev/moguri-sdk is:issue is:open inbox snooze");
  const item = await readMoguriGithub({ repository: "moguri", view: "item", number: 7 }, signal, fetcher) as { body: string; firstComments: { body: string }[] };
  assert.deepEqual([item.body, item.firstComments[0]!.body], ["Generated body.", "Generated comment."]);
  await assert.rejects(readMoguriGithub({ repository: "moguri", view: "item" }, signal, fetcher), /number of the issue/);
  await assert.rejects(readMoguriGithub({ repository: "moguri", view: "item", number: 8 }, signal, fetcher), /HTTP 429 \(rate limited\).*60 reads an hour/);
  for (const { url, headers } of requests) { assert.equal(url.origin, "https://api.github.com"); assert.equal(headers.get("authorization"), null); assert.match(decodeURIComponent(url.href), /moguri-dev\/moguri/); }
});

test("Claude Agent reads, searches and asks GitHub in an Ask Moguri chat, and still can't write", { timeout: ciTime(90_000) }, async () => {
  const source = await folder(), { fetcher } = github();
  await writeFile(join(source, "VERSION"), "0.40.0\n"); await writeFile(join(source, "README.md"), "Generated Moguri docs.\n");
  const fixture = await harnessFixture("claude stream-json", { reference: source, integrations: { fetch: fetcher } }), { controller } = fixture.service;
  try {
    // On a disk that ignores letter case, Claude Code then reports another spelling than the one Moguri stored.
    if (process.platform === "darwin") await mkdir(join(fixture.directory, "state", "Moguri-Reference"), { mode: 0o700 });
    const id = (await controller.dispatch(envelope({ type: "session.create", projectId: null, reference: "moguri", overrides: { modelId: fixture.modelId } }))).id!;
    const session = () => controller.snapshot().sessions.find((value) => value.id === id)!;
    await controller.dispatch(envelope({ type: "draft.save", sessionId: id, expectedRevision: session().draft.revision, text: "generated claude ask-moguri reads", attachments: [] }));
    await controller.dispatch(envelope({ type: "message.send", sessionId: id, expectedRevision: session().draft.revision, delivery: "queue" }));
    const reply = await waitFor(() => !session().turnId && session().messages.findLast((message) => message.text.startsWith("Generated reads: ")), 30_000);
    const { answers, github: facts } = JSON.parse(reply.text.slice("Generated reads: ".length));
    assert.deepEqual(answers, { absolute: true, relative: true, outside: false, search: true, loader: true, write: false, network: false, github: true });
    assert.equal(facts.stars, 12); assert.equal(session().status, "completed", session().lastError ?? "");
  } finally { await fixture.close(); await rm(source, { recursive: true, force: true }); }
});
