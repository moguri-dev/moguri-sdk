import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { prepareSpeech, prepareTranscribe } from "./prepare-speech.mjs";
import { buildCache, cacheImports, inlineDecision } from "./build-cache.mjs";
import { workerManifest } from "./worker-image-payload.mjs";
import { writeThirdPartyNotices } from "./third-party-notices.mjs";
import { tsc } from "./tool-commands.mjs";
import { dirname, relative, resolve, sep } from "node:path";

await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });
// Voice is not qualified on Windows, so no native speech runtime is downloaded or packaged there.
const speech = process.platform === "win32" ? null : await prepareSpeech(), transcribe = speech && await prepareTranscribe();
// npm pack drops symlinks, so the runtimes' versioned library links are copied as regular files.
if (speech) await cp(new URL("../.native/speech", import.meta.url), "dist/native/speech", { recursive: true, dereference: true });
if (speech) await cp(new URL("../.native/transcribe", import.meta.url), "dist/native/transcribe", { recursive: true, dereference: true });
const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
// The exact source commit, so About can name it. CI and release builds set MOGURI_BUILD_COMMIT; a local build reads Git.
const commit = (() => {
  if (process.env.MOGURI_BUILD_COMMIT) return process.env.MOGURI_BUILD_COMMIT;
  try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
})();
if (commit && !/^[a-f0-9]{40}$/.test(commit)) throw new Error("MOGURI_BUILD_COMMIT must be a full 40-character Git commit.");
const define = { __MOGURI_BUILD_VERSION__: JSON.stringify(version), __MOGURI_BUILD_COMMIT__: JSON.stringify(commit) };
await buildCache();
// D108: clients that bundle the Ask Moguri reference copy this exact source, so it needs no network and always matches the running code.
await Promise.all(["apps/service/src", ...["client", "protocol", "sdk"].map((name) => `packages/${name}/src`)].map((path) => cp(path, `dist/source/${path}`, { recursive: true })));
await mkdir("dist/worker-image", { recursive: true });
for (const manifest of ["package.json", "package-lock.json"]) await writeFile(`dist/worker-image/${manifest}`, workerManifest(await readFile(manifest, "utf8")));
const nodeSdkImports = {
  name: "moguri-node-sdk-location",
  setup(build) {
    build.onResolve({ filter: /\/packages\/sdk\/src\/node\.ts$/ }, ({ kind }) => {
      if (kind === "entry-point") return;
      // Node SDK runtime paths belong to dist/sdk, not an inlining client's import.meta.url.
      const path = relative(dirname(build.initialOptions.outfile), "dist/sdk/node.mjs").split(sep).join("/");
      return { path: path.startsWith(".") ? path : `./${path}`, external: true };
    });
  },
};
// The other entrypoints share the root bundle (which re-exports the protocol) instead of inlining their own copies,
// so clients that combine entrypoints load one MoguriSdk, protocol schema and error-class instance. The testing
// bundle also takes core.ts (MoguriError) from the root, because its in-process service throws errors that clients
// and tests compare with the root entry's class.
const sharedRoot = (modules = ["packages/sdk/src/index.ts", "packages/protocol/src/index.ts"]) => ({
  name: "moguri-shared-sdk-root",
  setup(build) {
    const roots = new Set(modules.map((path) => resolve(path)));
    const target = relative(dirname(build.initialOptions.outfile), "dist/sdk/index.mjs").split(sep).join("/");
    build.onResolve({ filter: /\.ts$/ }, ({ kind, path, resolveDir }) =>
      kind !== "entry-point" && roots.has(resolve(resolveDir, path)) ? { path: target.startsWith(".") ? target : `./${target}`, external: true } : undefined);
  },
});
const bundle = (options) => build({ ...options, metafile: true });
const nodeBuild = { bundle: true, platform: "node", format: "esm", target: "node26", packages: "external", define, plugins: [cacheImports, nodeSdkImports] };
const workerImageBuild = { ...nodeBuild, plugins: [...nodeBuild.plugins, inlineDecision] };
// Packages with native binaries, which must load from node_modules.
const nativePackages = ["@napi-rs/keyring", "sqlite-vec"];
// Lets CommonJS packages inside an ES module bundle call require().
const requireBanner = { js: "import { createRequire as __moguriCreateRequire } from 'node:module'; const require = __moguriCreateRequire(import.meta.url);" };
const bundled = await Promise.all([
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/main.ts"], outfile: "dist/service.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/update-installer.ts"], outfile: "dist/update-installer.mjs", packages: "bundle" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/bundle-tree.ts"], outfile: "dist/update-tools.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/sandbox-distribution.ts"], outfile: "dist/sandbox-tools.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/server.ts"], outfile: "dist/runtime.mjs" }),
  // Test support sits beside the service bundles because the service resolves its workers next to itself.
  bundle({ ...nodeBuild, entryPoints: ["packages/sdk/src/testing.ts"], outfile: "dist/testing.mjs",
    plugins: [...nodeBuild.plugins, sharedRoot(["packages/sdk/src/index.ts", "packages/protocol/src/index.ts", "packages/protocol/src/core.ts"])] }),
  bundle({ entryPoints: ["apps/service/src/worker.ts"], outfile: "dist/worker.mjs", bundle: true, platform: "node", format: "esm", target: "node26", packages: "external", plugins: [cacheImports, inlineDecision] }),
  bundle({ ...workerImageBuild, entryPoints: ["apps/service/src/mcp-worker.ts"], outfile: "dist/mcp-worker.mjs" }),
  // The Claude Agent SDK is a pinned devDependency bundled here; its optional bundled Claude binaries are stubbed out and never shipped.
  bundle({ entryPoints: ["apps/service/src/claude-agent-worker.ts"], outfile: "dist/claude-agent-worker.mjs", bundle: true, platform: "node", format: "esm", target: "node26", packages: "bundle",
    banner: requireBanner }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/harness-mcp.ts"], outfile: "dist/harness-mcp.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/codex-agent-worker.ts"], outfile: "dist/codex-agent-worker.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/acp-agent-worker.ts"], outfile: "dist/acp-agent-worker.mjs" }),
  // Every SSH command starts this bridge anew, so its packages are inlined: loading them as separate files took most of the start.
  bundle({ ...workerImageBuild, entryPoints: ["apps/service/src/remote-bridge.ts"], outfile: "dist/remote-bridge.mjs", packages: "bundle",
    external: nativePackages, banner: requireBanner }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/terminal-broker.ts"], outfile: "dist/terminal-broker.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/terminal-bridge.ts"], outfile: "dist/terminal-bridge.mjs" }),
  // Every document starts this worker anew, so its packages are inlined too. PDF.js loads only for a PDF, from node_modules with its data files.
  bundle({ ...workerImageBuild, entryPoints: ["apps/service/src/document-worker.ts"], outfile: "dist/document-worker.mjs", packages: "bundle",
    external: [...nativePackages, "pdfjs-dist"], banner: requireBanner }),
  bundle({ ...workerImageBuild, entryPoints: ["apps/service/src/data-worker.ts"], outfile: "dist/data-worker.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/playwright-worker.ts"], outfile: "dist/playwright-worker.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/speech-host.ts"], outfile: "dist/speech-host.mjs" }),
  bundle({ ...nodeBuild, entryPoints: ["apps/service/src/transcribe-host.ts"], outfile: "dist/transcribe-host.mjs" }),
  bundle({ entryPoints: ["packages/sdk/src/index.ts"], outfile: "dist/sdk/index.mjs", bundle: true, platform: "browser", format: "esm", target: "es2024", packages: "external", define }),
  bundle({ ...nodeBuild, entryPoints: ["packages/sdk/src/node.ts"], outfile: "dist/sdk/node.mjs", plugins: [...nodeBuild.plugins, sharedRoot()] }),
  bundle({ ...nodeBuild, entryPoints: ["packages/sdk/src/mcp-server.ts"], outfile: "dist/sdk/mcp.mjs", plugins: [...nodeBuild.plugins, sharedRoot()] }),
  bundle({ entryPoints: ["packages/sdk/src/react.ts"], outfile: "dist/sdk/react.mjs", bundle: true, platform: "browser", format: "esm", target: "es2024", packages: "external", plugins: [sharedRoot()] }),
]);
const bundledIds = bundled.flatMap((result) => [
  ...Object.keys(result?.metafile?.inputs ?? {}),
  ...[result].flat().flatMap((output) => output?.output ?? []).flatMap((chunk) => chunk.moduleIds ?? Object.keys(chunk.modules ?? {})),
]);
const notices = await writeThirdPartyNotices(bundledIds, "dist/THIRD_PARTY_NOTICES.md");
tsc(["-p", "tsconfig.sdk.json"], { stdio: "inherit" });
console.log(`Third-party notices: ${notices.length} bundled packages in dist/THIRD_PARTY_NOTICES.md.`);
console.log(`Built the SDK entrypoints/types, service, runtime and workers. ${speech ? `Pinned local speech runtimes: ${speech}, ${transcribe}. No model weights downloaded.` : "No speech runtime on Windows."}`);
