import { Type, type Static } from "typebox";

/** The release repository (D75) first, then its name before the transfer to the moguri-dev organization, still accepted for releases that name it. */
export const MOGURI_RELEASE_REPOSITORIES = ["moguri-dev/moguri", "mbianchidev/moguri"] as const;
export type MoguriReleaseRepository = typeof MOGURI_RELEASE_REPOSITORIES[number];
/** Updates read public releases anonymously. Protocol 130 removed the separate update token; the service deletes any token an earlier version saved. */
export const LEGACY_UPDATE_TOKEN_SLOT = "private-github-release";
/** The install request copies and verifies a full app bundle before it replies, so it gets minutes, not the default request deadline. */
export const UPDATE_INSTALL_REQUEST_TIMEOUT_MS = 10 * 60_000;
/** Homebrew refreshes its taps at most once a day by itself, so the explicit update lets the upgrade see a new release. */
export const HOMEBREW_UPGRADE_COMMAND = "brew update && brew upgrade --cask moguri";
/** GitHub's permanent ID of the release repository. Unlike its name, it cannot be taken over by another repository. */
export const MOGURI_RELEASE_REPOSITORY_ID = 1306091501;
export const releaseNotesUrl = (version: string): string => `https://github.com/${MOGURI_RELEASE_REPOSITORIES[0]}/releases/tag/v${version}`;

const hash = Type.String({ pattern: "^[a-f0-9]{128}$" });
export const UpdateManifestSchema = Type.Object({
  schemaVersion: Type.Literal(1), repository: Type.Union([Type.Literal(MOGURI_RELEASE_REPOSITORIES[0]), Type.Literal(MOGURI_RELEASE_REPOSITORIES[1])]), version: Type.String({ minLength: 1, maxLength: 100 }),
  arch: Type.Union([Type.Literal("arm64"), Type.Literal("x64")]), bundleId: Type.Literal("dev.moguri.app"), bundleSha512: hash,
  archive: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }), bytes: Type.Integer({ minimum: 1, maximum: 1024 * 1024 * 1024 }), sha512: hash }, { additionalProperties: false }),
}, { additionalProperties: false });
export type UpdateManifest = Static<typeof UpdateManifestSchema>;
const packageFile = Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }), bytes: Type.Integer({ minimum: 1, maximum: 1024 * 1024 * 1024 }), sha512: hash }, { additionalProperties: false });
/** Protocol 137. The `Moguri-<version>-linux-<arch>.manifest.json` release asset: the exact bytes of that architecture's two packages. */
export const LinuxUpdateManifestSchema = Type.Object({
  schemaVersion: Type.Literal(1), platform: Type.Literal("linux"), repository: Type.Literal(MOGURI_RELEASE_REPOSITORIES[0]), version: Type.String({ minLength: 1, maxLength: 100 }),
  arch: Type.Union([Type.Literal("arm64"), Type.Literal("x64")]), appId: Type.Literal("dev.moguri.app"),
  packages: Type.Object({ appimage: packageFile, deb: packageFile }, { additionalProperties: false }),
}, { additionalProperties: false });
export type LinuxUpdateManifest = Static<typeof LinuxUpdateManifestSchema>;
export interface UpdateRelease { repositoryId: number; releaseId: number; manifestAssetId: number; archiveAssetId: number; attestationAssetId?: number; manifest: UpdateManifest | LinuxUpdateManifest }
export interface UpdateInstallReview {
  id: string; version: string; destination: string; stagedBundle: string; candidateSibling: string; backup: string; oldBundleSha512: string; bundleSha512: string; digest: string;
  /** Set when one AppImage file is replaced instead of a macOS bundle; both digests are then the SHA-512 of that file. */
  package?: "appimage";
}
export interface UpdateInstallation { review: UpdateInstallReview; helperDirectory: string; journal: string; requestedProfileId: string; helperPid?: number; intentDigest?: string }
export interface ApplicationUpdate {
  id: string; commandId: string; status: "checking" | "downloading" | "cancelling" | "ready" | "failed" | "cancelled" | "partial" | "installing" | "installed" | "completed";
  currentVersion: string; release: UpdateRelease | null; stagedBundle: string | null; installation: UpdateInstallation | null; diagnostic: string | null;
  /** Protocol 137. A newer version this check saw but did not download, because something else installs it. */
  available?: string;
  /** Protocol 137. The new version was installed, did not start, and the previous one was put back. Automatic checks skip it. */
  rolledBack?: true;
}
/** Protocol 137. A newer version Moguri cannot install itself, and what the user does instead. Moguri never runs the command. */
export interface ManualUpdate {
  version: string;
  method: "homebrew" | "apt" | "replace" | "download";
  /** Exact shell command, already quoted, or null when there is only something to download. */
  command: string | null;
  reason: string; releaseNotesUrl: string;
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
  /** Protocol 137. How the running app was installed; absent for a source or development runtime. */
  package?: "macos" | "appimage" | "deb" | "directory";
  /** Protocol 137. Present while a newer version waits for the user to install it. */
  manual?: ManualUpdate;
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
/**
 * What a Linux desktop session gives the app, so the new version opens on the same display with the same state folder and language. The
 * client sends it because Chromium overwrites the environment that other processes see. Nothing else is accepted: the rest may hold secrets.
 */
export const DESKTOP_SESSION_VARIABLES = ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "TZ", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_TIME", "LC_NUMERIC",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "DESKTOP_SESSION", "XDG_SESSION_ID", "XDG_SESSION_TYPE", "XDG_SESSION_DESKTOP", "XDG_CURRENT_DESKTOP",
  "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS", "GTK_IM_MODULE", "XMODIFIERS", "GDK_SCALE", "GDK_DPI_SCALE",
  "ELECTRON_OZONE_PLATFORM_HINT", "HOMEBREW_PREFIX", "MOGURI_STATE_DIR"] as const;
export type DesktopSession = Partial<Record<typeof DESKTOP_SESSION_VARIABLES[number], string>>;
const desktopSession = Type.Unsafe<DesktopSession>(Type.Object(Object.fromEntries(DESKTOP_SESSION_VARIABLES.map((name) => [name, Type.Optional(Type.String({ minLength: 1, maxLength: 16_384, pattern: "^[^\\u0000]*$" }))])),
  { additionalProperties: false }));
export const UpdateInstallRequestSchema = Type.Object({
  action: Type.Literal("update-install"), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }), expectedDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  desktopPid: Type.Integer({ minimum: 2 }), confirm: Type.Literal(true),
  /** Required to replace an AppImage. */
  session: Type.Optional(desktopSession),
}, { additionalProperties: false });
export type UpdateInstallRequest = Static<typeof UpdateInstallRequestSchema>;
export const UpdateInstallerIntentSchema = Type.Object({
  schemaVersion: Type.Literal(1), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }), keyId: Type.String({ minLength: 1, maxLength: 128 }),
  version: Type.String({ minLength: 1, maxLength: 100 }), arch: Type.Union([Type.Literal("arm64"), Type.Literal("x64")]),
  destination: Type.String(), candidate: Type.String(), backup: Type.String(), journal: Type.String(),
  oldBundleSha512: hash, bundleSha512: hash, servicePid: Type.Integer({ minimum: 2 }), desktopPid: Type.Integer({ minimum: 2 }),
  runtime: Type.Object({ path: Type.String(), sha512: hash }, { additionalProperties: false }),
  helper: Type.Object({ path: Type.String(), sha512: hash }, { additionalProperties: false }),
  /** An AppImage is one file. Its installer also starts the new version, and puts the old one back when it does not start. */
  package: Type.Optional(Type.Literal("appimage")),
  session: Type.Optional(desktopSession),
  /** The state database and its schema before the update. Once the new version has migrated it, the old one cannot read it. */
  store: Type.Optional(Type.Object({ path: Type.String(), schema: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
}, { additionalProperties: false });
export type UpdateInstallerIntent = Static<typeof UpdateInstallerIntentSchema>;
export const UpdateInstallJournalSchema = Type.Object({
  schemaVersion: Type.Literal(1), id: Type.String({ pattern: "^[a-f0-9-]{36}$" }), intentDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  state: Type.Union([Type.Literal("prepared"), Type.Literal("armed"), Type.Literal("replacing"), Type.Literal("installed"), Type.Literal("partial"), Type.Literal("cancelled"),
    Type.Literal("started"), Type.Literal("rolled_back")]),
  diagnostic: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]),
}, { additionalProperties: false });
export type UpdateInstallJournal = Static<typeof UpdateInstallJournalSchema>;
