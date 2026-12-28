import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { spawn, execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { PROTOCOL_VERSION } from "../dist/sdk/index.mjs";
import { sdkSource } from "./build-cache.mjs";
import { readOciImage, writeOciArchive } from "./oci-archive.mjs";
import { verifyPrebuiltWorkerImage, workerImageFiles, workerImagePayload, workerImageRecipe, workerImageRepository } from "./worker-image-payload.mjs";
import { sandboxFileHash, sandboxImageIdentity } from "../dist/sandbox-tools.mjs";

const { values } = parseArgs({ options: { build: { type: "boolean" }, tag: { type: "string" }, receipt: { type: "string" },
  builder: { type: "string", default: "container" }, archive: { type: "string" } } });
if (!["container", "docker"].includes(values.builder)) throw new Error("Use --builder container (Apple container, the default) or --builder docker (docker buildx).");
if (values.builder === "docker" && values.build && !values.archive) throw new Error("--builder docker exports an OCI archive. Add --archive PATH.");
if (values.builder === "container" && values.archive) throw new Error("--archive belongs to --builder docker. Apple container keeps its image in its local store.");
const payload = await workerImagePayload(PROTOCOL_VERSION);
await mkdir(".native", { recursive: true, mode: 0o700 });
const context = await mkdtemp(join(resolve(".native"), "worker-image-"));
await mkdir(join(context, "dist"));
for (const file of workerImageFiles) await cp(sdkSource(file), join(context, file));
await cp(sdkSource(workerImageRecipe), join(context, "Containerfile"));
await writeFile(join(context, "payload.json"), JSON.stringify(payload, null, 2), { mode: 0o600 });
const tag = values.tag ?? `${workerImageRepository}:${payload.version}-${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 12)}`;
if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:-]{0,200}$/.test(tag)) throw new Error("Use a safe local workload image tag. This script never publishes it.");

async function run(command, args) {
  const child = spawn(command, args, { stdio: "inherit" });
  const cancel = () => child.kill("SIGTERM");
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { return await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }); }
  finally { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); }
}
/**
 * No file in the image is dated later than this, so layers with the same contents have the same digest in every release and app updates
 * reuse them. 2026-12-18, just after the Node base was built; raise it together with that base.
 */
const sourceDateEpoch = "1797552000";
const common = ["--no-cache", "--platform", "linux/arm64", "--progress", "plain", "--file", join(context, "Containerfile"), "--tag", tag];
/** Apple container: the image stays in the local store under an immutable digest alias. */
async function inspectContainerImage() {
  const { digest, name } = sandboxImageIdentity(JSON.parse(execFileSync("container", ["image", "inspect", tag], { encoding: "utf8" })));
  const image = `${name.replace(/:[^/:]+$/, "")}@${digest}`;
  execFileSync("container", ["image", "tag", tag, image], { stdio: "inherit" });
  const immutable = sandboxImageIdentity(JSON.parse(execFileSync("container", ["image", "inspect", image], { encoding: "utf8" })));
  if (immutable.digest !== digest) throw new Error("The immutable local image alias did not verify. No runtime readiness was claimed.");
  return { image, digest };
}
/** docker buildx: the exported archive is rewritten with the one-entry image index Apple Containerization identifies images by. */
async function exportDockerImage(built) {
  const image = await readOciImage({ archive: built, directory: join(context, "built") }), reference = `${workerImageRepository}@${image.digest}`, archive = resolve(values.archive);
  await writeOciArchive({ output: archive, directory: join(context, "export"), images: [{ image, reference }] });
  await rm(built);
  return { image: reference, digest: image.digest, archive: { bytes: (await stat(archive)).size, sha512: await sandboxFileHash(archive, "sha512") } };
}
if (!values.build) {
  console.log(JSON.stringify({ status: "PREPARED", context, tag, payload, qualification: "No build/VM/native SendBox qualification has run." }, null, 2));
} else {
  const started = performance.now(), docker = values.builder === "docker", built = join(context, "built.oci.tar");
  const code = docker ? await run("docker", ["buildx", "build", ...common, "--pull", "--provenance=false", "--sbom=false", "--build-arg", `SOURCE_DATE_EPOCH=${sourceDateEpoch}`,
    "--output", `type=oci,rewrite-timestamp=true,dest=${built}`, context]) :
    await run("container", ["build", ...common, "--cpus", "2", "--memory", "2G", context]);
  if (code !== 0) {
    console.error(JSON.stringify({ status: "FAIL", stage: "No-cache Linux worker image build", builder: values.builder, context, tag, code, ms: performance.now() - started, qualification: "Sandbox/Remote-Linux remain unqualified; no fallback." }, null, 2));
    process.exitCode = 1;
  } else {
    const identity = docker ? await exportDockerImage(built) : await inspectContainerImage();
    const receipt = { status: "PASS", primitive: "No-cache Linux arm64 workload, locked dependencies, compiled native PTY and exact worker payload", builder: values.builder, context, tag, ...identity, payload, ms: performance.now() - started, qualification: "Image primitive only. Genuine SendBox VM/control/containment and Remote-Linux qualification remain separate." };
    const recorded = join(context, "qualification.json");
    await writeFile(recorded, JSON.stringify(receipt, null, 2), { mode: 0o600 });
    if (docker) {
      await verifyPrebuiltWorkerImage({ archive: resolve(values.archive), receipt: recorded, digest: receipt.digest, payload, directory: join(context, "verified") });
      for (const directory of ["built", "export", "verified"]) await rm(join(context, directory), { recursive: true });
    }
    if (values.receipt) await writeFile(resolve(values.receipt), JSON.stringify(receipt, null, 2), { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify(receipt, null, 2));
  }
}
