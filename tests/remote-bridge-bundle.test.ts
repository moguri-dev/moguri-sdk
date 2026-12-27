import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import test from "node:test";

test("the SSH bridge loads only native packages from node_modules, because every SSH command starts it anew", async () => {
  const source = await readFile("dist/remote-bridge.mjs", "utf8");
  const packages = [...source.matchAll(/^import\s*(?:[^"'()]*?\sfrom\s*)?["']([^"'.][^"']*)["']/gm)].map((match) => match[1]!).filter((name) => !isBuiltin(name));
  assert.deepEqual([...new Set(packages)].sort(), ["@napi-rs/keyring", "sqlite-vec"]);
});
