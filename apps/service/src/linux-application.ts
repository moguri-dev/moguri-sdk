import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdtemp, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import semver from "semver";

/** The app folder inside every Linux package; the .deb installs it at the file system root. */
const INSTALL_ROOT = "/opt/Moguri";
const RUNTIME = "/resources/app/node_modules/node/bin/node", PACKAGE = "resources/app/package.json";
const MACHINES = { x64: 0x3e, arm64: 0xb7 } as const, DEB_ARCHES = { x64: "amd64", arm64: "arm64" } as const;
export type LinuxArch = keyof typeof MACHINES;
export type LinuxPackageKind = "appimage" | "deb" | "directory";
/** The packaged Linux app this service runs from. `appImage` is the file the user keeps, not the mount it runs from. */
export interface LinuxApplication { kind: LinuxPackageKind; root: string; version: string; appImage?: string }

const missing = (error: unknown) => error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code));
async function packageIdentity(path: string): Promise<string> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.size > 128 * 1024) throw new Error("The packaged application's identity is not a bounded regular file.");
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!value || typeof value !== "object" || !("name" in value) || value.name !== "moguri" || !("main" in value) || value.main !== "dist/desktop/main.mjs" ||
    !("version" in value) || typeof value.version !== "string" || !semver.valid(value.version)) throw new Error("The package is not a Moguri desktop app with a valid version.");
  return value.version;
}

/**
 * Identifies the packaged app whose bundled Node runs this service, or undefined for a source runtime. APPIMAGE alone proves nothing:
 * a terminal inside another AppImage passes that app's value on, so it counts only when this service runs from the same mount.
 */
export async function pinnedLinuxApplication(options: { execPath?: string; env?: NodeJS.ProcessEnv; dpkgList?: string } = {}): Promise<LinuxApplication | undefined> {
  const env = options.env ?? process.env, runtime = await realpath(options.execPath ?? process.execPath);
  if (!runtime.endsWith(RUNTIME)) return undefined;
  const root = runtime.slice(0, -RUNTIME.length);
  let version: string;
  try { version = await packageIdentity(join(root, PACKAGE)); }
  catch (error) { if (missing(error)) return undefined; throw error; }
  if (env.APPIMAGE && env.APPDIR && isAbsolute(env.APPIMAGE) && isAbsolute(env.APPDIR)) {
    try { if (join(await realpath(env.APPDIR), INSTALL_ROOT) === root) return { kind: "appimage", root, version, appImage: await realpath(env.APPIMAGE) }; }
    catch (error) { if (!missing(error)) throw error; }
  }
  if (root === INSTALL_ROOT || options.dpkgList) {
    // A repackaged copy under the same folder belongs to another package manager, which apt must not overwrite.
    try { await lstat(options.dpkgList ?? "/var/lib/dpkg/info/moguri.list"); return { kind: "deb", root, version }; }
    catch (error) { if (!missing(error)) throw error; }
  }
  return { kind: "directory", root, version };
}

/** Why the user's AppImage cannot be replaced by this user, or null when its file and folder are both theirs to write. */
export async function appImageBlocked(path: string): Promise<string | null> {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.uid !== process.getuid?.()) return `${path} belongs to another user, so Moguri can't replace it.`;
    await access(path, constants.W_OK); await access(dirname(path), constants.W_OK);
    return null;
  } catch (error) {
    if (missing(error)) return `${path} is no longer there, so Moguri can't replace it.`;
    if (error instanceof Error && "code" in error && ["EACCES", "EPERM", "EROFS"].includes(String(error.code))) return `Moguri isn't allowed to change ${path} or its folder, so it can't replace itself.`;
    throw error;
  }
}

/**
 * Whether a Homebrew cask owns the running AppImage. The `app_image` stanza moves the file to ~/Applications and leaves a link to it in
 * the Caskroom, so a separately downloaded AppImage beside an installed cask stays Moguri's own to update.
 */
export async function homebrewOwnsAppImage(caskroom: string, appImage: string): Promise<boolean> {
  if (appImage.startsWith(caskroom + sep)) return true;
  let linked = false;
  for (const version of await readdir(caskroom, { withFileTypes: true })) {
    if (!version.isDirectory() || version.name.startsWith(".")) continue;
    for (const name of await readdir(join(caskroom, version.name))) {
      if (!name.endsWith(".AppImage")) continue;
      linked = true;
      try { if (await realpath(join(caskroom, version.name, name)) === appImage) return true; }
      catch (error) { if (!missing(error)) throw error; }
    }
  }
  // An unfamiliar Caskroom layout is left to Homebrew rather than overwritten.
  return !linked;
}
export const linuxHomebrewPrefixes = (env: NodeJS.ProcessEnv = process.env): string[] => [env.HOMEBREW_PREFIX ?? "", "/home/linuxbrew/.linuxbrew", join(homedir(), ".linuxbrew")];

async function appImageHeader(path: string, arch: LinuxArch): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(20), { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead < bytes.length || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1 || bytes.toString("latin1", 8, 11) !== "AI\u0002") throw new Error(`${basename(path)} is not a 64-bit type 2 AppImage.`);
    if (bytes.readUInt16LE(18) !== MACHINES[arch]) throw new Error(`${basename(path)} is built for another processor, not ${arch}.`);
  } finally { await file.close(); }
}
const run = promisify(execFile), toolEnvironment = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" };
/** How a package's own description of itself is read. Tests replace it, because the real readers need Linux and real packages. */
export interface PackageReaders {
  /** The `Package`, `Version` and `Architecture` fields, in that order, as dpkg-deb prints them. */
  debFields(path: string): Promise<string>;
  /** Extracts the app's package.json from an AppImage into `directory` and returns its path. */
  appImagePackage(path: string, directory: string): Promise<string>;
}
export const packageReaders: PackageReaders = {
  debFields: async (path) => (await run("dpkg-deb", ["--field", path, "Package", "Version", "Architecture"], { timeout: 60_000, maxBuffer: 64 * 1024, env: toolEnvironment })).stdout,
  appImagePackage: async (path, directory) => {
    const inner = `${INSTALL_ROOT.slice(1)}/${PACKAGE}`;
    await run(path, ["--appimage-extract", inner], { cwd: directory, timeout: 60_000, maxBuffer: 1024 * 1024, env: toolEnvironment });
    return join(directory, "squashfs-root", inner);
  },
};
export interface PackageInspection { kind: "appimage" | "deb"; path: string; version: string; arch: LinuxArch; workDirectory: string; readers?: PackageReaders }
/**
 * Checks what a package says it contains. Reading an AppImage runs its own extractor, so a downloaded one must have passed its digest and
 * signature checks first.
 */
export async function inspectLinuxPackage({ kind, path, version, arch, workDirectory, readers = packageReaders }: PackageInspection): Promise<void> {
  if (kind === "deb") {
    // Debian orders "~" before everything, so 1.0.0~beta.1 sorts before 1.0.0 like the SemVer prerelease it stands for.
    const expected = ["Package: moguri", `Version: ${version.replace("-", "~")}`, `Architecture: ${DEB_ARCHES[arch]}`];
    if ((await readers.debFields(path)).trimEnd() !== expected.join("\n")) throw new Error(`${basename(path)} is not the Moguri ${version} package for ${arch}.`);
    return;
  }
  await appImageHeader(path, arch);
  const directory = await mkdtemp(join(workDirectory, "inspect-"));
  try {
    const actual = await packageIdentity(await readers.appImagePackage(path, directory));
    if (actual !== version) throw new Error(`${basename(path)} contains Moguri ${actual}, not ${version}.`);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** Quotes one argument for the shells people paste into. Null when a path holds control characters that could end the line. */
export function shellArgument(value: string): string | null {
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return null;
  return /^[A-Za-z0-9_/.:=@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The environment the user's own session gave the desktop app, so the new version opens on the same display. The AppImage runtime's
 * variables describe the old mount and are left out.
 */
export async function desktopLaunchEnvironment(desktopPid: number): Promise<NodeJS.ProcessEnv> {
  const entries = (await readFile(`/proc/${desktopPid}/environ`, "utf8")).split("\0").flatMap((entry) => { const at = entry.indexOf("="); return at > 0 ? [[entry.slice(0, at), entry.slice(at + 1)]] : []; });
  const env: NodeJS.ProcessEnv = Object.fromEntries(entries);
  if (!env.HOME || !env.PATH) throw new Error("The running app's environment could not be read, so Moguri could not reopen after the update.");
  for (const name of ["APPIMAGE", "APPDIR", "ARGV0", "OWD", "NODE_OPTIONS"]) delete env[name];
  return env;
}
