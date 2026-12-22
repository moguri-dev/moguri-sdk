import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * Packs this checkout (or takes a given archive) and installs it into a new consumer project under `temporary`, the way an embedder
 * would: its own dependency tree, approved install scripts and a clean audit. Needs `npm run build` first.
 */
export async function installPackedSdk(temporary, archivePath) {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const archive = archivePath ? resolve(archivePath) :
    join(temporary, JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", temporary], { encoding: "utf8" }))[0].filename);
  const consumer = join(temporary, "consumer"), packageRoot = join(consumer, "node_modules", manifest.name);
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), JSON.stringify({
    name: "generated-moguri-sdk-consumer", private: true, type: "module",
    dependencies: { [manifest.name]: `file:${archive}` },
    allowScripts: { ...manifest.allowScripts, [manifest.name]: true },
  }));
  // The SDK depends on @moguri-dev/decision, so a consumer needs the same scope mapping as the SDK itself.
  await writeFile(join(consumer, ".npmrc"), "@moguri-dev:registry=https://npm.pkg.github.com\n");
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--no-progress"], { cwd: consumer, stdio: "inherit" });
  execFileSync("npm", ["install-scripts", "approve", manifest.name, "--no-allow-scripts-pin"], { cwd: consumer, stdio: "inherit" });
  execFileSync("npm", ["rebuild", manifest.name, "--no-fund", "--no-progress"], { cwd: consumer, stdio: "inherit" });
  execFileSync("npm", ["audit", "--audit-level=moderate"], { cwd: consumer, stdio: "inherit" });
  return { manifest, consumer, packageRoot };
}
