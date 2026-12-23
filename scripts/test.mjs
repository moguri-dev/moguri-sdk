// `npm test` on every platform: the full suite, one shard of it with MOGURI_TEST_SHARD=1/3, or only the test files named after `--`.
import { spawn } from "node:child_process";
import { delimiter, dirname } from "node:path";

const shard = process.env.MOGURI_TEST_SHARD, extra = process.argv.slice(2), isOption = (value) => value.startsWith("--"), named = extra.filter((value) => !isOption(value));
// npm puts node_modules/.bin first on PATH. Its `node` comes from the `node` package, which on Windows is a text file Git Bash cannot run.
if (process.platform === "win32") process.env.PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`;
const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1", "--test-force-exit",
  ...(shard ? [`--test-shard=${shard}`] : []), ...extra.filter(isOption), ...(named.length ? named : ["tests/*.test.ts"])], { stdio: "inherit" });
child.once("error", (error) => { console.error("The test runner did not start:", error); process.exitCode = 1; });
child.once("exit", (code, signal) => { process.exitCode = code ?? 1; if (signal) console.error(`The test runner stopped with ${signal}.`); });
