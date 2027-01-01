import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertLatencyBudget, assertOperationLatency, latencyBudgetMode } from "./fixtures/latency-budgets.ts";

test("each routine operation fails above 500 ms rather than passing on an average", () => {
  for (const operation of ["session.create", "draft.save", "message.send", "session.organize", "session.archive"]) {
    assert.doesNotThrow(() => assertOperationLatency(operation, 500, "enforce"));
    assert.throws(() => assertOperationLatency(operation, 500.001, "enforce"), new RegExp(`${operation}.*500`));
  }
});

test("authenticated deletion and cold startup have explicit separate ceilings", () => {
  for (const [operation, limit] of [["session.delete", 700], ["startup.window", 1500], ["startup.ready", 3000]] as const) {
    assert.doesNotThrow(() => assertOperationLatency(operation, limit, "enforce"));
    assert.throws(() => assertOperationLatency(operation, limit + 0.001, "enforce"), new RegExp(`${operation}.*${limit}`));
  }
});

test("unknown operations and invalid clock observations cannot silently pass", () => {
  for (const operation of ["generated-unconfigured-operation", "__proto__", "toString"]) {
    assert.throws(() => assertOperationLatency(operation, 0, "enforce"), /No latency budget/);
  }
  for (const elapsed of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => assertOperationLatency("draft.save", elapsed, "enforce"), /finite and nonnegative/);
  }
});

test("CI modes skip or report a miss without failing, while invalid observations still fail", () => {
  assert.equal(latencyBudgetMode(""), "enforce"); assert.equal(latencyBudgetMode("enforce"), "enforce"); assert.equal(latencyBudgetMode("report"), "report"); assert.equal(latencyBudgetMode("skip"), "skip");
  assert.throws(() => latencyBudgetMode("relaxed"), /Unknown MOGURI_LATENCY_BUDGETS/);
  const report = process.env.MOGURI_LATENCY_REPORT;
  delete process.env.MOGURI_LATENCY_REPORT;
  try {
    for (const mode of ["report", "skip"] as const) assert.doesNotThrow(() => assertOperationLatency("session.delete", 700.001, mode));
  } finally { if (report !== undefined) process.env.MOGURI_LATENCY_REPORT = report; }
  for (const mode of ["report", "skip"] as const) {
    assert.throws(() => assertLatencyBudget("generated component", Number.NaN, 50, mode), /finite and nonnegative/);
    assert.throws(() => assertOperationLatency("generated-unconfigured-operation", 0, mode), /No latency budget/);
  }
});

test("the CI summary lists every sample and fails on a miss or an empty run only when it enforces", () => {
  const directory = mkdtempSync(join(tmpdir(), "moguri-latency-report-"));
  try {
    const write = (name: string, samples: object[]) => { const path = join(directory, name); writeFileSync(path, samples.map((sample) => `${JSON.stringify(sample)}\n`).join("")); return path; };
    const within = { name: "generated.fast", elapsedMs: 10, limitMs: 500, within: true }, over = { name: "generated.slow", elapsedMs: 501, limitMs: 500, within: false };
    const report = (...args: string[]) => spawnSync(process.execPath, ["scripts/latency-report.mjs", ...args], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
    const good = write("good.jsonl", [within]), bad = write("bad.jsonl", [over, within, over]), empty = write("empty.jsonl", []);
    assert.equal(report("--enforce", good).status, 0);
    const failed = report("--enforce", good, bad);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout.match(/::error title=Latency budget miss::generated\.slow took 501\.00 ms/g)?.length, 2);
    assert.match(failed.stdout, /4 latency budget samples, 2 over budget/);
    assert.equal(report("--enforce", empty).status, 1);
    const reported = report(bad);
    assert.equal(reported.status, 0);
    assert.match(reported.stdout, /::warning title=Latency budget miss/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
