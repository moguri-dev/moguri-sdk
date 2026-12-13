import { lstat, readFile, readdir } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_CANDIDATES, configRank, type ConfigProvider, type ConfigScope, type DiscoveredConfig } from "../../../packages/protocol/src/config-discovery.ts";

export interface ConfigRoots { repository: string; workspace?: string | null; home?: string | null }
const MAX_INSTRUCTION_BYTES = 64 * 1024;

async function kind(path: string): Promise<"file" | "directory" | null> {
  try { const metadata = await lstat(path); return metadata.isFile() ? "file" : metadata.isDirectory() ? "directory" : null; }
  catch { return null; }
}
/**
 * Finds the agent configuration that exists under the repository, the folder that holds it and the user's home, strongest first.
 * `own` is the format of the tool that runs the model: that tool reads its own files by itself, so they are found but not applied.
 */
export const discoverConfig = async (roots: ConfigRoots, own: ConfigProvider | null = null): Promise<DiscoveredConfig[]> => discoverConfigSync(roots, own);
const kindSync = (path: string): "file" | "directory" | null => {
  try { const metadata = lstatSync(path); return metadata.isFile() ? "file" : metadata.isDirectory() ? "directory" : null; }
  catch { return null; }
};
export function discoverConfigSync(roots: ConfigRoots, own: ConfigProvider | null = null): DiscoveredConfig[] {
  const workspace = roots.workspace === undefined ? dirname(roots.repository) : roots.workspace, home = roots.home === undefined ? homedir() : roots.home;
  const scopes: [ConfigScope, string | null][] = [["repository", roots.repository], ["workspace", workspace && workspace !== roots.repository && workspace !== home ? workspace : null], ["global", home]];
  const found: DiscoveredConfig[] = [];
  for (const [scope, root] of scopes) {
    if (!root) continue;
    for (const candidate of CONFIG_CANDIDATES) {
      if (!candidate.scopes.includes(scope)) continue;
      const path = join(root, candidate.path);
      if (kindSync(path) !== (candidate.directory ? "directory" : "file")) continue;
      // Codex reads a repository's AGENTS.md by itself; Claude Code does not, so Moguri still applies it there.
      const native = candidate.provider === own || own === "codex" && candidate.provider === "neutral" && candidate.kind === "instructions";
      found.push({ provider: candidate.provider, kind: candidate.kind, scope, path, rank: configRank(candidate.provider, own),
        applied: candidate.kind === "instructions" && !native });
    }
  }
  const scopeOrder: ConfigScope[] = ["repository", "workspace", "global"];
  return found.sort((a, b) => a.rank - b.rank || scopeOrder.indexOf(a.scope) - scopeOrder.indexOf(b.scope) || a.path.localeCompare(b.path));
}
/** The text of each applied instruction source, strongest first: a file as it is, a folder as its Markdown files in name order. */
export async function appliedInstructions(configs: readonly DiscoveredConfig[], skip: ReadonlySet<string> = new Set()): Promise<{ path: string; provider: ConfigProvider; scope: ConfigScope; text: string }[]> {
  const result: { path: string; provider: ConfigProvider; scope: ConfigScope; text: string }[] = [];
  for (const config of configs) {
    if (!config.applied || skip.has(config.path)) continue;
    const files = await kind(config.path) === "directory" ?
      (await readdir(config.path)).filter((name) => /\.(?:md|mdc)$/i.test(name)).sort().slice(0, 32).map((name) => join(config.path, name)) : [config.path];
    for (const path of files) {
      try {
        const metadata = await lstat(path);
        if (!metadata.isFile() || metadata.size > MAX_INSTRUCTION_BYTES) continue;
        const text = (await readFile(path, "utf8")).trim();
        if (text) result.push({ path, provider: config.provider, scope: config.scope, text });
      } catch { /* unreadable instructions are skipped, never invented */ }
    }
  }
  return result;
}
