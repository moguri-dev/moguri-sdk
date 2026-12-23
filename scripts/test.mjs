// `npm test` on every platform: the full suite, or one shard of it with MOGURI_TEST_SHARD=1/3.
import { spawn } from "node:child_process";

const shard = process.env.MOGURI_TEST_SHARD;
const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1", "--test-force-exit",
  ...(shard ? [`--test-shard=${shard}`] : []), "tests/*.test.ts", ...process.argv.slice(2)], { stdio: "inherit" });
child.once("error", (error) => { console.error("The test runner did not start:", error); process.exitCode = 1; });
child.once("exit", (code, signal) => { process.exitCode = code ?? 1; if (signal) console.error(`The test runner stopped with ${signal}.`); });
