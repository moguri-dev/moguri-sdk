import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PINNED_SENDBOX as pinnedRelease, sandboxDistributionCacheKey, sandboxFileHash, extractSandboxRelease, inspectSandboxRelease, buildSandboxInstaller, readSandboxDistribution, sandboxImageArchive } from "../dist/sandbox-tools.mjs";
import { PROTOCOL_VERSION } from "../dist/sdk/index.mjs";
import { sdkSource } from "./build-cache.mjs";
import { extractLayout, readOciImage, writeOciArchive } from "./oci-archive.mjs";
import { APPLE_INIT, prepareAppleInitArchive } from "./prepare-apple-init.mjs";
import { verifyPrebuiltWorkerImage, workerImageFiles, workerImagePayload, workerImageRecipe, workerImageRepository } from "./worker-image-payload.mjs";

export { APPLE_INIT };

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inputs = [...workerImageFiles, workerImageRecipe];
const hashes = {};
for (const path of inputs) hashes[path] = sha(await readFile(sdkSource(path)));
const payloadDigest = sha(JSON.stringify(hashes));
const cacheKey = sha(JSON.stringify({ version: 3, worker: sandboxDistributionCacheKey(payloadDigest, pinnedRelease), appleInit: APPLE_INIT }));
const archiveName = `sendbox-${pinnedRelease.version}-macos-arm64.tar.gz`, archiveBytes = 18_065_441;
const root = resolve(".native/sandbox-distribution"); await mkdir(root, { recursive: true, mode: 0o700 });
const pointer = join(root, "current.json");

async function fetchPinnedArchive(path) {
  // SendBox moved to sendbox-dev/sendbox (D80, D81); the pinned vendor identity keeps the original name.
  let url = `https://github.com/sendbox-dev/sendbox/releases/download/v${pinnedRelease.version}/${archiveName}`;
  for (let index = 0; index < 4; index++) {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(120_000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("Location"); await response.body?.cancel();
      if (!location) throw new Error("The pinned public release redirect is missing.");
      const next = new URL(location, url);
      if (next.protocol !== "https:" || next.username || next.password || next.port ||
        !["release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(next.hostname)) throw new Error("Pinned release left the qualified GitHub HTTPS asset hosts.");
      url = next.href; continue;
    }
    if (!response.ok || !response.body) throw new Error(`Pinned public SendBox archive returned HTTP ${response.status}.`);
    const chunks = []; let bytes = 0;
    for await (const chunk of response.body) { bytes += chunk.length; if (bytes > archiveBytes) throw new Error("Pinned release exceeded its exact public byte count."); chunks.push(chunk); }
    if (bytes !== archiveBytes) throw new Error("Pinned release ended before its exact public byte count.");
    await writeFile(path, Buffer.concat(chunks), { flag: "wx", mode: 0o600 }); return;
  }
  throw new Error("Pinned release exceeded its redirect bound.");
}
const archiveIndex = (path) => JSON.parse(execFileSync("tar", ["-xOf", path, "index.json"], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 }));
/** Proves the init image through Apple's own store, then lets `container` write the combined archive. Needs a running Apple container service. */
async function saveWithAppleContainer(directory, imageArchive, image, init) {
  let initExport = join(directory, "apple-init.cached.oci.tar");
  try { execFileSync("container", ["image", "save", "--output", initExport, init.reference], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (error) {
    if (error.status !== 1 || !String(error.stderr).includes("Image not found")) throw error;
    execFileSync("container", ["image", "load", "--input", init.archive], { stdio: "inherit", timeout: 120_000 });
    initExport = join(directory, "apple-init.imported.oci.tar");
    execFileSync("container", ["image", "save", "--output", initExport, init.reference], { stdio: "inherit", timeout: 30_000 });
  }
  // The Apple CLI intentionally hides its configured init image from inspect/list.
  const installedInit = archiveIndex(initExport);
  assert.ok(Array.isArray(installedInit.manifests) && installedInit.manifests.length === 1);
  assert.equal(installedInit.manifests[0].digest, init.indexDigest, "The exact public runtime prerequisite changed; no image/default substitution.");
  assert.equal(installedInit.manifests[0].annotations?.["org.opencontainers.image.ref.name"], init.reference);
  execFileSync("container", ["image", "save", "--output", imageArchive, image.image, init.reference], { stdio: "inherit", timeout: 180_000 });
}
/** Writes the same combined archive from already verified OCI blobs, without the Apple CLI, its service or a VM. */
async function assembleWithoutContainer(directory, imageArchive, worker, image, init) {
  const initImage = await readOciImage({ archive: init.archive, directory: join(directory, "apple-init-image") });
  assert.equal(initImage.digest, init.indexDigest, "The exact public runtime prerequisite changed; no image/default substitution.");
  const combined = join(directory, "combined");
  await writeOciArchive({ output: imageArchive, directory: combined, images: [{ image: worker, reference: image.image }, { image: initImage, reference: init.reference }] });
  for (const path of [combined, worker.directory, initImage.directory]) await rm(path, { recursive: true });
}
/**
 * Builds (or reuses) the bundled Sandbox distribution. `prebuiltImage` takes the OCI archive, receipt and digest of
 * `prepare-worker-image.mjs --build --builder docker`, so a host without virtualization needs no Apple container.
 */
export async function prepareSandboxDistribution({ prebuiltImage } = {}) {
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("The bundled native distribution is qualified for macOS arm64 only.");
  let cached;
  try { cached = JSON.parse(await readFile(pointer, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (cached?.cacheKey === cacheKey && cached.payloadDigest === payloadDigest && cached.protocol === PROTOCOL_VERSION &&
    (!prebuiltImage || cached.image === `${workerImageRepository}@${prebuiltImage.digest}`)) {
    const verified = await readSandboxDistribution(cached.directory, AbortSignal.timeout(30_000));
    if (prebuiltImage) assert.equal(verified.distribution.worker.image, cached.image, "The cached distribution holds a different worker image.");
    assert.equal(verified.distribution.worker.payloadDigest, payloadDigest);
    const { installer, ...vendor } = verified.distribution.vendor;
    assert.deepEqual(vendor, pinnedRelease, "Cached vendor identity differs from the pinned reviewed release.");
    assert.equal(await sandboxFileHash(join(verified.root, "AppleContainerization.LICENSE"), "sha256"), APPLE_INIT.licenseSha256);
    return verified;
  }
  const directory = await realpath(await mkdtemp(join(root, "build-"))), imageReceipt = join(directory, "image.json");
  let image, prebuilt;
  if (prebuiltImage) {
    prebuilt = await verifyPrebuiltWorkerImage({ ...prebuiltImage, payload: await workerImagePayload(PROTOCOL_VERSION), directory: join(directory, "worker-image") });
    assert.equal(await sandboxFileHash(prebuiltImage.archive, "sha512"), prebuilt.receipt.archive.sha512, "The prebuilt worker image archive differs from its receipt.");
    image = prebuilt.receipt;
    await writeFile(imageReceipt, JSON.stringify(image, null, 2), { flag: "wx", mode: 0o600 });
  } else if (cached?.payloadDigest === payloadDigest && cached.protocol === PROTOCOL_VERSION && !cached.prebuilt) {
    const previous = await readSandboxDistribution(cached.directory, AbortSignal.timeout(30_000));
    assert.equal(previous.distribution.worker.payloadDigest, payloadDigest);
    image = JSON.parse(await readFile(join(cached.directory, "image.json"), "utf8"));
    assert.equal(image.image, previous.distribution.worker.image, "The retained immutable guest receipt changed.");
    await copyFile(join(cached.directory, "image.json"), imageReceipt);
  } else {
    execFileSync(process.execPath, [sdkSource("scripts/prepare-worker-image.mjs"), "--build", "--receipt", imageReceipt], { stdio: "inherit", timeout: 10 * 60_000 });
    image = JSON.parse(await readFile(imageReceipt, "utf8"));
  }
  assert.equal(image.status, "PASS"); assert.equal(image.payload.protocol, PROTOCOL_VERSION);
  for (const path of workerImageFiles) assert.equal(image.payload.files[path], hashes[path]);
  const init = await prepareAppleInitArchive({ directory: join(directory, "apple-init") });
  const vendorCache = resolve(".native/sendbox-distribution", pinnedRelease.version); await mkdir(vendorCache, { recursive: true, mode: 0o700 });
  const archive = join(vendorCache, archiveName);
  try { await stat(archive); }
  catch (error) { if (error.code !== "ENOENT") throw error; await fetchPinnedArchive(archive); }
  assert.equal(await sandboxFileHash(archive, "sha256"), pinnedRelease.archiveSha256);
  const signal = AbortSignal.timeout(5 * 60_000);
  const runtime = await extractSandboxRelease(archive, join(directory, "vendor"), pinnedRelease.version, pinnedRelease.archiveSha256, signal);
  const vendor = await inspectSandboxRelease(runtime, pinnedRelease.version, pinnedRelease.keySha256, pinnedRelease.archiveSha256, signal);
  assert.deepEqual(vendor, pinnedRelease, "The bundled vendor identity differs from the pinned reviewed release.");
  const installerName = `sendbox-${pinnedRelease.version}.pkg`, installer = join(directory, installerName);
  await buildSandboxInstaller(runtime, pinnedRelease.version, installer, signal);
  const imageArchive = join(directory, "worker.oci.tar");
  if (prebuilt) await assembleWithoutContainer(directory, imageArchive, prebuilt.image, image, init);
  else await saveWithAppleContainer(directory, imageArchive, image, init);
  assert.deepEqual(archiveIndex(imageArchive).manifests.map((value) => value.digest).sort(), [image.digest, init.indexDigest].sort(),
    "The combined archive must contain exactly the worker and the pinned Apple init image.");
  // Each layer is its own file in the app, so an update downloads only the layers that changed.
  const imageLayout = join(directory, "worker.oci");
  await extractLayout(imageArchive, imageLayout, signal);
  await rm(imageArchive);
  const distribution = {
    format: "moguri-sandbox-distribution", version: 1, protocol: PROTOCOL_VERSION, nodeVersion: "26.15.1",
    vendor: { ...vendor, installer: { path: installerName, bytes: (await stat(installer)).size, sha512: await sandboxFileHash(installer, "sha512", signal) } },
    worker: { image: image.image, workerDigest: image.payload.files["dist/worker.mjs"], bridgeDigest: image.payload.files["dist/remote-bridge.mjs"],
      mcpWorkerDigest: image.payload.files["dist/mcp-worker.mjs"], payloadDigest,
      archive: { path: "worker.oci", ...await sandboxImageArchive(imageLayout, signal) } },
  };
  await copyFile(join(runtime, "LICENSE"), join(directory, "SendBox.LICENSE"));
  await copyFile(init.licensePath, join(directory, "AppleContainerization.LICENSE"));
  await writeFile(join(directory, "manifest.json"), JSON.stringify(distribution, null, 2), { flag: "wx", mode: 0o600 });
  const verified = await readSandboxDistribution(directory, signal);
  for (const path of inputs) assert.equal(sha(await readFile(sdkSource(path))), hashes[path], "Build inputs changed before native cache publication.");
  const pending = `${pointer}.${randomUUID()}.pending`;
  await writeFile(pending, JSON.stringify({ directory, payloadDigest, protocol: PROTOCOL_VERSION, cacheKey, image: image.image, ...(prebuilt ? { prebuilt: true } : {}) }), { flag: "wx", mode: 0o600 });
  await rename(pending, pointer);
  return verified;
}
if (import.meta.main) {
  const { values } = parseArgs({ options: { "worker-archive": { type: "string" }, "worker-receipt": { type: "string" }, "worker-digest": { type: "string" } } });
  const prebuiltImage = { archive: values["worker-archive"], receipt: values["worker-receipt"], digest: values["worker-digest"] }, given = Object.values(prebuiltImage).filter(Boolean).length;
  if (given && given !== 3) throw new Error("A prebuilt worker image needs --worker-archive, --worker-receipt and --worker-digest together.");
  const verified = await prepareSandboxDistribution(given ? { prebuiltImage } : {});
  console.log(JSON.stringify({ status: "PASS", directory: verified.root, digest: verified.digest, distribution: verified.distribution,
    qualification: "Pinned producer bytes and no-script installer only; runtime admission, administrator approval and actual VM qualification remain separate." }, null, 2));
}
