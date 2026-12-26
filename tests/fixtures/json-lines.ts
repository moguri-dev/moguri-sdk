import { readFile } from "node:fs/promises";

/** The entries of a JSON-lines log. A writer may be in the middle of appending a line, so only lines that end count. */
export async function readJsonLines<Entry = Record<string, unknown>>(path: string): Promise<Entry[]> {
  return (await readFile(path, "utf8")).split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line) as Entry);
}
