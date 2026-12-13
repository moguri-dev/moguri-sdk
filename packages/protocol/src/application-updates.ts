import { Type, type Static } from "typebox";

/** The release repository (D75) first, then its name before the transfer to the moguri-dev organization, still accepted for releases that name it. */
export const MOGURI_RELEASE_REPOSITORIES = ["moguri-dev/moguri", "mbianchidev/moguri"] as const;
export type MoguriReleaseRepository = typeof MOGURI_RELEASE_REPOSITORIES[number];
/** Updates read public releases anonymously. Protocol 130 removed the separate update token; the service deletes any token an earlier version saved. */
export const LEGACY_UPDATE_TOKEN_SLOT = "private-github-release";
/** The install request copies and verifies a full app bundle before it replies, so it gets minutes, not the default request deadline. */
export const UPDATE_INSTALL_REQUEST_TIMEOUT_MS = 10 * 60_000;
export const HOMEBREW_UPGRADE_COMMAND = "brew upgrade --cask moguri";

const hash = Type.String({ pattern: "^[a-f0-9]{128}$" });
export const UpdateManifestSchema = Type.Object({
  schemaVersion: Type.Literal(1), repository: Type.Union([Type.Literal(MOGURI_RELEASE_REPOSITORIES[0]), Type.Literal(MOGURI_RELEASE_REPOSITORIES[1])]), version: Type.String({ minLength: 1, maxLength: 100 }),
  arch: Type.Union([Type.Literal("arm64"), Type.Literal("x64")]), bundleId: Type.Literal("dev.moguri.app"), bundleSha512: hash,
  archive: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }), bytes: Type.Integer({ minimum: 1, maximum: 1024 * 1024 * 1024 }), sha512: hash }, { additionalProperties: false }),
}, { additionalProperties: false });
export type UpdateManifest = Static<typeof UpdateManifestSchema>;
export interface UpdateRelease { repositoryId: number; releaseId: number; manifestAssetId: number; archiveAssetId: number; manifest: UpdateManifest }
export interface UpdateInstallReview {
  id: string; version: string; destination: string; stagedBundle: string; candidateSibling: string; backup: string; oldBundleSha512: string; bundleSha512: string; digest: string;
}
export interface UpdateInstallation { review: UpdateInstallReview; helperDirectory: string; journal: string; requestedProfileId: string; helperPid?: number; intentDigest?: string }
export interface ApplicationUpdate {
  id: string; commandId: string; status: "checking" | "downloading" | "cancelling" | "ready" | "failed" | "cancelled" | "partial" | "installing" | "installed" | "completed";
  currentVersion: string; release: UpdateRelease | null; stagedBundle: string | null; installation: UpdateInstallation | null; diagnostic: string | null;
}
/**
 * Protocol 132 (D99). Live progress of the running check; never stored. `patching` copies unchanged files from the installed app
 * (`reusedBytes`) and fetches only changed ones; `downloading` fetches the whole archive. `percent` is 0 to 100 for the phase.
 */
export interface UpdateProgress {
  phase: "checking" | "downloading" | "patching" | "verifying";
  version: string | null; receivedBytes: number; totalBytes: number; reusedBytes: number; percent: number;
}
export interface UpdateStatus {
  /** Present while a check, download or patch is running. */
  progress?: UpdateProgress;
  enabled: boolean; currentVersion: string; installable: boolean;
  /** A package manager that owns this installation; the app then never replaces itself and points to that manager instead. */
  manager: "homebrew" | null;
  operation: ApplicationUpdate | null; diagnostic: string | null;
}
export const UpdateCommandSchema = Type.Union([
  Type.Object({ type: Type.Literal("application.update.check"), automatic: Type.Boolean() }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("application.update.cancel"), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }) }, { additionalProperties: false }),
]);
export type UpdateCommand = Static<typeof UpdateCommandSchema>;
export const UpdateQuerySchema = Type.Union([
  Type.Object({ type: Type.Literal("application.update.status") }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("application.update.history") }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("application.update.read"), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("application.update.install_preview"), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }) }, { additionalProperties: false }),
]);
export type UpdateQuery = Static<typeof UpdateQuerySchema>;
export const isUpdateQuery = (value: { type: string }): value is UpdateQuery => value.type.startsWith("application.update.");
export type UpdateResponse = { type: "application.update.status"; update: UpdateStatus } |
  { type: "application.update.history"; updates: ApplicationUpdate[] } | { type: "application.update.read"; update: ApplicationUpdate } |
  { type: "application.update.install_preview"; review: UpdateInstallReview };
export const UpdateInstallRequestSchema = Type.Object({
  action: Type.Literal("update-install"), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }), expectedDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  desktopPid: Type.Integer({ minimum: 2 }), confirm: Type.Literal(true),
}, { additionalProperties: false });
export type UpdateInstallRequest = Static<typeof UpdateInstallRequestSchema>;
export const UpdateInstallerIntentSchema = Type.Object({
  schemaVersion: Type.Literal(1), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }), keyId: Type.String({ minLength: 1, maxLength: 128 }),
  version: Type.String({ minLength: 1, maxLength: 100 }), arch: Type.Union([Type.Literal("arm64"), Type.Literal("x64")]),
  destination: Type.String(), candidate: Type.String(), backup: Type.String(), journal: Type.String(),
  oldBundleSha512: hash, bundleSha512: hash, servicePid: Type.Integer({ minimum: 2 }), desktopPid: Type.Integer({ minimum: 2 }),
  runtime: Type.Object({ path: Type.String(), sha512: hash }, { additionalProperties: false }),
  helper: Type.Object({ path: Type.String(), sha512: hash }, { additionalProperties: false }),
}, { additionalProperties: false });
export type UpdateInstallerIntent = Static<typeof UpdateInstallerIntentSchema>;
export const UpdateInstallJournalSchema = Type.Object({
  schemaVersion: Type.Literal(1), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }), intentDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  state: Type.Union([Type.Literal("prepared"), Type.Literal("armed"), Type.Literal("replacing"), Type.Literal("installed"), Type.Literal("partial"), Type.Literal("cancelled")]),
  diagnostic: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]),
}, { additionalProperties: false });
export type UpdateInstallJournal = Static<typeof UpdateInstallJournalSchema>;
