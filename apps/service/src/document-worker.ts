import { DOCUMENT_LIMITS as L, DocumentFormatSchema } from "../../../packages/protocol/src/documents.ts";
import { DOCUMENT_WATCHDOG_URL } from "./document-watchdog.ts";
import { peakRssKiB } from "./peak-memory.ts";
import { Value } from "typebox/value";
import { Worker } from "node:worker_threads";

console.log = (...values: unknown[]) => console.error(...values);
const watchdog = new Worker(new URL(DOCUMENT_WATCHDOG_URL), { workerData: { deadline: Date.now() + L.timeoutMs, rssBytes: L.rssMiB * 1024 * 1024 },
  resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 } });
let stopping = false;
watchdog.on("exit", () => { if (!stopping) process.kill(process.pid, "SIGKILL"); });
try {
  // The parser loads while the watchdog starts; the document is read only once the watchdog runs.
  const parser = import("./document-extract.ts");
  parser.catch(() => {});
  await new Promise<void>((resolve, reject) => { watchdog.once("message", (value) => value === "ready" ? resolve() : reject(new Error("Invalid watchdog readiness."))); watchdog.once("error", reject); });
  const { DocumentExtractionError, extractDocument } = await parser;
  const format = process.argv[2];
  if (!Value.Check(DocumentFormatSchema, format)) throw new DocumentExtractionError("document_format", "Choose PDF, DOCX or XLSX.");
  const buffers: Buffer[] = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    const value = Buffer.from(chunk); bytes += value.length;
    if (bytes > L.originalBytes) throw new DocumentExtractionError("document_limit", "The document exceeds 8 MiB.");
    buffers.push(value);
  }
  const document = await extractDocument(Buffer.concat(buffers), format);
  process.stdout.write(JSON.stringify({ ok: true, document, maxRssKiB: peakRssKiB("document_memory") }));
} catch (error) {
  const known = error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("document_");
  process.stdout.write(JSON.stringify({ ok: false, code: known ? error.code : "document_parse",
    message: known ? error.message : error instanceof Error && error.name === "PasswordException" ? "Encrypted/password-protected documents are unsupported." : "Document parsing failed: malformed or unsupported content. Nothing was attached." }));
  process.exitCode = 1;
} finally {
  stopping = true; await watchdog.terminate();
}
