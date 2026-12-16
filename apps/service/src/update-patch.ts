import { Readable } from "node:stream";
import { fromRandomAccessReaderPromise, RandomAccessReader } from "yauzl";
import { PatchUnsuitable, stageUpdateZip, UPDATE_ZIP_OPTIONS, type StageOptions } from "./update-archive.ts";
import type { UpdateManifest } from "../../../packages/protocol/src/application-updates.ts";

/** Streams `[start, end)` of the release archive. */
export type RangeRead = (start: number, end: number, signal: AbortSignal) => AsyncIterable<Buffer>;
const TAIL_BYTES = 4 * 1024 * 1024;
/** Far above the index of an archive with `MAX_BUNDLE_ENTRIES` files; a larger one is not worth holding in memory. */
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
/** A patch may fetch at most this many changed files, and at most this share of the archive; beyond that the whole archive is faster. */
export const PATCH_MAX_ENTRIES = 300;
export const PATCH_MAX_SHARE = 0.6;

async function readRange(range: RangeRead, start: number, end: number, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of range(start, end, signal)) { bytes += chunk.length; if (bytes > end - start) break; chunks.push(chunk); }
  if (bytes !== end - start) throw new PatchUnsuitable("The release host did not return the requested byte range.");
  return Buffer.concat(chunks);
}
/** Serves the archive's end (its file index) from memory and every other range from the network. */
class RangedArchive extends RandomAccessReader {
  constructor(private readonly range: RangeRead, private tailStart: number, private tail: Buffer, private readonly signal: AbortSignal) { super(); }
  /** yauzl reads the index entry by entry, two small reads each, so any part of it not yet in memory is fetched here in one request. */
  async extendTo(start: number): Promise<void> {
    if (start >= this.tailStart) return;
    this.tail = Buffer.concat([await readRange(this.range, start, this.tailStart, this.signal), this.tail]); this.tailStart = start;
  }
  override _readStreamForRange(start: number, end: number): Readable {
    if (start >= this.tailStart) return Readable.from([this.tail.subarray(start - this.tailStart, end - this.tailStart)]);
    return Readable.from(this.range(start, end, this.signal));
  }
}

/**
 * Stages the update by copying unchanged files from the installed application and fetching only changed ones from the release
 * archive by byte range. The result is accepted only when the staged tree matches the release bundle digest, exactly like a full
 * download. Throws `PatchUnsuitable` when a full download is the better choice.
 */
export async function stageUpdatePatch(range: RangeRead, installed: string, destination: string, manifest: UpdateManifest, signal: AbortSignal, progress?: StageOptions["progress"], verifyIdentity?: StageOptions["verifyIdentity"]): Promise<string> {
  const size = manifest.archive.bytes, tailStart = Math.max(0, size - TAIL_BYTES);
  const archive = new RangedArchive(range, tailStart, await readRange(range, tailStart, size, signal), signal);
  let zip;
  try { zip = await fromRandomAccessReaderPromise(archive, size, UPDATE_ZIP_OPTIONS); }
  catch (error) { throw new PatchUnsuitable(`The archive index could not be read by range: ${error instanceof Error ? error.message : String(error)}`); }
  try {
    // Before the first entry is read this is the index's offset; @types/yauzl declares it as a boolean.
    const indexStart: unknown = zip.readEntryCursor;
    if (typeof indexStart !== "number" || !Number.isSafeInteger(indexStart) || indexStart < 0 || size - indexStart > MAX_INDEX_BYTES) throw new PatchUnsuitable("The archive index has no usable position or is too large to read by range.");
    await archive.extendTo(indexStart);
  } catch (error) { zip.close(); throw error; }
  return stageUpdateZip(zip, destination, manifest, signal, { reuse: { root: installed, maxFetchedEntries: PATCH_MAX_ENTRIES, maxFetchedBytes: Math.floor(size * PATCH_MAX_SHARE) }, progress, verifyIdentity });
}
