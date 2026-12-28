import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, type SandboxDistribution, type SandboxVendor } from "../../packages/sdk/src/index.ts";
import { PINNED_SENDBOX, sandboxImageArchive } from "../../apps/service/src/sandbox-distribution.ts";

export async function generatedSandboxDistribution(vendor: Omit<SandboxVendor, "installer"> = PINNED_SENDBOX) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-sandbox-distribution-")));
  const layout = join(directory, "assets/generated.oci"), blob = Buffer.from("GENERATED_OCI_BYTES_NOT_AN_EXECUTABLE");
  await mkdir(join(layout, "blobs/sha256"), { recursive: true, mode: 0o700 });
  for (const [path, bytes] of [["oci-layout", '{"imageLayoutVersion":"1.0.0"}'], ["index.json", '{"schemaVersion":2,"manifests":[]}'], [`blobs/sha256/${createHash("sha256").update(blob).digest("hex")}`, blob]] as const) await writeFile(join(layout, path), bytes, { mode: 0o600 });
  const installer = Buffer.from("GENERATED_PACKAGE_NOT_AN_INSTALLER");
  const hash = (bytes: Buffer) => createHash("sha512").update(bytes).digest("hex");
  const distribution: SandboxDistribution = {
    format: "moguri-sandbox-distribution", version: 1, protocol: PROTOCOL_VERSION, nodeVersion: "26.15.1",
    vendor: { ...vendor, installer: { path: "assets/generated.pkg", bytes: installer.length, sha512: hash(installer) } },
    worker: { image: `generated/worker@sha256:${"a".repeat(64)}`, workerDigest: "b".repeat(64), bridgeDigest: "c".repeat(64),
      mcpWorkerDigest: "d".repeat(64), payloadDigest: "e".repeat(64),
      archive: { path: "assets/generated.oci", ...await sandboxImageArchive(layout, AbortSignal.timeout(30_000)) } },
  };
  await writeFile(join(directory, distribution.vendor.installer.path), installer, { mode: 0o600 });
  await writeFile(join(directory, "manifest.json"), JSON.stringify(distribution), { mode: 0o600 });
  return { directory, distribution, close: () => rm(directory, { recursive: true, force: true }) };
}
