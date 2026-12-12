import assert from "node:assert/strict";
import test from "node:test";
import { installLogTimestamps, timestampedLine } from "../apps/service/src/log-timestamps.ts";

test("service log lines carry an ISO time on every line, and the console is restored", () => {
  const at = new Date("2030-01-02T03:04:05.678Z");
  assert.equal(timestampedLine(at, ["Generated %s ready", "service"]), "2030-01-02T03:04:05.678Z Generated service ready");
  assert.equal(timestampedLine(at, ["Generated first\nGenerated second"]), "2030-01-02T03:04:05.678Z Generated first\n2030-01-02T03:04:05.678Z Generated second");
  const lines: string[] = [], original = console.error;
  console.error = (...args: unknown[]) => { lines.push(String(args[0])); };
  try {
    const restore = installLogTimestamps(() => at);
    console.error("Generated failure:", "generated_code");
    restore();
    console.error("Generated plain");
  } finally { console.error = original; }
  assert.deepEqual(lines, ["2030-01-02T03:04:05.678Z Generated failure: generated_code", "Generated plain"]);
});
