// A harness's MCP client for the generated harness stand-ins: starts the configured stdio command, as the real harnesses do.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function sessionTools({ command, args }) {
  const client = new Client({ name: "generated-harness", version: "1" });
  await client.connect(new StdioClientTransport({ command, args, stderr: "inherit" }));
  return {
    names: async () => (await client.listTools()).tools.map((tool) => tool.name),
    call: async (name, input) => {
      const result = await client.callTool({ name, arguments: input }, undefined, { timeout: 120_000 });
      return { text: result.content.map((block) => block.text ?? "").join("\n"), isError: result.isError === true };
    },
    close: () => client.close(),
  };
}
/** "... project-session NAME" in a generated prompt: the start input every stand-in sends. "unnamed" picks `generated-other` without the prompt naming it. */
export const projectSessionInput = (prompt) => {
  const name = prompt.slice(prompt.indexOf("project-session ") + 16).split("\n")[0].trim();
  return { project: name === "unnamed" ? "generated-other" : name, prompt: "Generated linked task." };
};
