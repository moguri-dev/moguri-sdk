import { createHash } from "node:crypto";
import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { MoguriError } from "../../../packages/protocol/src/core.ts";
import { ASK_MOGURI_TOOLS } from "../../../packages/protocol/src/ask-moguri.ts";

export const discoveryTool: Tool = {
  name: "discover_tools",
  description: "Find tools for this turn by task or exact name. Empty query browses every permitted tool in pages. Returns metadata/digests; the schemas load as native functions on the next step, not in the result text. For CI, releases or later times use session_watch, never polling. Discovery never runs a tool or grants permission. If search misses, browse or use another query. Skills are discovered separately through skill tools.",
  parameters: Type.Object({
    query: Type.String({ maxLength: 200 }),
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 512 })),
  }, { additionalProperties: false }),
};
export const toolSchemaDigest = (tool: Tool): string => createHash("sha256").update(JSON.stringify(tool)).digest("hex");
const words = (text: string): string[] => text.toLowerCase().replaceAll("_", " ").match(/[a-z0-9]+/g) ?? [];

export function catalogForModel(catalog: Tool[], selected: string[]): Tool[] {
  if (selected.length > 64) throw new MoguriError("tool_catalog", "At most 64 tools may be selected for one turn.");
  const names = [...new Set(["ask_user", "task_progress", ...ASK_MOGURI_TOOLS, ...selected])];
  if (selected.some((name) => !catalog.some((tool) => tool.name === name))) throw new MoguriError("tool_unavailable", "A selected tool is no longer in this execution scope. Rediscover the current catalogue.");
  if (!catalog.some((tool) => tool.name === discoveryTool.name)) return catalog.slice();
  return [discoveryTool, ...names.flatMap((name) => catalog.filter((tool) => tool.name === name && name !== discoveryTool.name))];
}

export function discoverTools(catalog: Tool[], query: string, offset = 0) {
  if (!query.isWellFormed() || query.length > 200 || !Number.isSafeInteger(offset) || offset < 0 || offset > 512) {
    throw new MoguriError("tool_catalog", "Use a query up to 200 characters and a returned nonnegative page offset.");
  }
  const tokens = words(query);
  const ranked = catalog.filter((tool) => tool.name !== discoveryTool.name).map((tool) => {
    const name = words(tool.name), document = words(`${tool.name} ${tool.description} ${JSON.stringify(tool.parameters)}`);
    const score = tool.name === query.trim() ? 10000 : tokens.reduce((sum, token) => sum + (name.includes(token) ? 8 : document.includes(token) ? 1 : 0), 0);
    return { tool, score };
  }).filter((entry) => !tokens.length || entry.score > 0).sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name, "en"));
  if (offset > ranked.length) throw new MoguriError("tool_catalog", "This offset is outside the current catalogue result. Start a new search.");
  const selected: (Tool & { schemaDigest: string })[] = [];
  for (const { tool } of ranked.slice(offset, offset + 5)) {
    const entry = { ...tool, schemaDigest: toolSchemaDigest(tool) };
    if (Buffer.byteLength(JSON.stringify([...selected, entry])) > 15 * 1024) {
      if (!selected.length) throw new MoguriError("tool_catalog_limit", "This schema exceeds the discovery page limit. Its host must expose a smaller bounded schema; no partial schema was returned.");
      break;
    }
    selected.push(entry);
  }
  return { tools: selected, offset, nextOffset: offset + selected.length < ranked.length ? offset + selected.length : null, total: ranked.length, query };
}
