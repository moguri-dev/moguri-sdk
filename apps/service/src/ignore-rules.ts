import { join } from "node:path";
import ignore from "ignore";
import { readProjectFile, readRegularFileSync, scopedPathSync } from "./files.ts";
import { relative } from "../../../packages/client/src/host-paths.ts";

export type IgnoreScope = { base: string; rules: ReturnType<typeof ignore> };
const protectedPaths = ignore().add([".git/", "node_modules/", ".moguri/", ".moguri-dependencies-*/", ".native/", "dist/", "release/", ".ssh/", ".aws/", ".env", ".env.*"]);
export function readIgnoreScopeSync(root: string, directory: string): IgnoreScope {
  const rules = ignore();
  try { rules.add(readRegularFileSync(scopedPathSync(root, relative(root, join(directory, ".gitignore"))), 128 * 1024).toString("utf8")); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  return { base: directory, rules };
}
export async function readIgnoreScope(root: string, directory: string): Promise<IgnoreScope> {
  const rules = ignore();
  try { rules.add((await readProjectFile(root, relative(root, join(directory, ".gitignore")))).text); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  return { base: directory, rules };
}
export function ignoredPath(root: string, absolute: string, directory: boolean, chain: IgnoreScope[]): boolean {
  const suffix = directory ? "/" : "";
  if (protectedPaths.ignores(relative(root, absolute) + suffix)) return true;
  let excluded = false;
  for (const scope of chain) {
    const match = scope.rules.test(relative(scope.base, absolute) + suffix);
    if (match.ignored) excluded = true;
    if (match.unignored) excluded = false;
  }
  return excluded;
}
