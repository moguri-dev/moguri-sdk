import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { create, entries, extract } from "tar";

/** OCI image archives read and written without a container runtime, so packaging works on hosts that cannot start a VM. */
export const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
export const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_CONFIG = "application/vnd.oci.image.config.v1+json";
const gzipLayer = "application/vnd.oci.image.layer.v1.tar+gzip", plainLayer = "application/vnd.oci.image.layer.v1.tar";
const digestPattern = /^sha256:[a-f0-9]{64}$/, maximumBytes = 4 * 1024 ** 3, maximumMetadata = 4 * 1024 * 1024, maximumLayers = 128;
const fail = (message) => { throw new Error(`${message} No image was adopted.`); };
const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const blobPath = (digest) => `blobs/sha256/${digest.slice(7)}`;

async function fileDigest(path, signal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}
function descriptor(value, mediaTypes) {
  if (!value || typeof value !== "object" || !mediaTypes.includes(value.mediaType) || !digestPattern.test(value.digest ?? "") ||
    !Number.isSafeInteger(value.size) || value.size < 1 || value.size > maximumBytes) fail("The OCI archive has an unsupported or incomplete descriptor.");
  return value;
}
/** Extracts only OCI layout files into a new private directory. Links, other paths, duplicates and oversized archives are refused first. */
export async function extractLayout(archive, directory, signal) {
  const names = new Set();
  let total = 0;
  for await (const entry of entries(createReadStream(archive, { signal }), { strict: true, file: archive })) {
    const path = entry.path.replace(/^\.\//, "").replace(/\/$/, "");
    if (entry.type === "Directory" && ["", ".", "blobs", "blobs/sha256"].includes(path)) continue;
    if (entry.type !== "File" || !/^(?:oci-layout|index\.json|blobs\/sha256\/[a-f0-9]{64})$/.test(path) || names.has(path) || names.size > 1024 ||
      (total += entry.size) > maximumBytes) fail("The archive is not a bounded plain OCI image layout.");
    names.add(path);
  }
  if (!names.has("oci-layout") || !names.has("index.json")) fail("The archive has no OCI layout or index.");
  await mkdir(directory, { mode: 0o700 });
  await extract({ input: createReadStream(archive, { signal }), file: archive, cwd: directory, strict: true, preserveOwner: false, noMtime: true });
  if (JSON.parse(await readFile(join(directory, "oci-layout"), "utf8")).imageLayoutVersion !== "1.0.0") fail("The archive uses another OCI layout version.");
}
async function readBlob(directory, value) {
  if (value.size > maximumMetadata) fail("OCI image metadata exceeds its byte bound.");
  const bytes = await readFile(join(directory, blobPath(value.digest)));
  if (bytes.length !== value.size || sha256(bytes) !== value.digest) fail("OCI image metadata differs from its digest.");
  return { bytes, json: JSON.parse(bytes.toString("utf8")) };
}
/**
 * Reads one single-platform linux/arm64 image and verifies every blob it names. Builders that list the manifest directly get the
 * one-entry image index Apple Containerization expects, so `digest` is always an index digest.
 */
export async function readOciImage({ archive, directory, signal = AbortSignal.timeout(5 * 60_000) }) {
  await extractLayout(archive, directory, signal);
  const top = JSON.parse(await readFile(join(directory, "index.json"), "utf8"));
  if (top.schemaVersion !== 2 || !Array.isArray(top.manifests) || top.manifests.length !== 1) fail("The archive must contain exactly one image.");
  const listed = descriptor(top.manifests[0], [OCI_INDEX, OCI_MANIFEST]);
  let index, indexBytes, digest;
  if (listed.mediaType === OCI_INDEX) {
    const blob = await readBlob(directory, listed); index = blob.json; indexBytes = blob.bytes; digest = listed.digest;
  } else {
    const { mediaType, digest: manifestDigest, size } = listed;
    index = { schemaVersion: 2, mediaType: OCI_INDEX, manifests: [{ mediaType, digest: manifestDigest, size, platform: { architecture: "arm64", os: "linux" } }] };
    indexBytes = Buffer.from(JSON.stringify(index)); digest = sha256(indexBytes);
    await writeFile(join(directory, blobPath(digest)), indexBytes, { mode: 0o600 });
  }
  if (index.schemaVersion !== 2 || index.mediaType !== OCI_INDEX || !Array.isArray(index.manifests) || index.manifests.length !== 1 ||
    index.manifests[0].platform?.os !== "linux" || index.manifests[0].platform.architecture !== "arm64") fail("The image is not a single linux/arm64 image.");
  const manifestDescriptor = descriptor(index.manifests[0], [OCI_MANIFEST]), manifest = (await readBlob(directory, manifestDescriptor)).json;
  if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.layers) || !manifest.layers.length || manifest.layers.length > maximumLayers) fail("The image manifest is unsupported.");
  const configDescriptor = descriptor(manifest.config, [OCI_CONFIG]), config = (await readBlob(directory, configDescriptor)).json;
  if (config.os !== "linux" || config.architecture !== "arm64") fail("The image configuration is not linux/arm64.");
  const blobs = new Set([digest, manifestDescriptor.digest, configDescriptor.digest]);
  for (const layer of manifest.layers) {
    descriptor(layer, [gzipLayer, plainLayer]);
    if (blobs.has(layer.digest)) continue;
    const path = join(directory, blobPath(layer.digest)), info = await lstat(path);
    if (!info.isFile() || info.size !== layer.size || await fileDigest(path, signal) !== layer.digest) fail("An image layer differs from its digest.");
    blobs.add(layer.digest);
  }
  return { directory, digest, size: indexBytes.length, manifest, config, blobs: [...blobs] };
}
/** BuildKit records steps without file changes as a tar of only end-of-archive zeros, which the strict tar reader refuses. */
async function emptyLayer(path, mediaType) {
  const bytes = await readFile(path), content = mediaType === gzipLayer ? gunzipSync(bytes, { maxOutputLength: 8 * 1024 * 1024 }) : bytes;
  return content.every((byte) => byte === 0);
}
/** Final bytes of `paths` (image-relative) after applying every layer. Links or deletions over them or their parents are refused. */
export async function readImageFiles(image, paths, signal = AbortSignal.timeout(5 * 60_000)) {
  const wanted = new Set(paths), files = new Map(), parents = new Set(paths.flatMap((path) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))));
  for (const layer of image.manifest.layers) {
    const blob = join(image.directory, blobPath(layer.digest));
    if (layer.size <= 4096 && await emptyLayer(blob, layer.mediaType)) continue;
    for await (const entry of entries(createReadStream(blob, { signal }), { strict: true })) {
      const path = entry.path.replace(/^\.?\//, "").replace(/\/$/, ""), name = path.split("/").at(-1), parent = path.split("/").slice(0, -1).join("/");
      if (name === ".wh..wh..opq" && parents.has(parent)) fail("An image layer replaces the workload directory.");
      if (name.startsWith(".wh.") && (wanted.has(`${parent}/${name.slice(4)}`) || parents.has(`${parent}/${name.slice(4)}`))) fail("An image layer deletes workload files.");
      if (parents.has(path) && entry.type !== "Directory") fail("A workload directory in the image is not a plain directory.");
      if (!wanted.has(path)) continue;
      if (entry.type !== "File" || entry.size > 64 * 1024 * 1024) fail("A workload file in the image is not a bounded regular file.");
      files.set(path, Buffer.from(await entry.bytes()));
    }
  }
  return files;
}
/** Writes images as one OCI archive with the reference annotations `container image save` uses, so `container image load` accepts it. */
export async function writeOciArchive({ output, directory, images }) {
  await mkdir(join(directory, "blobs", "sha256"), { recursive: true, mode: 0o700 });
  const manifests = images.map(({ image, reference }) => ({ mediaType: OCI_INDEX, digest: image.digest, size: image.size, annotations: {
    "com.apple.containerization.image.name": reference, "io.containerd.image.name": reference, "org.opencontainers.image.ref.name": reference } }));
  await writeFile(join(directory, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }), { flag: "wx", mode: 0o600 });
  await writeFile(join(directory, "index.json"), JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX, manifests }), { flag: "wx", mode: 0o600 });
  const blobs = new Set();
  for (const { image } of images) for (const digest of image.blobs) {
    if (blobs.has(digest)) continue;
    await link(join(image.directory, blobPath(digest)), join(directory, blobPath(digest))); blobs.add(digest);
  }
  await create({ file: output, cwd: directory, portable: true, strict: true, mtime: new Date(0) }, ["oci-layout", "index.json", ...[...blobs].sort().map(blobPath)]);
}
