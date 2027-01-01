// Prints the product latency budget samples recorded with MOGURI_LATENCY_BUDGETS=report: a GitHub annotation per
// miss and a step summary table. With --enforce a miss, or a run without samples, fails the step after every sample is listed.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2), enforce = args.includes("--enforce"), paths = args.filter((arg) => arg !== "--enforce");
if (!paths.length) throw new Error("Usage: node scripts/latency-report.mjs [--enforce] <report.jsonl>...");
const samples = paths.flatMap((path) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const misses = samples.filter((sample) => !sample.within);
for (const miss of misses) console.log(`::${enforce ? "error" : "warning"} title=Latency budget miss::${miss.name} took ${miss.elapsedMs.toFixed(2)} ms; budget is ${miss.limitMs} ms.`);
console.log(`${samples.length} latency budget samples, ${misses.length} over budget.`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = samples.map((sample) => `| ${sample.name} | ${sample.elapsedMs.toFixed(1)} | ${sample.limitMs} | ${sample.within ? "within" : "**over**"} |`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`## Product latency budgets (${enforce ? "enforced" : "reported only"})`, "",
    `${samples.length} samples, ${misses.length} over budget.`, "", "| Sample | ms | Budget ms | Result |", "| --- | ---: | ---: | --- |", ...rows, ""].join("\n"));
}
if (enforce && !samples.length) { console.error("::error title=Latency budgets::No sample was recorded, so no budget was checked."); process.exitCode = 1; }
if (enforce && misses.length) process.exitCode = 1;
