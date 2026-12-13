import { Type, type Static } from "typebox";
import type { AgentHarness } from "./agent-harness.ts";

/**
 * Protocol 132 (D99). Agent configuration Moguri finds on disk. `.moguri` is Moguri's own folder; `neutral` names tool-independent
 * files (`AGENTS.md`, `mcp.json`); the others belong to one tool. Global files live in the user's home, workspace files in the
 * folder that holds the repositories, repository files in the project root.
 */
export type ConfigProvider = "neutral" | "moguri" | "agents" | "github" | "claude" | "codex" | "cursor";
export type ConfigKind = "instructions" | "mcp" | "skills" | "commands";
export type ConfigScope = "global" | "workspace" | "repository";
export interface ConfigCandidate { provider: ConfigProvider; kind: ConfigKind; scopes: readonly ConfigScope[]; path: string; directory?: true }
export interface DiscoveredConfig {
  provider: ConfigProvider; kind: ConfigKind; scope: ConfigScope;
  /** Absolute path of the file or folder. */
  path: string;
  /** Lower is stronger. Neutral files come first, then the format of the model's own tool, then `.moguri`, then the rest. */
  rank: number;
  /** Instructions Moguri adds to the model's context itself; false for files the running tool reads by itself, MCP files and folders. */
  applied: boolean;
}
const all = ["global", "workspace", "repository"] as const, repo = ["repository"] as const, both = ["global", "repository"] as const;
/** Every location Moguri looks at, relative to the scope's folder. */
export const CONFIG_CANDIDATES: readonly ConfigCandidate[] = [
  { provider: "neutral", kind: "instructions", scopes: ["workspace", "repository"], path: "AGENTS.md" },
  { provider: "neutral", kind: "mcp", scopes: ["workspace", "repository"], path: "mcp.json" },
  { provider: "neutral", kind: "mcp", scopes: ["workspace", "repository"], path: ".mcp.json" },
  { provider: "moguri", kind: "instructions", scopes: all, path: ".moguri/AGENTS.md" },
  { provider: "moguri", kind: "mcp", scopes: all, path: ".moguri/mcp.json" },
  { provider: "moguri", kind: "skills", scopes: all, path: ".moguri/skills", directory: true },
  { provider: "agents", kind: "instructions", scopes: all, path: ".agents/AGENTS.md" },
  { provider: "agents", kind: "mcp", scopes: all, path: ".agents/mcp.json" },
  { provider: "agents", kind: "skills", scopes: all, path: ".agents/skills", directory: true },
  { provider: "github", kind: "instructions", scopes: repo, path: ".github/copilot-instructions.md" },
  { provider: "github", kind: "instructions", scopes: repo, path: ".github/instructions", directory: true },
  { provider: "github", kind: "skills", scopes: repo, path: ".github/skills", directory: true },
  { provider: "claude", kind: "instructions", scopes: repo, path: "CLAUDE.md" },
  { provider: "claude", kind: "instructions", scopes: both, path: ".claude/CLAUDE.md" },
  { provider: "claude", kind: "mcp", scopes: both, path: ".claude/settings.json" },
  { provider: "claude", kind: "skills", scopes: both, path: ".claude/skills", directory: true },
  { provider: "claude", kind: "commands", scopes: both, path: ".claude/commands", directory: true },
  { provider: "codex", kind: "instructions", scopes: both, path: ".codex/AGENTS.md" },
  { provider: "codex", kind: "mcp", scopes: both, path: ".codex/config.toml" },
  { provider: "codex", kind: "skills", scopes: both, path: ".codex/skills", directory: true },
  { provider: "cursor", kind: "instructions", scopes: repo, path: ".cursorrules" },
  { provider: "cursor", kind: "instructions", scopes: both, path: ".cursor/rules", directory: true },
  { provider: "cursor", kind: "mcp", scopes: both, path: ".cursor/mcp.json" },
];
/** The tool whose own format a harness reads by itself and therefore prefers. */
export const harnessConfigProvider = (harness: AgentHarness | null | undefined): ConfigProvider | null =>
  harness === "claude-agent" ? "claude" : harness === "codex-agent" ? "codex" : null;
/**
 * Precedence of a provider's files for the model in use: neutral first, then the running tool's own format, then `.moguri`,
 * `.agents`, `.github`, and last the formats of tools that are not running.
 */
export function configRank(provider: ConfigProvider, own: ConfigProvider | null): number {
  if (provider === "neutral") return 0;
  if (own && provider === own) return 1;
  const order: ConfigProvider[] = ["moguri", "agents", "github", "claude", "codex", "cursor"];
  return 2 + order.indexOf(provider);
}
export const ConfigDiscoveryQuerySchema = Type.Object({ type: Type.Literal("project.config.discover"), projectId: Type.String({ minLength: 1, maxLength: 128 }),
  /** The model whose tool decides which format is preferred; absent ranks every tool's format after `.moguri`. */
  modelId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) }, { additionalProperties: false });
export type ConfigDiscoveryQuery = Static<typeof ConfigDiscoveryQuerySchema>;
export type ConfigDiscoveryResponse = { type: "project.config.discover"; configs: DiscoveredConfig[] };
