import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { keychainEntry, type KeychainEntry } from "../apps/service/src/os-keychain.ts";
import { assertDiskPath, assertHostPathName, foldPath, isDiskPath, isReservedWindowsName } from "../packages/client/src/host-paths.ts";
import { excludesOthers, parseAcl, parseSid, trustedOwner, WRITE_RIGHTS } from "../packages/client/src/windows-acl.ts";
import { insideHostPath, isHostPath, MoguriError } from "../packages/sdk/src/index.ts";

// The parts of Windows support that are plain rules, so every platform checks them. tests/windows-host.test.ts runs the system calls.
const user = "S-1-5-21-1000-2000-3000-1001", other = "S-1-5-21-1000-2000-3000-1002";
function sidBytes(sid: string): Buffer {
  const [, , authority, ...parts] = sid.split("-").map(Number), bytes = Buffer.alloc(8 + parts.length * 4);
  bytes[0] = 1; bytes[1] = parts.length; bytes.writeUIntBE(authority!, 2, 6);
  parts.forEach((part, index) => bytes.writeUInt32LE(part, 8 + index * 4));
  return bytes;
}
function acl(...entries: { sid: string; type?: number; flags?: number; mask?: number }[]): Buffer {
  const body = entries.map(({ sid, type = 0, flags = 0, mask = 0x1f01ff }) => {
    const id = sidBytes(sid), entry = Buffer.alloc(8 + id.length);
    entry[0] = type; entry[1] = flags; entry.writeUInt16LE(entry.length, 2); entry.writeUInt32LE(mask, 4); id.copy(entry, 8);
    return entry;
  });
  const header = Buffer.alloc(8); header[0] = 2; header.writeUInt16LE(8 + body.reduce((total, entry) => total + entry.length, 0), 2); header.writeUInt16LE(entries.length, 4);
  return Buffer.concat([header, ...body]);
}

test("a Windows access list is private only when nobody but the user, SYSTEM and Administrators is allowed in", () => {
  assert.equal(parseSid(sidBytes(user)), user);
  const allowed = (...entries: Parameters<typeof acl>) => excludesOthers(parseAcl(acl(...entries)), user);
  assert.equal(allowed({ sid: user }, { sid: "S-1-5-18" }, { sid: "S-1-5-32-544" }), true);
  for (const sid of [other, "S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-7"]) {
    assert.equal(allowed({ sid: user }, { sid }), false, sid);
    assert.equal(allowed({ sid: user }, { sid, mask: 0x1 }), false, `${sid} may read`);
    assert.equal(allowed({ sid: user }, { sid, flags: 0x0b }), false, `${sid} is inherited by children only`);
    assert.equal(allowed({ sid: user }, { sid, type: 1 }), true, `${sid} is denied`);
  }
  assert.equal(allowed({ sid: user, type: 9 }), false, "a conditional entry is not understood, so it is refused");
  assert.equal(excludesOthers(null, user), false, "no access list lets everyone in"); assert.equal(excludesOthers([], user), true, "an empty one lets nobody in");
  const readable = parseAcl(acl({ sid: user }, { sid: "S-1-5-32-545", mask: 0x1200a9 })), writable = parseAcl(acl({ sid: "S-1-5-32-545", mask: 0x1301bf }));
  assert.equal(excludesOthers(readable, user), false); assert.equal(excludesOthers(readable, user, WRITE_RIGHTS), true); assert.equal(excludesOthers(writable, user, WRITE_RIGHTS), false);
  assert.equal(trustedOwner(user, user), true); assert.equal(trustedOwner("S-1-5-32-544", user), true); assert.equal(trustedOwner(other, user), false);
  assert.throws(() => parseAcl(acl({ sid: user }).subarray(0, 20)), /invalid access list/);
});

test("names Windows gives another meaning are refused there and stay ordinary names elsewhere", () => {
  for (const name of ["NUL", "nul.txt", "Con", "aux.tar.gz", "COM1", "com0.log", "LPT9", "COM\u00b9", "CONIN$", "file.txt:stream", "trailing.", "trailing ", "a<b", "a|b", "a?b", "a*b", "a\"b", "a\u0001b"]) {
    assert.equal(isReservedWindowsName(name), true, name);
    assert.throws(() => assertHostPathName(`src/${name}/file.txt`, "win32"), { code: "path_denied" }, name);
    assert.doesNotThrow(() => assertHostPathName(`src/${name}/file.txt`, "linux"));
  }
  for (const name of ["console.log", "null.txt", "com.example", "COM10", "lpt.md", ".gitignore", "..", ".", "a b.txt", "auxiliary"]) assert.equal(isReservedWindowsName(name), false, name);
});

test("a Windows project is on a local drive letter; shares and device paths are refused", () => {
  for (const path of ["C:\\Users\\generated\\app", "d:/work/app"]) { assert.equal(isDiskPath(path, "win32"), true); assert.equal(isHostPath(path), true); }
  for (const path of ["\\\\server\\share\\app", "\\\\?\\C:\\app", "\\\\.\\pipe\\app", "//server/share", "C:app", "\\app"]) {
    assert.equal(isDiskPath(path, "win32"), false, path);
    assert.throws(() => assertDiskPath(path, "win32"), (error: unknown) => error instanceof MoguriError && error.code === "path_unsupported" && /Network shares/.test(error.message));
  }
  for (const path of ["\\\\server\\share", "relative/app", "C:app", ""]) assert.equal(isHostPath(path), false, path);
  assert.equal(insideHostPath("C:\\work\\app\\src", "C:\\work\\app"), true); assert.equal(insideHostPath("C:\\work\\apple", "C:\\work\\app"), false);
  assert.equal(insideHostPath("/work/app/src", "/work/app"), true); assert.equal(insideHostPath("/work/app\\src", "/work/app"), false);
  assert.equal(foldPath("C:\\Users\\Generated", "win32"), foldPath("c:\\users\\GENERATED", "win32")); assert.notEqual(foldPath("/A", "linux"), foldPath("/a", "linux"));
});

test("a credential over Credential Manager's 2,560-byte limit is split, replaced and removed without leaving parts", async () => {
  const values = new Map<string, string>();
  let failOn: string | null = null;
  const open = (service: string, account: string): KeychainEntry => ({
    getPassword: async () => values.get(`${service}/${account}`) ?? null,
    setPassword: async (value) => {
      if (Buffer.byteLength(value, "utf16le") > 2560) throw new Error("Generated CRED_MAX_CREDENTIAL_BLOB_SIZE failure.");
      if (failOn && account.endsWith(failOn)) throw new Error("Generated store failure.");
      values.set(`${service}/${account}`, value);
    },
    deleteCredential: async () => values.delete(`${service}/${account}`),
  });
  const entry = keychainEntry("dev.moguri.generated", "entry", { platform: "win32", open });
  const short = "a".repeat(1280), long = `${"b".repeat(1279)}\u{1f511}${"c".repeat(3000)}`, longer = "d".repeat(5000);
  await entry.setPassword(short); assert.equal(values.size, 1); assert.equal(await entry.getPassword(), short);
  await entry.setPassword(long); assert.equal(values.size, 5, "one manifest and four parts"); assert.equal(await entry.getPassword(), long);
  assert.equal(values.get("dev.moguri.generated/entry")!.includes("b".repeat(65)), false, "the manifest holds no part of the value");
  await entry.setPassword(longer); assert.equal(values.size, 5); assert.equal(await entry.getPassword(), longer);
  failOn = ".2";
  await assert.rejects(entry.setPassword(long), /Generated store failure/);
  assert.equal(await entry.getPassword(), longer, "an interrupted change keeps the old value"); assert.equal(values.size, 5, "and removes its own parts");
  failOn = null;
  // A value that looks like a manifest is stored as a value.
  const manifest = values.get("dev.moguri.generated/entry")!;
  const imitation = keychainEntry("dev.moguri.generated", "imitation", { platform: "win32", open });
  await imitation.setPassword(manifest); assert.equal(await imitation.getPassword(), manifest); assert.equal(await imitation.deleteCredential(), true);
  values.delete([...values.keys()].find((key) => key.endsWith(".1"))!);
  await assert.rejects(entry.getPassword(), { code: "credential_incomplete" });
  await entry.deleteCredential(); assert.equal(values.size, 0);
});

test("every child process hides its Windows console window", () => {
  // These never start a process on Windows: the Remote worker's own side, the macOS and Linux updater and the guest's terminal.
  const elsewhere = new Set(["remote-bridge.ts", "terminal-bridge.ts", "private-control.ts", "updates.ts", "update-installer.ts"]);
  const folder = "apps/service/src", missing: string[] = [];
  for (const name of readdirSync(folder).filter((name) => name.endsWith(".ts") && !elsewhere.has(name))) {
    const text = readFileSync(join(folder, name), "utf8");
    for (const match of text.matchAll(/(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|fork)\((?!\))/g)) {
      const line = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
      if (/^\s*(?:\/\/|\*|import )/.test(line)) continue;
      // The call up to its closing parenthesis, whatever it nests.
      let depth = 0, end = match.index + match[0].length - 1;
      do { if (text[end] === "(") depth++; else if (text[end] === ")") depth--; end++; } while (depth && end < text.length);
      const call = text.slice(match.index, end);
      if (!/windowsHide|OWNED_SPAWN|^\w+\("\/bin\//.test(call) && !/^\w+\(\w+: /.test(call)) missing.push(`${name}: ${call.slice(0, 120).replaceAll("\n", " ")}`);
    }
  }
  assert.deepEqual(missing, [], "add windowsHide: true, or a console window opens on Windows");
});
