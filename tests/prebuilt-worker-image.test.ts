import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { create } from "tar";
import { extractLayout, OCI_INDEX, OCI_MANIFEST, readOciImage, writeOciArchive } from "../scripts/oci-archive.mjs";
import { sandboxImageArchive } from "../apps/service/src/sandbox-distribution.ts";
import { verifyPrebuiltWorkerImage, workerImageFiles, workerImageRepository, workerManifest, type WorkerImagePayload } from "../scripts/worker-image-payload.mjs";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Layer = Record<string, string | { type: "SymbolicLink"; target: string } | null>;
interface Shape { platform?: string; layers?: Layer[]; manifestOnly?: boolean; entrypoint?: string[]; payload?: WorkerImagePayload; extra?: Record<string, string> }

/** A generated worker image: plain files at /opt/moguri, built as a gzip layer tar in an OCI layout. Nothing comes from a registry. */
async function generated(root: string, shape: Shape = {}) {
  const contents = Object.fromEntries(workerImageFiles.map((file) => [file, `generated ${file}\n`]));
  const payload: WorkerImagePayload = { schemaVersion: 1, version: "0.0.0-generated", protocol: 131, base: `docker.io/library/node@sha256:${"a".repeat(64)}`, recipeDigest: "b".repeat(64),
    files: Object.fromEntries(Object.entries(contents).map(([file, text]) => [file, sha(text)])) };
  const layout = join(root, "layout"), blobs = join(layout, "blobs", "sha256");
  await mkdir(blobs, { recursive: true });
  const blob = async (bytes: Buffer) => { const digest = sha(bytes); await writeFile(join(blobs, digest), bytes); return { digest: `sha256:${digest}`, size: bytes.length }; };
  const layers = [];
  for (const [index, layer] of (shape.layers ?? [{ ...Object.fromEntries(Object.entries(contents).map(([file, text]) => [`opt/moguri/${file}`, text])), "opt/moguri/payload.json": JSON.stringify(shape.payload ?? payload) }]).entries()) {
    const source = join(root, `layer-${index}`), names: string[] = [];
    for (const [path, value] of Object.entries(layer)) {
      await mkdir(dirname(join(source, path)), { recursive: true });
      if (value === null) await writeFile(join(source, path), "");
      else if (typeof value === "string") await writeFile(join(source, path), value);
      else { await symlink(value.target, join(source, path)); }
      names.push(path);
    }
    await create({ file: join(root, `layer-${index}.tar`), cwd: source, portable: true }, names);
    layers.push({ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", ...await blob(gzipSync(await readFile(join(root, `layer-${index}.tar`)))) });
  }
  const [os, architecture] = (shape.platform ?? "linux/arm64").split("/");
  const config = { mediaType: "application/vnd.oci.image.config.v1+json", ...await blob(Buffer.from(JSON.stringify({ os, architecture,
    config: { Entrypoint: shape.entrypoint ?? ["/usr/local/bin/node", "/opt/moguri/dist/remote-bridge.mjs", "--foreground"], User: "node", WorkingDir: "/workspace" } }))) };
  const manifest = { mediaType: OCI_MANIFEST, ...await blob(Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_MANIFEST, config, layers }))) };
  const platformed = { ...manifest, platform: { os, architecture } };
  const top = shape.manifestOnly ? platformed : { mediaType: OCI_INDEX, ...await blob(Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX, manifests: [platformed] }))) };
  await writeFile(join(layout, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
  await writeFile(join(layout, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [top] }));
  for (const [name, text] of Object.entries(shape.extra ?? {})) await writeFile(join(layout, name), text);
  const archive = join(root, "worker.oci.tar");
  await create({ file: archive, cwd: layout, portable: true }, ["oci-layout", "index.json", "blobs", ...Object.keys(shape.extra ?? {})]);
  const digest = shape.manifestOnly ? null : top.digest, receipt = join(root, "image.json");
  const write = async (value: string) => writeFile(receipt, JSON.stringify({ status: "PASS", digest: value, image: `${workerImageRepository}@${value}`, payload, archive: { bytes: (await stat(archive)).size } }));
  if (digest) await write(digest);
  return { archive, receipt, payload, digest, write };
}
async function scratch<T>(work: (root: string) => Promise<T>): Promise<T> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-image-")));
  try { return await work(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("a prebuilt worker image is adopted only with the expected digest, protocol, platform and payload", async () => {
  await scratch(async (root) => {
    const image = await generated(root);
    let run = 0;
    const verify = (overrides: Partial<Parameters<typeof verifyPrebuiltWorkerImage>[0]> = {}) =>
      verifyPrebuiltWorkerImage({ archive: image.archive, receipt: image.receipt, digest: image.digest!, payload: image.payload, directory: join(root, `out-${++run}`), ...overrides });
    assert.equal((await verify()).image.digest, image.digest);
    await assert.rejects(verify({ digest: `sha256:${"c".repeat(64)}` }), /different image digest/);
    await assert.rejects(verify({ digest: "latest" }), /exact image digest/);
    await assert.rejects(verify({ payload: { ...image.payload, protocol: 130 } }), /another Moguri protocol/);
    await assert.rejects(verify({ payload: { ...image.payload, files: { ...image.payload.files, "package.json": "d".repeat(64) } } }), /different SDK inputs/);
  });
});

for (const [name, shape, error] of [
  ["linux/amd64", { platform: "linux/amd64" }, /linux\/arm64/],
  ["another launch configuration", { entrypoint: ["/bin/sh"] }, /launch configuration/],
  ["a tampered payload file", { layers: [{ ...Object.fromEntries(workerImageFiles.map((file) => [`opt/moguri/${file}`, `generated ${file}\n`])), "opt/moguri/package.json": "tampered\n" }] }, /package\.json differs|payload manifest/],
  ["a symbolic link over a payload file", { layers: [{ "opt/moguri/package.json": { type: "SymbolicLink", target: "/etc/passwd" } }] }, /not a bounded regular file/],
  ["a whiteout of a payload file", { layers: [{ "opt/moguri/.wh.package.json": null }] }, /deletes workload files/],
  ["an opaque whiteout of the workload folder", { layers: [{ "opt/moguri/.wh..wh..opq": null }] }, /replaces the workload directory/],
  ["an extra path in the archive", { extra: { "README": "generated" } }, /plain OCI image layout/],
] as const) {
  test(`a prebuilt worker image with ${name} is refused`, async () => {
    await scratch(async (root) => {
      const image = await generated(root, shape as Shape);
      await assert.rejects(verifyPrebuiltWorkerImage({ archive: image.archive, receipt: image.receipt, digest: image.digest!, payload: image.payload, directory: join(root, "out") }), error);
    });
  });
}

test("a manifest-only archive gets the one-entry index Apple container loads, and can be rewritten with references", async () => {
  await scratch(async (root) => {
    const image = await generated(root, { manifestOnly: true });
    const read = await readOciImage({ archive: image.archive, directory: join(root, "read") });
    assert.match(read.digest, /^sha256:[a-f0-9]{64}$/);
    await image.write(read.digest);
    assert.equal((await verifyPrebuiltWorkerImage({ archive: image.archive, receipt: image.receipt, digest: read.digest, payload: image.payload, directory: join(root, "verify") })).image.digest, read.digest);
    const combined = join(root, "combined.tar");
    await writeOciArchive({ output: combined, directory: join(root, "combined"), images: [{ image: read, reference: `${workerImageRepository}:generated` }] });
    const again = await readOciImage({ archive: combined, directory: join(root, "again") });
    assert.equal(again.digest, read.digest);
  });
});

test("worker image manifests leave out the decision package its bundles contain and change nothing else", () => {
  const manifest = { name: "generated", version: "1.0.0", dependencies: { "@moguri-dev/decision": "0.1.0", typebox: "1.3.27" }, bundleDependencies: ["@moguri-dev/decision"] };
  const lock = { name: "generated", lockfileVersion: 3, packages: { "": manifest, "node_modules/@moguri-dev/decision": { version: "0.1.0", inBundle: true },
    "node_modules/@moguri-dev/decision/node_modules/generated": { version: "1.0.0" }, "node_modules/typebox": { version: "1.3.27", inBundle: true } } };
  const kept = { name: "generated", version: "1.0.0", dependencies: { typebox: "1.3.27" } };
  assert.deepEqual(JSON.parse(workerManifest(JSON.stringify(manifest))), kept);
  assert.deepEqual(JSON.parse(workerManifest(JSON.stringify(lock))), { ...lock, packages: { "": kept, "node_modules/typebox": { version: "1.3.27" } } });
});

test("the layer files the app carries become the same loadable archive every time, and anything else in their folder is refused", async () => {
  await scratch(async (root) => {
    const image = await generated(root), layout = join(root, "worker.oci"), signal = AbortSignal.timeout(30_000);
    await extractLayout(image.archive, layout);
    const measured = await sandboxImageArchive(layout, signal), archive = join(root, "loaded.tar");
    assert.deepEqual(await sandboxImageArchive(layout, signal, archive), measured); assert.equal((await stat(archive)).size, measured.bytes);
    assert.equal(createHash("sha512").update(await readFile(archive)).digest("hex"), measured.sha512);
    assert.equal((await readOciImage({ archive, directory: join(root, "again") })).digest, image.digest);

    const blob = join(layout, "blobs/sha256", "a".repeat(64));
    await writeFile(blob, "generated"); assert.notEqual((await sandboxImageArchive(layout, signal)).sha512, measured.sha512, "an added layer changes the archive");
    if (process.platform !== "win32") {
      await chmod(blob, 0o666); await assert.rejects(sandboxImageArchive(layout, signal), /plain, canonical/);
      await rm(blob); await symlink(join(layout, "index.json"), blob); await assert.rejects(sandboxImageArchive(layout, signal), /plain, canonical/);
    }
    await rm(blob, { force: true }); await writeFile(join(layout, "blobs/sha256/README"), "generated"); await assert.rejects(sandboxImageArchive(layout, signal), /plain, canonical/);
  });
});
