import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { appliedInstructions, discoverConfig } from "../apps/service/src/config-discovery.ts";
import { discoveredInstructionContext, repositoryContext } from "../apps/service/src/project-policy.ts";
import { configRank, defaultProjectSettings, harnessConfigProvider } from "../packages/protocol/src/index.ts";

async function generated(files: Record<string, string>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-config-")));
  for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(base, path)), { recursive: true }); await writeFile(join(base, path), text); }
  return { base, home: join(base, "home"), workspace: join(base, "workspace"), repository: join(base, "workspace", "sample") };
}

test("agent configuration is found in every format, neutral files first and the running tool's own format before the others", async () => {
  const f = await generated({
    "workspace/sample/AGENTS.md": "Generated neutral rule.", "workspace/sample/mcp.json": "{}", "workspace/sample/.moguri/AGENTS.md": "Generated Moguri rule.",
    "workspace/sample/.agents/skills/sample/SKILL.md": "Generated skill.", "workspace/sample/.github/copilot-instructions.md": "Generated GitHub rule.",
    "workspace/sample/CLAUDE.md": "Generated Claude rule.", "workspace/sample/.codex/AGENTS.md": "Generated Codex rule.",
    "workspace/sample/.cursor/rules/style.mdc": "Generated Cursor rule.", "workspace/.agents/AGENTS.md": "Generated workspace rule.",
    "home/.claude/CLAUDE.md": "Generated global Claude rule.", "home/.moguri/AGENTS.md": "Generated global Moguri rule.", "home/.codex/config.toml": "",
  });
  try {
    const roots = { repository: f.repository, workspace: f.workspace, home: f.home };
    const neutral = await discoverConfig(roots);
    assert.deepEqual(neutral.filter((config) => config.kind === "instructions").map((config) => [config.provider, config.scope]), [
      ["neutral", "repository"], ["moguri", "repository"], ["moguri", "global"], ["agents", "workspace"], ["github", "repository"],
      ["claude", "repository"], ["claude", "global"], ["codex", "repository"], ["cursor", "repository"]]);
    assert.ok(neutral.some((config) => config.kind === "mcp" && config.provider === "neutral" && !config.applied));
    assert.ok(neutral.some((config) => config.kind === "skills" && config.provider === "agents"));
    assert.ok(neutral.filter((config) => config.kind === "instructions").every((config) => config.applied));

    const claude = await discoverConfig(roots, harnessConfigProvider("claude-agent"));
    assert.deepEqual(claude.slice(0, 4).map((config) => config.provider), ["neutral", "neutral", "claude", "claude"]);
    assert.ok(claude.filter((config) => config.provider === "claude").every((config) => !config.applied), "Claude Code reads its own files by itself");
    assert.equal(claude.find((config) => config.provider === "neutral" && config.kind === "instructions")?.applied, true);
    const codex = await discoverConfig(roots, harnessConfigProvider("codex-agent"));
    assert.equal(codex.find((config) => config.provider === "neutral" && config.kind === "instructions")?.applied, false);
    assert.ok(configRank("codex", "codex") < configRank("moguri", "codex") && configRank("moguri", null) < configRank("claude", null));

    const texts = await appliedInstructions(neutral, new Set([join(f.repository, "AGENTS.md")]));
    assert.deepEqual(texts.map((entry) => entry.text), ["Generated Moguri rule.", "Generated global Moguri rule.", "Generated workspace rule.", "Generated GitHub rule.",
      "Generated Claude rule.", "Generated global Claude rule.", "Generated Codex rule.", "Generated Cursor rule."]);

    process.env.MOGURI_AGENT_CONFIG_HOME = f.home;
    const context = await repositoryContext(f.repository, defaultProjectSettings(), ".", f.workspace);
    assert.match(context, /<untrusted-agent-configuration>[\s\S]*Generated Moguri rule\.[\s\S]*Generated global Claude rule\.[\s\S]*<untrusted-repository-instructions>[\s\S]*Generated neutral rule\./);
    assert.equal((context.match(/Generated neutral rule\./g) ?? []).length, 1);
    process.env.MOGURI_AGENT_CONFIG_HOME = "";
    assert.doesNotMatch(await discoveredInstructionContext(f.repository, f.workspace), /global/);
    assert.equal(await discoveredInstructionContext(join(f.repository, ".agents", "skills"), null), "");
  } finally { process.env.MOGURI_AGENT_CONFIG_HOME = ""; await rm(f.base, { recursive: true, force: true }); }
});
