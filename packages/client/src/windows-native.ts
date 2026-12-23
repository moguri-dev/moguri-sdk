import { createRequire } from "node:module";
import { toNamespacedPath } from "node:path";
import { TRUSTED_SIDS, parseAcl, parseSid, type AccessEntry } from "./windows-acl.ts";

/**
 * The Win32 calls Node.js has no API for: file and pipe security, Job Objects, the process list, power requests and the registry.
 * `koffi` ships prebuilt binaries, so nothing is compiled, and it is loaded on first use and on Windows only.
 */
type Call = (...values: unknown[]) => number;
interface Win32 {
  CloseHandle: Call; OpenProcess: Call; GetCurrentProcess: Call; GetLastError: Call; LocalFree: Call; CreateFileW: Call; CreateDirectoryW: Call;
  GetFileInformationByHandle: Call; CreateJobObjectW: Call; SetInformationJobObject: Call; AssignProcessToJobObject: Call; TerminateJobObject: Call;
  QueryInformationJobObject: Call; IsProcessInJob: Call; CreateToolhelp32Snapshot: Call; Process32FirstW: Call; Process32NextW: Call; GetProcessTimes: Call;
  PowerCreateRequest: Call; PowerSetRequest: Call; OpenProcessToken: Call; GetTokenInformation: Call; GetSecurityInfo: Call; SetSecurityInfo: Call;
  GetSecurityDescriptorDacl: Call; GetSecurityDescriptorControl: Call; ConvertStringSecurityDescriptorToSecurityDescriptorW: Call; RegGetValueW: Call; K32GetProcessMemoryInfo: Call;
  read(address: bigint, length: number): Buffer;
}
let loaded: Win32 | undefined;
function win32(): Win32 {
  if (loaded) return loaded;
  if (process.platform !== "win32") throw new Error("Win32 calls are available on Windows only.");
  let koffi: typeof import("koffi");
  try { koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi"); }
  catch (error) { throw new Error(`Moguri's Windows support library (koffi) could not load, so files and processes cannot be protected. Reinstall Moguri for ${process.arch}. ${error instanceof Error ? error.message : ""}`, { cause: error }); }
  const kernel = koffi.load("kernel32.dll"), security = koffi.load("advapi32.dll");
  // Handles are small integers and never dereferenced here, so they travel as intptr_t. Every buffer is passed by address.
  const bind = (library: typeof kernel, name: string, result: string, parameters: string[]) => library.func("__stdcall", name, result, parameters) as unknown as Call;
  const k = (name: string, result: string, ...parameters: string[]) => bind(kernel, name, result, parameters);
  const s = (name: string, result: string, ...parameters: string[]) => bind(security, name, result, parameters);
  loaded = {
    CloseHandle: k("CloseHandle", "int", "intptr_t"), OpenProcess: k("OpenProcess", "intptr_t", "uint32_t", "int", "uint32_t"),
    GetCurrentProcess: k("GetCurrentProcess", "intptr_t"), GetLastError: k("GetLastError", "uint32_t"), LocalFree: k("LocalFree", "intptr_t", "void *"),
    CreateFileW: k("CreateFileW", "intptr_t", "str16", "uint32_t", "uint32_t", "void *", "uint32_t", "uint32_t", "intptr_t"),
    CreateDirectoryW: k("CreateDirectoryW", "int", "str16", "void *"),
    GetFileInformationByHandle: k("GetFileInformationByHandle", "int", "intptr_t", "void *"),
    CreateJobObjectW: k("CreateJobObjectW", "intptr_t", "void *", "void *"),
    SetInformationJobObject: k("SetInformationJobObject", "int", "intptr_t", "int", "void *", "uint32_t"),
    AssignProcessToJobObject: k("AssignProcessToJobObject", "int", "intptr_t", "intptr_t"), TerminateJobObject: k("TerminateJobObject", "int", "intptr_t", "uint32_t"),
    QueryInformationJobObject: k("QueryInformationJobObject", "int", "intptr_t", "int", "void *", "uint32_t", "void *"),
    IsProcessInJob: k("IsProcessInJob", "int", "intptr_t", "intptr_t", "void *"),
    CreateToolhelp32Snapshot: k("CreateToolhelp32Snapshot", "intptr_t", "uint32_t", "uint32_t"),
    Process32FirstW: k("Process32FirstW", "int", "intptr_t", "void *"), Process32NextW: k("Process32NextW", "int", "intptr_t", "void *"),
    GetProcessTimes: k("GetProcessTimes", "int", "intptr_t", "void *", "void *", "void *", "void *"),
    K32GetProcessMemoryInfo: k("K32GetProcessMemoryInfo", "int", "intptr_t", "void *", "uint32_t"),
    PowerCreateRequest: k("PowerCreateRequest", "intptr_t", "void *"), PowerSetRequest: k("PowerSetRequest", "int", "intptr_t", "int"),
    OpenProcessToken: s("OpenProcessToken", "int", "intptr_t", "uint32_t", "void *"),
    GetTokenInformation: s("GetTokenInformation", "int", "intptr_t", "int", "void *", "uint32_t", "void *"),
    GetSecurityInfo: s("GetSecurityInfo", "uint32_t", "intptr_t", "int", "uint32_t", "void *", "void *", "void *", "void *", "void *"),
    SetSecurityInfo: s("SetSecurityInfo", "uint32_t", "intptr_t", "int", "uint32_t", "void *", "void *", "void *", "void *"),
    GetSecurityDescriptorDacl: s("GetSecurityDescriptorDacl", "int", "void *", "void *", "void *", "void *"),
    GetSecurityDescriptorControl: s("GetSecurityDescriptorControl", "int", "void *", "void *", "void *"),
    ConvertStringSecurityDescriptorToSecurityDescriptorW: s("ConvertStringSecurityDescriptorToSecurityDescriptorW", "int", "str16", "uint32_t", "void *", "void *"),
    RegGetValueW: s("RegGetValueW", "uint32_t", "intptr_t", "str16", "str16", "uint32_t", "void *", "void *", "void *"),
    read: (address, length) => Buffer.from(koffi.decode(address, koffi.array("uint8_t", length, "Typed")) as Uint8Array),
  };
  return loaded;
}

const CODES: Record<number, string> = { 2: "ENOENT", 3: "ENOENT", 5: "EACCES", 32: "EBUSY", 53: "ENOENT", 80: "EEXIST", 183: "EEXIST", 206: "ENAMETOOLONG", 231: "EBUSY", 267: "ENOTDIR" };
function failure(call: string, status: number, path?: string): NodeJS.ErrnoException {
  const code = CODES[status] ?? "EIO";
  return Object.assign(new Error(`${code}: ${call} failed with Windows error ${status}${path === undefined ? "" : `, '${path}'`}`), { code, syscall: call, ...(path === undefined ? {} : { path }) });
}
const pointer = () => Buffer.alloc(8);

function withHandle<T>(handle: number, use: (handle: number) => T): T {
  try { return use(handle); } finally { win32().CloseHandle(handle); }
}

const sidAt = (address: bigint): string => parseSid(win32().read(address, 8 + 4 * win32().read(address, 2).readUInt8(1)));
let user: string | undefined;
/** The security identifier (SID) of the account this process runs as. */
export function currentUserSid(): string {
  if (user) return user;
  const api = win32(), token = pointer();
  if (!api.OpenProcessToken(api.GetCurrentProcess(), 0x8, token)) throw failure("OpenProcessToken", api.GetLastError());
  return user = withHandle(Number(token.readBigInt64LE()), (handle) => {
    // TOKEN_USER (class 1) starts with a pointer to a SID that is stored in the same buffer.
    const information = Buffer.alloc(256), size = Buffer.alloc(4);
    if (!api.GetTokenInformation(handle, 1, information, information.length, size)) throw failure("GetTokenInformation", api.GetLastError());
    return sidAt(information.readBigUInt64LE());
  });
}

export interface ObjectSecurity { owner: string; entries: AccessEntry[] | null; index: bigint }
const FILE_OBJECT = 1, KERNEL_OBJECT = 6, INVALID = -1, SHARE_ALL = 7, OPEN_EXISTING = 3;
const READ_CONTROL = 0x20000, WRITE_DAC = 0x40000, FILE_READ_ATTRIBUTES = 0x80, DIRECTORIES_AND_LINKS = 0x02000000 | 0x00200000;

function securityOf(handle: number, type: number, path: string): Omit<ObjectSecurity, "index"> {
  const api = win32(), owner = pointer(), dacl = pointer(), descriptor = pointer();
  const status = api.GetSecurityInfo(handle, type, 0x1 | 0x4, owner, null, dacl, null, descriptor);
  if (status) throw failure("GetSecurityInfo", status, path);
  try {
    const acl = dacl.readBigUInt64LE();
    return { owner: sidAt(owner.readBigUInt64LE()), entries: acl ? parseAcl(api.read(acl, api.read(acl, 8).readUInt16LE(2))) : null };
  } finally { api.LocalFree(descriptor.readBigUInt64LE()); }
}

/** Owner, access list and file index of exactly this object. A link is described itself, never its target. */
export function readFileSecurity(path: string): ObjectSecurity {
  const api = win32(), handle = api.CreateFileW(toNamespacedPath(path), READ_CONTROL | FILE_READ_ATTRIBUTES, SHARE_ALL, null, OPEN_EXISTING, DIRECTORIES_AND_LINKS, 0);
  if (handle === INVALID) throw failure("open", api.GetLastError(), path);
  return withHandle(handle, () => {
    const information = Buffer.alloc(52);
    if (!api.GetFileInformationByHandle(handle, information)) throw failure("GetFileInformationByHandle", api.GetLastError(), path);
    return { ...securityOf(handle, FILE_OBJECT, path), index: BigInt(information.readUInt32LE(44)) << 32n | BigInt(information.readUInt32LE(48)) };
  });
}

/** Gives `target` the access entries set on `source` itself. Without any, both simply inherit from their folder and nothing changes. */
export function copyExplicitAccess(source: string, target: string): void {
  const api = win32(), dacl = pointer(), descriptor = pointer();
  const open = (path: string, access: number) => {
    const handle = api.CreateFileW(toNamespacedPath(path), access, SHARE_ALL, null, OPEN_EXISTING, DIRECTORIES_AND_LINKS, 0);
    if (handle === INVALID) throw failure("open", api.GetLastError(), path);
    return handle;
  };
  const status = withHandle(open(source, READ_CONTROL), (handle) => api.GetSecurityInfo(handle, FILE_OBJECT, 0x4, null, null, dacl, null, descriptor));
  if (status) throw failure("GetSecurityInfo", status, source);
  try {
    const control = Buffer.alloc(2), revision = Buffer.alloc(4), acl = dacl.readBigUInt64LE();
    if (!api.GetSecurityDescriptorControl(descriptor.readBigUInt64LE(), control, revision)) throw failure("GetSecurityDescriptorControl", api.GetLastError(), source);
    const isolated = Boolean(control.readUInt16LE() & 0x1000), inherited = (entry: AccessEntry) => Boolean(entry.flags & 0x10);
    if (!isolated && (!acl || parseAcl(api.read(acl, api.read(acl, 8).readUInt16LE(2))).every(inherited))) return;
    const set = withHandle(open(target, READ_CONTROL | WRITE_DAC), (handle) => api.SetSecurityInfo(handle, FILE_OBJECT, (0x4 | (isolated ? 0x80000000 : 0x20000000)) >>> 0, null, null, acl || null, null));
    if (set) throw failure("SetSecurityInfo", set, target);
  } finally { api.LocalFree(descriptor.readBigUInt64LE()); }
}

function withPrivateDescriptor<T>(inherited: boolean, use: (descriptor: bigint) => T): T {
  const api = win32(), descriptor = pointer(), flags = inherited ? "OICI" : "", sid = currentUserSid();
  // P: nothing is inherited from the parent. Full access for this user, SYSTEM and Administrators, and for nobody else.
  const text = `O:${sid}D:P${[sid, ...TRUSTED_SIDS.slice(0, 2)].map((trustee) => `(A;${flags};GA;;;${trustee})`).join("")}`;
  if (!api.ConvertStringSecurityDescriptorToSecurityDescriptorW(text, 1, descriptor, null)) throw failure("ConvertStringSecurityDescriptorToSecurityDescriptorW", api.GetLastError());
  const address = descriptor.readBigUInt64LE();
  try { return use(address); } finally { api.LocalFree(address); }
}

/** Creates one directory that only this user, SYSTEM and Administrators can reach. It is never reachable by others, not even briefly. */
export function createPrivateDirectory(path: string): void {
  const api = win32();
  withPrivateDescriptor(true, (descriptor) => {
    const attributes = Buffer.alloc(24);
    attributes.writeUInt32LE(24, 0); attributes.writeBigUInt64LE(descriptor, 8);
    if (!api.CreateDirectoryW(toNamespacedPath(path), attributes)) throw failure("mkdir", api.GetLastError(), path);
  });
}

function withPipe<T>(path: string, access: number, use: (handle: number) => T): T {
  const api = win32(), handle = api.CreateFileW(path, access, 0, null, OPEN_EXISTING, 0, 0);
  if (handle === INVALID) throw failure("open", api.GetLastError(), path);
  return withHandle(handle, use);
}
/** Replaces the default access list of a listening named pipe, which lets every account read, with one for this user only. */
export function protectPipe(path: string): void {
  const api = win32();
  withPipe(path, READ_CONTROL | WRITE_DAC, (handle) => withPrivateDescriptor(false, (descriptor) => {
    const present = Buffer.alloc(4), dacl = pointer(), defaulted = Buffer.alloc(4);
    if (!api.GetSecurityDescriptorDacl(descriptor, present, dacl, defaulted)) throw failure("GetSecurityDescriptorDacl", api.GetLastError(), path);
    const status = api.SetSecurityInfo(handle, KERNEL_OBJECT, (0x4 | 0x80000000) >>> 0, null, null, dacl.readBigUInt64LE(), null);
    if (status) throw failure("SetSecurityInfo", status, path);
  }));
}
export function readPipeSecurity(path: string): Omit<ObjectSecurity, "index"> { return withPipe(path, READ_CONTROL, (handle) => securityOf(handle, KERNEL_OBJECT, path)); }

const PROCESS_TERMINATE = 0x1, PROCESS_SET_QUOTA = 0x100, PROCESS_QUERY_LIMITED = 0x1000;
/** A Job Object that ends every process in it when it is stopped, or when this process exits for any reason. */
export function createKillOnCloseJob(): number {
  const api = win32(), job = api.CreateJobObjectW(null, null);
  if (!job) throw failure("CreateJobObjectW", api.GetLastError());
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64 and arm64 layout. No breakaway flag is set, so no descendant can leave the job.
  const limits = Buffer.alloc(144); limits.writeUInt32LE(0x2000, 16);
  if (!api.SetInformationJobObject(job, 9, limits, limits.length)) { const status = api.GetLastError(); api.CloseHandle(job); throw failure("SetInformationJobObject", status); }
  return job;
}
export const closeNative = (handle: number): void => { win32().CloseHandle(handle); };
/** Null when the process already exited. */
export function openOwnedProcess(pid: number): number | null {
  const api = win32(), handle = api.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED, 0, pid);
  if (handle) return handle;
  const status = api.GetLastError();
  // Windows answers "access denied" for a process that ended while something still holds it open.
  if (status === 87 || status === 5 && endsNow(pid)) return null;
  throw failure("OpenProcess", status);
}
/** Whether a process that is being torn down finishes that, which takes a few milliseconds. */
function endsNow(pid: number): boolean {
  for (let i = 0; i < 20; i++) {
    const state = startedAt(pid);
    if (!state || state.exited) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return false;
}
/** When a process started and whether it ended since. An ended process stays readable while its parent still holds it open. */
export function startedAt(pid: number): { created: bigint; exited: boolean } | null {
  const handle = win32().OpenProcess(PROCESS_QUERY_LIMITED, 0, pid);
  return handle ? withHandle(handle, () => ({ created: createdAt(handle), exited: exitedAt(handle) !== null })) : null;
}
/** False when the process exited before it could be assigned. */
export function assignToJob(job: number, process: number): boolean {
  const api = win32();
  if (api.AssignProcessToJobObject(job, process)) return true;
  const status = api.GetLastError(), inside = Buffer.alloc(4);
  if (api.IsProcessInJob(process, job, inside) && inside.readInt32LE()) return true;
  if (exitedAt(process) !== null) return false;
  throw failure("AssignProcessToJobObject", status);
}
function processTimes(handle: number): { created: bigint; exited: bigint } {
  const api = win32(), created = pointer(), exited = pointer(), kernel = pointer(), time = pointer();
  if (!api.GetProcessTimes(handle, created, exited, kernel, time)) throw failure("GetProcessTimes", api.GetLastError());
  return { created: created.readBigUInt64LE(), exited: exited.readBigUInt64LE() };
}
export const createdAt = (handle: number): bigint => processTimes(handle).created;
const exitedAt = (handle: number): bigint | null => processTimes(handle).exited || null;
export function jobActiveProcesses(job: number): number {
  const api = win32(), accounting = Buffer.alloc(48);
  if (!api.QueryInformationJobObject(job, 1, accounting, accounting.length, null)) throw failure("QueryInformationJobObject", api.GetLastError());
  return accounting.readUInt32LE(40);
}
export function terminateJob(job: number): void {
  const api = win32();
  if (!api.TerminateJobObject(job, 1)) throw failure("TerminateJobObject", api.GetLastError());
}
export function listProcesses(): { pid: number; parent: number }[] {
  const api = win32(), snapshot = api.CreateToolhelp32Snapshot(0x2, 0);
  if (snapshot === INVALID) throw failure("CreateToolhelp32Snapshot", api.GetLastError());
  return withHandle(snapshot, () => {
    const entry = Buffer.alloc(568), found: { pid: number; parent: number }[] = [];
    entry.writeUInt32LE(entry.length, 0);
    for (let more = api.Process32FirstW(snapshot, entry); more; more = api.Process32NextW(snapshot, entry)) found.push({ pid: entry.readUInt32LE(8), parent: entry.readUInt32LE(32) });
    return found;
  });
}
/** Current physical memory of a process in KiB. */
export function residentKiB(pid: number): number {
  const api = win32(), handle = openOwnedProcess(pid);
  if (handle === null) throw failure("OpenProcess", 87);
  return withHandle(handle, () => {
    const counters = Buffer.alloc(72); counters.writeUInt32LE(counters.length, 0);
    if (!api.K32GetProcessMemoryInfo(handle, counters, counters.length)) throw failure("K32GetProcessMemoryInfo", api.GetLastError());
    return Math.ceil(Number(counters.readBigUInt64LE(16)) / 1024);
  });
}

/** Keeps the system from idle sleep until the returned handle is closed. The display may still turn off. */
export function requestSystemAwake(reason: string): () => void {
  const api = win32(), text = Buffer.from(`${reason}\0`, "utf16le"), context = Buffer.alloc(32);
  context.writeUInt32LE(0, 0); context.writeUInt32LE(1, 4); context.writeBigUInt64LE(addressOf(text), 8);
  const request = api.PowerCreateRequest(context);
  if (request === INVALID || !request) throw failure("PowerCreateRequest", api.GetLastError());
  if (!api.PowerSetRequest(request, 1)) { const status = api.GetLastError(); api.CloseHandle(request); throw failure("PowerSetRequest", status); }
  return () => { api.CloseHandle(request); };
}
const addressOf = (buffer: Buffer): bigint => (createRequire(import.meta.url)("koffi") as typeof import("koffi")).address(buffer);

/** A string value from the 64-bit registry view, or null when it is missing. */
export function registryString(hive: "machine" | "user", key: string, name: string): string | null {
  const api = win32(), value = Buffer.alloc(2 * 32_768), size = Buffer.alloc(4);
  size.writeUInt32LE(value.length);
  const status = api.RegGetValueW(hive === "machine" ? -0x7ffffffe : -0x7fffffff, key, name, 0x2 | 0x10000, null, value, size);
  if (status === 2) return null;
  if (status) throw failure("RegGetValueW", status);
  return value.subarray(0, size.readUInt32LE()).toString("utf16le").replace(/\0.*$/s, "");
}
