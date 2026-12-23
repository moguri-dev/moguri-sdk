import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { join, posix, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import semver from "semver";

export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024 * 1024;
export const MAX_BUNDLE_ENTRIES = 100_000;
export const fileSha512 = (path: string): Promise<string> => fileDigest(path, "sha512");
export async function fileDigest(path: string, algorithm: "sha512" | "sha256"): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW), hash = createHash(algorithm);
  try {
    const before = await file.stat(), buffer = Buffer.alloc(64 * 1024); let offset = 0;
    if (!before.isFile()) throw new Error("Bundle hashing requires a regular no-follow file.");
    while (true) { const read = await file.read(buffer, 0, buffer.length, offset); if (!read.bytesRead) break; hash.update(buffer.subarray(0, read.bytesRead)); offset += read.bytesRead; }
    const after = await file.stat();
    if (before.size !== offset || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("Bundle bytes changed while hashing. No update was accepted.");
    return hash.digest("hex");
  } finally { await file.close(); }
}
export function internalBundleLink(path: string, target: string): string {
  if (!target || target.length > 4096 || /[\\\u0000-\u001f]/.test(target) || posix.isAbsolute(target)) throw new Error("Bundle links must be bounded relative internal paths.");
  const result = posix.normalize(posix.join(posix.dirname(path), target));
  if (result === ".." || result.startsWith("../") || result.startsWith("/")) throw new Error("Bundle link escapes its application root.");
  return result;
}
export async function bundleTreeSha512(root: string, signal?: AbortSignal): Promise<string> {
  const canonical = await realpath(root), entries: unknown[] = [], paths = new Set<string>();
  let bytes = 0;
  const walk = async (relative: string): Promise<void> => {
    signal?.throwIfAborted();
    const path = join(root, relative), metadata = await lstat(path), name = relative.split(sep).join("/").normalize("NFC");
    if (name) {
      const folded = name.toLowerCase();
      if (paths.has(folded) || paths.size >= MAX_BUNDLE_ENTRIES) throw new Error("Bundle paths collide or exceed the bounded inventory.");
      paths.add(folded);
    }
    if (metadata.isSymbolicLink()) {
      const target = await readlink(path); internalBundleLink(name, target);
      const actual = await realpath(path);
      if (actual !== canonical && !actual.startsWith(canonical + sep)) throw new Error("Bundle symlink escapes, cycles or refers to missing application bytes.");
      entries.push({ path: name, type: "symlink", target }); return;
    }
    if (!metadata.isDirectory() && !metadata.isFile() || metadata.mode & 0o7022) throw new Error("Bundle contains a special or unsafe writable/set-ID entry.");
    const mode = metadata.mode & 0o777;
    if (metadata.isFile()) {
      if ((bytes += metadata.size) > MAX_BUNDLE_BYTES) throw new Error("Bundle exceeds four GiB.");
      entries.push({ path: name, type: "file", mode, bytes: metadata.size, sha512: await fileSha512(path) }); return;
    }
    if (name) entries.push({ path: name, type: "directory", mode });
    for (const child of (await readdir(path)).sort()) await walk(relative ? join(relative, child) : child);
  };
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("The application root must be an actual directory, not a link.");
  await walk("");
  return createHash("sha512").update(JSON.stringify(entries)).digest("hex");
}
// Desktop bundles before the SDK split carry the service in dist/; later bundles carry the installed @moguri-dev/sdk package.
const SERVICE_RUNTIME_LAYOUTS = [
  ["dist/service.mjs", "dist/update-installer.mjs"],
  ["node_modules/@moguri-dev/sdk/dist/service.mjs", "node_modules/@moguri-dev/sdk/dist/update-installer.mjs"],
] as const;
async function bundlePackage(root: string): Promise<{ name: unknown; version: unknown; main: unknown }> {
  const packagePath = join(root, "Contents", "Resources", "app", "package.json"), metadata = await lstat(packagePath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 128 * 1024) throw new Error("The bundle package identity is not a bounded regular file.");
  const json: unknown = JSON.parse(await readFile(packagePath, "utf8"));
  if (!json || typeof json !== "object") throw new Error("The package does not match the exact reviewed Moguri version/entrypoint.");
  return { name: "name" in json ? json.name : undefined, version: "version" in json ? json.version : undefined, main: "main" in json ? json.main : undefined };
}
export async function verifyBundleIdentity(root: string, version: string, arch: "arm64" | "x64"): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Application replacement is qualified only on macOS.");
  const info = join(root, "Contents", "Info.plist");
  const value = async (key: string) => (await promisify(execFile)("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", info], { timeout: 5000, maxBuffer: 64 * 1024 })).stdout.trim();
  if (await value("CFBundleIdentifier") !== "dev.moguri.app" || await value("CFBundleExecutable") !== "Moguri") throw new Error("The staged bundle has a foreign application identity.");
  const json = await bundlePackage(root);
  if (json.name !== "moguri" || json.version !== version || json.main !== "dist/desktop/main.mjs") throw new Error("The package does not match the exact reviewed Moguri version/entrypoint.");
  const app = join(root, "Contents", "Resources", "app");
  const regular = async (path: string) => {
    try { const file = await lstat(join(app, path)); return file.isFile() && !file.isSymbolicLink(); }
    catch (error) { if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false; throw error; }
  };
  for (const path of ["dist/desktop/main.mjs", "node_modules/node/bin/node"]) {
    if (!await regular(path)) throw new Error("The staged application is missing an actual required runtime file.");
  }
  let complete = false;
  for (const layout of SERVICE_RUNTIME_LAYOUTS) if ((await Promise.all(layout.map(regular))).every(Boolean)) complete = true;
  if (!complete) throw new Error("The staged application is missing an actual required runtime file.");
  const executable = await open(join(root, "Contents", "MacOS", "Moguri"), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(4096), result = await executable.read(bytes, 0, bytes.length, 0), expected = arch === "arm64" ? 0x0100000c : 0x01000007;
    if (result.bytesRead < 12) throw new Error("The application executable has no Mach-O architecture.");
    const little = bytes.readUInt32LE(0) === 0xfeedfacf || bytes.readUInt32LE(0) === 0xfeedface;
    const big = bytes.readUInt32BE(0) === 0xfeedfacf || bytes.readUInt32BE(0) === 0xfeedface;
    let matches = little ? bytes.readUInt32LE(4) === expected : big ? bytes.readUInt32BE(4) === expected : false;
    if (bytes.readUInt32BE(0) === 0xcafebabe || bytes.readUInt32BE(0) === 0xcafebabf) {
      const count = bytes.readUInt32BE(4), stride = bytes.readUInt32BE(0) === 0xcafebabf ? 32 : 20;
      if (count > 32 || 8 + count * stride > result.bytesRead) throw new Error("The universal executable architecture table is invalid.");
      for (let index = 0; index < count; index++) if (bytes.readUInt32BE(8 + index * stride) === expected) matches = true;
    }
    if (!matches) throw new Error("The actual application architecture does not match the reviewed release.");
  } finally { await executable.close(); }
}
/**
 * Pins the packaged Moguri.app whose bundled Node runs this service. The desktop app versions independently of the SDK,
 * so its version comes from the verified bundle itself rather than from this SDK build.
 */
export async function pinnedInstalledApplication(execPath = process.execPath, mountTable = readMountTable): Promise<{ root: string; version: string } | undefined> {
  if (process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch)) return undefined;
  const runtime = await realpath(execPath), suffix = "/Contents/Resources/app/node_modules/node/bin/node";
  if (!runtime.endsWith(suffix)) return undefined;
  const running = runtime.slice(0, -suffix.length);
  if (!running.endsWith("/Moguri.app")) return undefined;
  const { version } = await bundlePackage(running);
  if (typeof version !== "string" || !semver.valid(version)) throw new Error("The packaged application has no valid version.");
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  await verifyBundleIdentity(running, version, arch);
  const origin = await translocationOrigin(running, mountTable);
  if (origin === undefined) return { root: running, version };
  if (origin) {
    try { await verifyBundleIdentity(origin, version, arch); return { root: origin, version }; }
    catch (error) { console.error(`Moguri runs translocated from ${running}; its original ${origin} did not verify:`, error instanceof Error ? error.message : error); }
  } else console.error(`Moguri runs translocated from ${running} and its original location could not be read. Updates can't be installed until Moguri is opened from Applications.`);
  return { root: running, version };
}
const TRANSLOCATED = /^(\/private\/var\/folders\/.+\/AppTranslocation\/[0-9A-Fa-f-]{36})\/d\/Moguri\.app$/;
const readMountTable = async () => (await promisify(execFile)("/sbin/mount", [], { timeout: 5000, maxBuffer: 1024 * 1024 })).stdout;
/**
 * Gatekeeper runs a quarantined app from a random read-only nullfs mount of its real location (App Translocation).
 * The mount table names that location: undefined when not translocated, null when the original can't be resolved.
 */
export async function translocationOrigin(root: string, mountTable: () => Promise<string> = readMountTable): Promise<string | null | undefined> {
  const mount = TRANSLOCATED.exec(root)?.[1];
  if (!mount) return undefined;
  let table: string;
  try { table = await mountTable(); }
  catch (error) { console.error("Moguri: the mount table could not be read:", error instanceof Error ? error.message : error); return null; }
  const marker = ` on ${mount} (nullfs`;
  const line = table.split("\n").find((entry) => entry.includes(marker));
  const origin = line?.slice(0, line.indexOf(marker));
  if (!origin || !origin.startsWith("/") || !origin.endsWith("/Moguri.app")) return null;
  try { return await realpath(origin) === origin ? origin : null; }
  catch { return null; }
}
const TRANSLOCATION_MOUNT = / on (\/private\/var\/folders\/.+\/AppTranslocation\/[0-9A-Fa-f-]{36}) \(nullfs/;
const unmountTranslocation = async (mount: string) => {
  const options = { timeout: 15_000, maxBuffer: 64 * 1024 };
  try { await promisify(execFile)("/sbin/umount", [mount], options); }
  // A child that outlived the app can keep the read-only view busy. The view holds no data of its own.
  catch { await promisify(execFile)("/usr/sbin/diskutil", ["unmount", "force", mount], options); }
};
/**
 * Removes Gatekeeper's read-only views of `root`. One that survives a bundle replacement points at the moved app, and macOS then
 * refuses to open the new one: "Resource busy", error -47. Returns the mounts that could not be removed; never throws.
 */
export async function detachTranslocations(root: string, mountTable: () => Promise<string> = readMountTable, unmount: (mount: string) => Promise<void> = unmountTranslocation): Promise<string[]> {
  let table: string;
  try { table = await mountTable(); }
  catch (error) { console.error("Moguri: the mount table could not be read:", error instanceof Error ? error.message : error); return []; }
  const remaining: string[] = [];
  for (const line of table.split("\n")) {
    const mount = TRANSLOCATION_MOUNT.exec(line)?.[1];
    if (!mount || !line.startsWith(`${root} on ${mount} (`)) continue;
    try { await unmount(mount); }
    catch (error) { console.error(`Moguri: the translocated view ${mount} could not be removed:`, error instanceof Error ? error.message : error); remaining.push(mount); }
  }
  return remaining;
}
export async function verifyStandaloneInstallerRuntime(path: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("The captured installer runtime is qualified only on macOS.");
  const result = await promisify(execFile)("/usr/bin/otool", ["-L", path], { timeout: 5000, maxBuffer: 64 * 1024 });
  const dependencies = result.stdout.split("\n").slice(1).map((line) => line.trim().split(" (")[0]!).filter(Boolean);
  if (!dependencies.length || dependencies.some((path) => !path.startsWith("/usr/lib/") && !path.startsWith("/System/Library/"))) throw new Error("The captured installer Node depends on non-system dylibs. Use Moguri's pinned standalone bundled Node; no library was borrowed from a renamed/new bundle.");
}
