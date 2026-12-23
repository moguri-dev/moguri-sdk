import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCUMENT_LIMITS as L } from "../packages/protocol/src/documents.ts";
import { DocumentParsers } from "../apps/service/src/documents.ts";
import { peakRssKiB } from "../apps/service/src/peak-memory.ts";
import { executeTool } from "../apps/service/src/tools.ts";
import { generatedDocx } from "./fixtures/documents.ts";
import { ciTime } from "./fixtures/time-scale.ts";

test("a service larger than a worker's memory limit still gets its small documents and data results", { timeout: ciTime(60_000) }, async () => {
  const root = await mkdtemp(join(tmpdir(), "moguri-peak-memory-")), parsers = new DocumentParsers();
  // Written pages stay resident, so this process is well above the limit of the workers it starts.
  const resident = Buffer.alloc((L.rssMiB + 256) * 1024 * 1024, 1);
  try {
    assert.ok(process.resourceUsage().maxRSS > L.rssMiB * 1024);
    const { document, maxRssKiB } = await parsers.parse("generated-small", generatedDocx(), "docx");
    assert.equal(document.format, "docx");
    assert.ok(maxRssKiB > 0 && maxRssKiB < L.rssMiB * 1024, `${maxRssKiB} KiB`);
    await executeTool(root, { id: "generated-small", name: "write_document", arguments: { path: "generated.xlsx", format: "xlsx", expectedDigest: "absent",
      sheets: [{ name: "Generated", cells: [{ address: "A1", value: "Generated" }] }] } }, new AbortController().signal, () => {}, () => {});
    assert.ok((await readFile(join(root, "generated.xlsx"))).length);
    assert.equal(resident.at(-1), 1);
  } finally { await parsers.close(); await rm(root, { recursive: true, force: true }); }
});

test("a worker's peak is its own high-water mark on Linux and the OS counter elsewhere, and an unreadable one is refused", () => {
  const linux = (read: () => string) => peakRssKiB("document_memory", "linux", read);
  assert.equal(linux(() => "Name:\tnode\nVmPeak:\t  900000 kB\nVmHWM:\t   44348 kB\nVmRSS:\t   43964 kB\n"), 44_348);
  for (const read of [() => "Name:\tnode\nVmRSS:\t   43964 kB\n", () => "VmHWM:\t0 kB\n", () => { throw new Error("Generated access denied"); }]) {
    assert.throws(() => linux(read), { code: "document_memory", message: /peak memory could not be read.*result was refused/ });
  }
  assert.equal(peakRssKiB("document_memory", "darwin", () => assert.fail("macOS does not read /proc")), process.resourceUsage().maxRSS);
});
