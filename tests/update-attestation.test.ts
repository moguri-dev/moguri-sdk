import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { verifyPackageAttestation } from "../apps/service/src/update-attestation.ts";
import { generatedSigstore } from "./fixtures/linux-updates.ts";

const bytes = Buffer.from("generated package"), sha256 = createHash("sha256").update(bytes).digest("hex");
const file = { name: "Moguri-1.2.0-linux-x64.AppImage", sha256, version: "1.2.0" }, subject = [{ name: file.name, bytes }];

test("a package signed by the release workflow from main or its own tag verifies", async () => {
  const { root, attest } = await generatedSigstore(), workflow = "https://github.com/moguri-dev/moguri/.github/workflows/linux-package.yml";
  for (const ref of ["refs/heads/main", "refs/tags/v1.2.0"]) verifyPackageAttestation(await attest(subject, { identity: `${workflow}@${ref}` }), file, root);
});

test("a signature by anyone else, from anywhere else or for other bytes is refused", async () => {
  const { root, attest } = await generatedSigstore(), workflow = "https://github.com/moguri-dev/moguri/.github/workflows/linux-package.yml";
  const refused = async (name: string, value: unknown, trusted = root) => assert.throws(() => verifyPackageAttestation(value, file, trusted), { code: "update_signature" }, name);
  await refused("a pull request branch", await attest(subject, { identity: `${workflow}@refs/heads/generated-branch` }));
  await refused("another version's tag", await attest(subject, { identity: `${workflow}@refs/tags/v1x2x0` }));
  await refused("another workflow", await attest(subject, { identity: "https://github.com/moguri-dev/moguri/.github/workflows/ci.yml@refs/heads/main" }));
  await refused("a look-alike prefix", await attest(subject, { identity: `https://generated.invalid/${workflow}@refs/heads/main` }));
  await refused("another repository that calls the public workflow", await attest(subject, { repository: "https://github.com/generated-owner/fork", repositoryId: "7" }));
  await refused("a repository that took over the name", await attest(subject, { repositoryId: "7" }));
  await refused("a self-hosted runner", await attest(subject, { runner: "self-hosted" }));
  await refused("another identity provider", await attest(subject, { issuer: "https://generated.invalid" }));
  await refused("another statement", await attest(subject, { predicateType: "https://generated.invalid/statement" }));
  await refused("other bytes", await attest([{ name: file.name, bytes: Buffer.from("generated other bytes") }]));
  await refused("another file", await attest([{ name: "Moguri-1.2.0-linux-arm64.AppImage", bytes }]));
  await refused("another certificate authority", await (await generatedSigstore()).attest(subject));
  await refused("no bundle", {});
  const altered = structuredClone(await attest(subject)) as { dsseEnvelope: { payload: string } };
  altered.dsseEnvelope.payload = Buffer.from(Buffer.from(altered.dsseEnvelope.payload, "base64").toString("utf8").replace(sha256, "0".repeat(64))).toString("base64");
  await refused("an altered statement", altered);
});
