import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { cacheRuntimeFiles, sdkSource } from "./build-cache.mjs";
import { readImageFiles, readOciImage } from "./oci-archive.mjs";

export const workerImageRecipe = "scripts/worker-image/Containerfile";
export const workerImageFiles = ["package.json", "package-lock.json", "dist/worker.mjs", "dist/remote-bridge.mjs", "dist/mcp-worker.mjs", "dist/data-worker.mjs", ...cacheRuntimeFiles];
export const workerImageRepository = "docker.io/library/moguri-worker";
const imageRoot = "opt/moguri", maximumArchive = 4 * 1024 ** 3;
const inlined = "@moguri-dev/decision";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** A manifest or lockfile for the worker image: the SDK's own, without the decision package its bundles already contain. The published SDK carries that package and its dependencies, so the image's npm installs the rest as ordinary packages. */
export function workerManifest(text) {
  const value = JSON.parse(text);
  for (const entry of [value, value.packages?.[""]]) if (entry) {
    if (entry.dependencies) delete entry.dependencies[inlined];
    delete entry.bundleDependencies;
  }
  if (value.packages) for (const path of Object.keys(value.packages)) {
    delete value.packages[path].inBundle;
    if (path === `node_modules/${inlined}` || path.startsWith(`node_modules/${inlined}/`)) delete value.packages[path];
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}
/** The exact inputs a worker image must contain: the pinned base, the recipe and every staged file. */
export async function workerImagePayload(protocol) {
  const containerfile = await readFile(sdkSource(workerImageRecipe), "utf8");
  const base = containerfile.match(/^FROM (docker\.io\/library\/node@sha256:[a-f0-9]{64})$/m)?.[1];
  if (!base) throw new Error("The workload needs one explicit digest-pinned Node base; no mutable tag was accepted.");
  const files = {};
  for (const file of workerImageFiles) files[file] = sha256(await readFile(sdkSource(file)));
  return { schemaVersion: 1, version: JSON.parse(await readFile(sdkSource("package.json"), "utf8")).version, protocol, base, recipeDigest: sha256(containerfile), files };
}
/**
 * Verifies a worker image built elsewhere against this SDK's own inputs, without a container runtime: the caller's expected image digest,
 * the archive bytes in the receipt, every OCI blob, linux/arm64, the launch configuration and the payload files inside the image layers.
 */
export async function verifyPrebuiltWorkerImage({ archive, receipt: receiptPath, digest, payload, directory, signal = AbortSignal.timeout(5 * 60_000) }) {
  if (!archive || !receiptPath) throw new Error("A prebuilt worker image needs both its OCI archive and its build receipt.");
  assert.match(digest ?? "", /^sha256:[a-f0-9]{64}$/, "Pass the exact image digest the build job reported. A digest read from the archive itself proves nothing.");
  const info = await lstat(archive);
  if (!info.isFile() || info.size > maximumArchive) throw new Error("The prebuilt worker image archive is not a bounded regular file.");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(receipt.status, "PASS", "The prebuilt worker image has no passing build receipt.");
  assert.equal(receipt.digest, digest, "The prebuilt receipt describes a different image digest.");
  assert.equal(receipt.image, `${workerImageRepository}@${digest}`, "The prebuilt receipt names a different image.");
  assert.equal(receipt.payload?.protocol, payload.protocol, "The prebuilt worker image was built for another Moguri protocol.");
  assert.deepEqual(receipt.payload, payload, "The prebuilt worker image was built from different SDK inputs. Build it from this exact SDK version.");
  assert.equal(info.size, receipt.archive?.bytes, "The prebuilt worker image archive has a different size than its receipt.");
  const image = await readOciImage({ archive, directory, signal });
  assert.equal(image.digest, digest, "The prebuilt worker image archive contains a different image.");
  const config = image.config.config ?? {};
  assert.deepEqual([config.Entrypoint, config.User, config.WorkingDir], [["/usr/local/bin/node", "/opt/moguri/dist/remote-bridge.mjs", "--foreground"], "node", "/workspace"],
    "The prebuilt worker image has a different launch configuration.");
  const files = await readImageFiles(image, ["payload.json", ...workerImageFiles].map((file) => `${imageRoot}/${file}`), signal);
  const embedded = files.get(`${imageRoot}/payload.json`);
  assert.ok(embedded, "The prebuilt worker image has no payload manifest.");
  assert.deepEqual(JSON.parse(embedded.toString("utf8")), payload, "The payload manifest inside the image differs from this SDK.");
  for (const file of workerImageFiles) {
    const bytes = files.get(`${imageRoot}/${file}`);
    assert.ok(bytes && sha256(bytes) === payload.files[file], `The worker image's ${file} differs from this SDK.`);
  }
  return { image, receipt };
}
