import { Readable } from "node:stream";
import { fromRandomAccessReaderPromise, RandomAccessReader } from "yauzl";
import { PatchUnsuitable, stageUpdateZip, UPDATE_ZIP_OPTIONS, type StageOptions } from "./update-archive.ts";
import type { UpdateManifest } from "../../../packages/protocol/src/application-updates.ts";

/** Reads `[start, end)` of the release archive. */
export type RangeRead = (start: number, end: number, signal: AbortSignal) => Promise<Buffer>;
const TAIL_BYTES = 4 * 1024 * 1024;
/** A patch may fetch at most this many changed files, and at most this share of the archive; beyond that the whole archive is faster. */
export const PATCH_MAX_ENTRIES = 300;
export const PATCH_MAX_SHARE = 0.6;

/** Serves the archive's end (its file index) from memory and every other range from the network. */
class RangedArchive extends RandomAccessReader {
  constructor(private readonly range: RangeRead, private readonly tailStart: number, private readonly tail: Buffer, private readonly signal: AbortSignal) { super(); }
  override _readStreamForRange(start: number, end: number): Readable {
    if (start >= this.tailStart) return Readable.from([this.tail.subarray(start - this.tailStart, end - this.tailStart)]);
    const range = this.range, signal = this.signal;
    return Readable.from((async function* () { yield await range(start, end, signal); })());
  }
}

/**
 * Stages the update by copying unchanged files from the installed application and fetching only changed ones from the release
 * archive by byte range. The result is accepted only when the staged tree matches the release bundle digest, exactly like a full
 * download. Throws `PatchUnsuitable` when a full download is the better choice.
 */
export async function stageUpdatePatch(range: RangeRead, installed: string, destination: string, manifest: UpdateManifest, signal: AbortSignal, progress?: StageOptions["progress"], verifyIdentity?: StageOptions["verifyIdentity"]): Promise<string> {
  const size = manifest.archive.bytes, tailStart = Math.max(0, size - TAIL_BYTES);
  const tail = await range(tailStart, size, signal);
  if (tail.length !== size - tailStart) throw new PatchUnsuitable("The release host did not return the requested byte range.");
  let zip;
  try { zip = await fromRandomAccessReaderPromise(new RangedArchive(range, tailStart, tail, signal), size, UPDATE_ZIP_OPTIONS); }
  catch (error) { throw new PatchUnsuitable(`The archive index could not be read by range: ${error instanceof Error ? error.message : String(error)}`); }
  return stageUpdateZip(zip, destination, manifest, signal, { reuse: { root: installed, maxFetchedEntries: PATCH_MAX_ENTRIES, maxFetchedBytes: Math.floor(size * PATCH_MAX_SHARE) }, progress, verifyIdentity });
}
