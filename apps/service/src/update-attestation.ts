import { bundleFromJSON } from "@sigstore/bundle";
import { getTrustedRoot } from "@sigstore/tuf";
import { toSignedEntity, toTrustMaterial, Verifier, type ObjectIdentifierValuePair } from "@sigstore/verify";
import { Type } from "typebox";
import { MOGURI_RELEASE_REPOSITORIES, MOGURI_RELEASE_REPOSITORY_ID, MoguriError, parse } from "../../../packages/protocol/src/index.ts";

// Not taken from @sigstore/tuf: its types need a package that consumers of ours do not have.
export type SigstoreRoot = Parameters<typeof toTrustMaterial>[0];
const repository = `https://github.com/${MOGURI_RELEASE_REPOSITORIES[0]}`, workflow = `${repository}/.github/workflows/linux-package.yml`;
const Statement = Type.Object({
  _type: Type.Literal("https://in-toto.io/Statement/v1"), predicateType: Type.Literal("https://slsa.dev/provenance/v1"),
  subject: Type.Array(Type.Object({ name: Type.String({ maxLength: 200 }), digest: Type.Object({ sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }) }) }), { minItems: 1, maxItems: 100 }),
});
const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Fulcio certificate extensions, https://github.com/sigstore/fulcio/blob/main/docs/oid-info.md */
const extension = (number: number, value: string): ObjectIdentifierValuePair => ({ oid: { id: [1, 3, 6, 1, 4, 1, 57264, 1, number] }, value: Buffer.from(value) });

/** Sigstore's current public keys, checked against the root shipped with this package (The Update Framework). */
export async function sigstoreRoot(cachePath: string, timeout: number): Promise<SigstoreRoot> {
  try { return await getTrustedRoot({ cachePath, timeout, retry: { retries: 2 } }); }
  catch (error) {
    console.error("Moguri update: Sigstore's trusted keys could not be loaded:", error instanceof Error ? error.message : error);
    throw new MoguriError("update_signature_unavailable", "Moguri couldn't reach Sigstore (tuf-repo-cdn.sigstore.dev) to check who built this update, so it wasn't installed. Check your connection, then check for updates again.", 502);
  }
}

/**
 * Verifies the GitHub artifact attestation of one Linux package: a keyless Sigstore signature that only this repository's release
 * workflow can obtain, on a GitHub-hosted runner, from main or from the version's own tag. The signed statement names the file, which
 * carries the version and architecture. The source repository is checked apart from the workflow, because any repository may call a
 * public reusable workflow and would then sign under its name.
 */
export function verifyPackageAttestation(value: unknown, file: { name: string; sha256: string; version: string }, root: SigstoreRoot): void {
  try {
    const bundle = bundleFromJSON(value);
    if (bundle.content.$case !== "dsseEnvelope" || bundle.content.dsseEnvelope.payloadType !== "application/vnd.in-toto+json") throw new Error("The attestation is not a signed in-toto statement.");
    new Verifier(toTrustMaterial(root)).verify(toSignedEntity(bundle), {
      subjectAlternativeName: new RegExp(`^${literal(workflow)}@(?:refs/heads/main|refs/tags/v${literal(file.version)})$`),
      extensions: { issuer: "https://token.actions.githubusercontent.com" },
      oids: [extension(11, "github-hosted"), extension(12, repository), extension(15, String(MOGURI_RELEASE_REPOSITORY_ID))],
    });
    const statement = parse(Statement, JSON.parse(bundle.content.dsseEnvelope.payload.toString("utf8")));
    if (statement.subject.filter((subject) => subject.name === file.name && subject.digest.sha256 === file.sha256).length !== 1) throw new Error(`The attestation does not cover these exact bytes of ${file.name}.`);
  } catch (error) {
    console.error("Moguri update: the build attestation was refused:", error instanceof Error ? error.message : error);
    throw new MoguriError("update_signature", `${file.name} isn't signed by Moguri's release workflow, so it was refused. Nothing was installed.`, 409);
  }
}
