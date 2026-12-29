import { Readable } from "node:stream";
import { fromRandomAccessReaderPromise, RandomAccessReader } from "yauzl";
import { PatchUnsuitable, stageUpdateZip, UPDATE_ZIP_OPTIONS, type StageOptions, type UpdateZipEntry } from "./update-archive.ts";
import type { UpdateManifest } from "../../../packages/protocol/src/application-updates.ts";

/** Streams `[start, end)` of the release archive. */
export type RangeRead = (start: number, end: number, signal: AbortSignal) => AsyncIterable<Buffer>;
const TAIL_BYTES = 4 * 1024 * 1024;
/** Far above the index of an archive with `MAX_BUNDLE_ENTRIES` files; a larger one is not worth holding in memory. */
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
/** A patch may send at most this many requests and fetch at most this share of the archive; beyond that the whole archive is faster. */
export const PATCH_MAX_REQUESTS = 300;
export const PATCH_MAX_SHARE = 0.8;
/** Changed files this close together are fetched in one request, up to `MAX_RUN_BYTES`, which are held in memory. Larger files are streamed. */
const RUN_GAP_BYTES = 64 * 1024, MAX_RUN_BYTES = 8 * 1024 * 1024;

async function readRange(range: RangeRead, start: number, end: number, signal: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of range(start, end, signal)) { bytes += chunk.length; if (bytes > end - start) break; chunks.push(chunk); }
  if (bytes !== end - start) throw new PatchUnsuitable("The release host did not return the requested byte range.");
  return Buffer.concat(chunks);
}
interface Run { start: number; end: number }
/** Serves the archive's end (its file index) from memory, planned files from grouped requests and every other range from the network. */
class RangedArchive extends RandomAccessReader {
  private runs: Run[] = [];
  private loaded?: { run: Run; bytes: Promise<Buffer> };
  constructor(private readonly range: RangeRead, private tailStart: number, private tail: Buffer, private readonly signal: AbortSignal) { super(); }
  /** yauzl reads the index entry by entry, two small reads each, so any part of it not yet in memory is fetched here in one request. */
  async extendTo(start: number): Promise<void> {
    if (start >= this.tailStart) return;
    this.tail = Buffer.concat([await readRange(this.range, start, this.tailStart, this.signal), this.tail]); this.tailStart = start;
  }
  /** Groups the files to fetch. A file's stored bytes, with its local header, end where the next one starts. */
  plan(fetched: UpdateZipEntry[], all: UpdateZipEntry[], indexStart: number): void {
    const offsets = all.map((entry) => entry.relativeOffsetOfLocalHeader);
    if (offsets.some((offset, index) => offset >= (offsets[index + 1] ?? indexStart))) throw new PatchUnsuitable("The archive's files are not stored in the order of its index.");
    const ends = new Map(offsets.map((offset, index) => [offset, offsets[index + 1] ?? indexStart]));
    let streamed = 0;
    for (const { relativeOffsetOfLocalHeader: start } of fetched) {
      const end = ends.get(start)!, last = this.runs.at(-1);
      if (end - start > MAX_RUN_BYTES) streamed++;
      else if (last && start - last.end <= RUN_GAP_BYTES && end - last.start <= MAX_RUN_BYTES) last.end = end;
      else this.runs.push({ start, end });
    }
    // A streamed file takes one request for its local header and one for its data.
    const requests = this.runs.length + streamed * 2;
    if (requests > PATCH_MAX_REQUESTS) throw new PatchUnsuitable(`Patching would take ${requests} requests for ${fetched.length} files.`);
  }
  private async *grouped(run: Run, start: number, end: number): AsyncGenerator<Buffer> {
    if (this.loaded?.run !== run) this.loaded = { run, bytes: readRange(this.range, run.start, run.end, this.signal) };
    yield (await this.loaded.bytes).subarray(start - run.start, end - run.start);
  }
  override _readStreamForRange(start: number, end: number): Readable {
    if (start >= this.tailStart) return Readable.from([this.tail.subarray(start - this.tailStart, end - this.tailStart)]);
    const run = this.runs.find((value) => start >= value.start && end <= value.end);
    if (run) return Readable.from(this.grouped(run, start, end));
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
  let indexStart: unknown;
  try {
    // Before the first entry is read this is the index's offset; @types/yauzl declares it as a boolean.
    indexStart = zip.readEntryCursor;
    if (typeof indexStart !== "number" || !Number.isSafeInteger(indexStart) || indexStart < 0 || size - indexStart > MAX_INDEX_BYTES) throw new PatchUnsuitable("The archive index has no usable position or is too large to read by range.");
    await archive.extendTo(indexStart);
  } catch (error) { zip.close(); throw error; }
  return stageUpdateZip(zip, destination, manifest, signal, { reuse: { root: installed, maxFetchedBytes: Math.floor(size * PATCH_MAX_SHARE), plan: (fetched, all) => archive.plan(fetched, all, Number(indexStart)) }, progress, verifyIdentity });
}
