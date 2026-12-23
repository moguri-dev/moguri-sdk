import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { initializeCA, initializeCTLog, initializeTLog } from "@sigstore/mock";
import { Bundle, TrustedRoot } from "@sigstore/protobuf-specs";
import type { PackageReaders } from "../../apps/service/src/linux-application.ts";
import type { SigstoreRoot } from "../../apps/service/src/update-attestation.ts";
import type { LinuxUpdateManifest } from "../../packages/protocol/src/application-updates.ts";

type Arch = "arm64" | "x64";
/** The transparency log entry the mock returns; its own type comes from a package it does not install. */
interface LogEntry { body: string; integratedTime: number; logID: string; logIndex: number; verification: { signedEntryTimestamp: string; inclusionProof: { logIndex: number; treeSize: number; rootHash: string; checkpoint: string } } }
const digest = (algorithm: "sha256" | "sha512", bytes: Uint8Array) => createHash(algorithm).update(bytes).digest("hex");
const der = (key: KeyObject) => key.export({ format: "der", type: "spki" });

/** A 64-bit type 2 AppImage header for the given processor, followed by the package.json its readers find. */
export function generatedAppImage(version: string, arch: Arch = "x64", identity: object = {}): Buffer {
  const header = Buffer.alloc(64); header.write("\x7fELF", 0, "latin1"); header[4] = 2; header[5] = 1; header[6] = 1; header.write("AI\x02", 8, "latin1");
  header.writeUInt16LE(arch === "x64" ? 0x3e : 0xb7, 18);
  return Buffer.concat([header, Buffer.from(JSON.stringify({ name: "moguri", version, main: "dist/desktop/main.mjs", ...identity }))]);
}
export const generatedDeb = (version: string, arch: Arch = "x64", name = "moguri"): Buffer =>
  Buffer.from(`Package: ${name}\nVersion: ${version.replace("-", "~")}\nArchitecture: ${arch === "x64" ? "amd64" : "arm64"}\n`);
export const generatedReaders: PackageReaders = {
  debFields: (path) => readFile(path, "utf8"),
  appImagePackage: async (path, directory) => { const target = join(directory, "package.json"); await writeFile(target, (await readFile(path)).subarray(64)); return target; },
};

/** A private Sigstore: its own certificate authority and logs, and the trust root that accepts only them. */
export async function generatedSigstore() {
  const keys = () => generateKeyPairSync("ec", { namedCurve: "P-256" }), start = new Date(Date.now() - 60 * 60_000).toISOString();
  const ctLog = await initializeCTLog(keys()), ca = await initializeCA(keys(), ctLog), tlog = await initializeTLog("https://generated-rekor.invalid", keys());
  const log = (publicKey: Uint8Array, keyId: Uint8Array) => ({ baseUrl: "https://generated-rekor.invalid", hashAlgorithm: "SHA2_256", logId: { keyId: Buffer.from(keyId).toString("base64") },
    publicKey: { rawBytes: Buffer.from(publicKey).toString("base64"), keyDetails: "PKIX_ECDSA_P256_SHA_256", validFor: { start } } });
  const root: SigstoreRoot = TrustedRoot.fromJSON({ mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
    tlogs: [log(tlog.publicKey, createHash("sha256").update(tlog.publicKey).digest())],
    ctlogs: [log(ctLog.publicKey, new Uint8Array(ctLog.logID.buffer))],
    certificateAuthorities: [{ subject: { organization: "generated", commonName: "generated" }, uri: "https://generated-fulcio.invalid", validFor: { start },
      certChain: { certificates: [{ rawBytes: Buffer.from(new Uint8Array(ca.rootCertificate.buffer)).toString("base64") }] } }], timestampAuthorities: [] });
  /** Signs a build provenance statement as the release workflow would, or as `claims` says instead. */
  const attest = async (files: { name: string; bytes: Uint8Array }[], claims: { identity?: string; issuer?: string; runner?: string; repository?: string; repositoryId?: string; predicateType?: string } = {}) => {
    const { publicKey, privateKey } = keys(), repository = "https://github.com/moguri-dev/moguri";
    const oid = (number: number, value: string) => ({ oid: `1.3.6.1.4.1.57264.1.${number}`, value });
    const certificate = Buffer.from(new Uint8Array((await ca.issueCertificate({ publicKey: der(publicKey), subjectAltName: claims.identity ?? `${repository}/.github/workflows/linux-package.yml@refs/heads/main`,
      extensions: [{ ...oid(1, claims.issuer ?? "https://token.actions.githubusercontent.com"), legacy: true }, oid(8, claims.issuer ?? "https://token.actions.githubusercontent.com"),
        oid(11, claims.runner ?? "github-hosted"), oid(12, claims.repository ?? repository), oid(15, claims.repositoryId ?? "1306091501")] })).buffer));
    const payloadType = "application/vnd.in-toto+json", payload = Buffer.from(JSON.stringify({ _type: "https://in-toto.io/Statement/v1", predicateType: claims.predicateType ?? "https://slsa.dev/provenance/v1",
      subject: files.map((file) => ({ name: file.name, digest: { sha256: digest("sha256", file.bytes) } })), predicate: {} }));
    const signature = sign("sha256", Buffer.concat([Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${payload.length} `), payload]), privateKey);
    const pem = `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
    const [entry] = Object.values<LogEntry>(await tlog.log({ apiVersion: "0.0.1", kind: "dsse", spec: { envelopeHash: { algorithm: "sha256", value: "0".repeat(64) },
      payloadHash: { algorithm: "sha256", value: digest("sha256", payload) }, signatures: [{ signature: signature.toString("base64"), verifier: Buffer.from(pem).toString("base64") }] } }));
    const proof = entry!.verification.inclusionProof;
    return Bundle.toJSON(Bundle.fromJSON({ mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      verificationMaterial: { certificate: { rawBytes: certificate.toString("base64") }, tlogEntries: [{ logIndex: String(entry!.logIndex), logId: { keyId: Buffer.from(entry!.logID, "hex").toString("base64") },
        kindVersion: { kind: "dsse", version: "0.0.1" }, integratedTime: String(entry!.integratedTime), inclusionPromise: { signedEntryTimestamp: entry!.verification.signedEntryTimestamp },
        inclusionProof: { logIndex: String(proof.logIndex), treeSize: String(proof.treeSize), rootHash: Buffer.from(proof.rootHash, "hex").toString("base64"), hashes: [], checkpoint: { envelope: proof.checkpoint } },
        canonicalizedBody: entry!.body }] },
      dsseEnvelope: { payload: payload.toString("base64"), payloadType, signatures: [{ sig: signature.toString("base64") }] } }));
  };
  return { root, attest };
}

export interface GeneratedLinuxRelease { version: string; assets: Map<string, Buffer>; manifest: LinuxUpdateManifest; appImage: Buffer; deb: Buffer; prerelease?: boolean }
export async function generatedLinuxRelease(attest: Awaited<ReturnType<typeof generatedSigstore>>["attest"], version: string, options: {
  arch?: Arch; appImage?: Buffer; deb?: Buffer; claims?: Parameters<typeof attest>[1]; signed?: { name: string; bytes: Uint8Array }[];
} = {}): Promise<GeneratedLinuxRelease> {
  const arch = options.arch ?? "x64", stem = `Moguri-${version}-linux-${arch}`, appImage = options.appImage ?? generatedAppImage(version, arch), deb = options.deb ?? generatedDeb(version, arch);
  const file = (name: string, bytes: Buffer) => ({ name, bytes: bytes.length, sha512: digest("sha512", bytes) });
  const manifest: LinuxUpdateManifest = { schemaVersion: 1, platform: "linux", repository: "moguri-dev/moguri", version, arch, appId: "dev.moguri.app",
    packages: { appimage: file(`${stem}.AppImage`, appImage), deb: file(`${stem}.deb`, deb) } };
  const signed = options.signed ?? [{ name: `${stem}.AppImage`, bytes: appImage }, { name: `${stem}.deb`, bytes: deb }];
  return { version, manifest, appImage, deb, assets: new Map([[`${stem}.manifest.json`, Buffer.from(JSON.stringify(manifest))], [`${stem}.AppImage`, appImage], [`${stem}.deb`, deb],
    [`${stem}.sigstore.json`, Buffer.from(JSON.stringify(await attest(signed, options.claims)))]]) };
}

/** Serves releases from a loopback server the way GitHub does: listing, asset IDs, and a redirect to the download host. */
export async function serveLinuxReleases(releases: GeneratedLinuxRelease[]) {
  const requests: string[] = [], ids = new Map<number, Buffer>();
  const list = () => releases.map((release, index) => ({ id: 100 + index, tag_name: `v${release.version}`, draft: false, prerelease: release.prerelease ?? release.version.includes("-"), published_at: new Date().toISOString(),
    assets: [...release.assets].map(([name, bytes], at) => { const id = (index + 1) * 1000 + at; ids.set(id, bytes); return { id, name, size: bytes.length }; }) }));
  const server = createServer((request, response) => {
    const url = request.url!; requests.push(url);
    const json = (value: unknown) => { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(value)); };
    if (url === "/api/repos/moguri-dev/moguri") json({ id: 42, full_name: "moguri-dev/moguri", private: false });
    else if (url === "/api/repositories/42/releases?per_page=10") json(list());
    else if (/^\/api\/repositories\/42\/releases\/assets\/\d+$/.test(url)) response.writeHead(302, { Location: `https://release-assets.githubusercontent.com/${url.split("/").at(-1)}` }).end();
    else if (/^\/download\/\d+$/.test(url)) response.end(ids.get(Number(url.split("/").at(-1))));
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo, origin = `http://127.0.0.1:${port}`;
  const fetcher: typeof fetch = (input, init) => {
    const url = new URL(String(input)), prefix = url.hostname === "api.github.com" ? "/api" : url.hostname === "release-assets.githubusercontent.com" ? "/download" : null;
    if (!prefix) throw new Error("Unexpected generated update request. No real network is allowed.");
    return fetch(`${origin}${prefix}${url.pathname}${url.search}`, init);
  };
  return { fetcher, requests, releases, unref: () => { server.unref(); }, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

export async function generatedInstalledAppImage(directory: string, version: string, arch: Arch = "x64"): Promise<string> {
  await mkdir(directory, { recursive: true }); const path = join(directory, "Moguri.AppImage");
  await writeFile(path, generatedAppImage(version, arch), { mode: 0o755 }); return path;
}
