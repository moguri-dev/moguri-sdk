/** SYSTEM and Administrators can always take ownership, so they are trusted as root is on POSIX. OWNER RIGHTS and CREATOR OWNER name the owner. */
export const TRUSTED_SIDS = ["S-1-5-18", "S-1-5-32-544", "S-1-3-4", "S-1-3-0"] as const;
export interface AccessEntry { type: number; flags: number; mask: number; sid: string | null }

export function parseSid(bytes: Buffer): string {
  const count = bytes[1] ?? 0;
  if (bytes[0] !== 1 || count > 15 || bytes.length < 8 + count * 4) throw new Error("Windows returned an invalid security identifier.");
  return ["S-1", bytes.readUIntBE(2, 6), ...Array.from({ length: count }, (_, index) => bytes.readUInt32LE(8 + index * 4))].join("-");
}
export function parseAcl(acl: Buffer): AccessEntry[] {
  const entries: AccessEntry[] = [];
  let offset = 8;
  for (let index = 0; index < acl.readUInt16LE(4); index++) {
    const type = acl.readUInt8(offset), size = acl.readUInt16LE(offset + 2);
    if (size < 8 || offset + size > acl.length) throw new Error("Windows returned an invalid access list.");
    // Only the plain allow and deny entries keep the SID directly after the mask.
    entries.push({ type, flags: acl.readUInt8(offset + 1), mask: acl.readUInt32LE(offset + 4), sid: type <= 1 ? parseSid(acl.subarray(offset + 8, offset + size)) : null });
    offset += size;
  }
  return entries;
}

const DENY_TYPES = new Set([1, 6, 10, 12]);
/** Rights that change an object or who may use it: write, append, attributes, delete, owner, access list, and generic write or all. */
export const WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000;

export const trustedOwner = (owner: string, user: string): boolean => owner === user || owner === "S-1-5-18" || owner === "S-1-5-32-544";
/**
 * Whether the access list keeps every other ordinary account out, as mode 0700 or 0600 does. An absent list grants everyone access.
 * An entry that only children inherit counts too, because it would expose what is created inside. An unknown kind of entry is refused.
 */
export function excludesOthers(entries: AccessEntry[] | null, user: string, rights = 0xffffffff): boolean {
  if (!entries) return false;
  return entries.every((entry) => DENY_TYPES.has(entry.type) || !(entry.mask & rights) ||
    entry.type === 0 && entry.sid !== null && (entry.sid === user || (TRUSTED_SIDS as readonly string[]).includes(entry.sid)));
}
