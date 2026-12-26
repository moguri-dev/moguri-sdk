// `npm test` on every platform: the full suite, one shard of it with MOGURI_TEST_SHARD=1/3, or only the test files named after `--`.
// MOGURI_TEST_CONCURRENCY=2 runs two test files at a time instead of one.
import { spawn } from "node:child_process";
import { delimiter } from "node:path";

const shard = process.env.MOGURI_TEST_SHARD, concurrency = process.env.MOGURI_TEST_CONCURRENCY ?? "1", extra = process.argv.slice(2), isOption = (value) => value.startsWith("--"), named = extra.filter((value) => !isOption(value));
// npm puts node_modules/.bin first on PATH. Its `node` comes from the `node` package, whose file without `.exe` is plain text on Windows, and
// Git Bash runs that one. The installed Node is used instead, as for a test started without npm.
if (process.platform === "win32") process.env.PATH = (process.env.PATH ?? "").split(delimiter).filter((folder) => !/[\\/]node_modules[\\/]\.bin$/i.test(folder)).join(delimiter);
const child = spawn(process.execPath, ["--import", "tsx", "--test", `--test-concurrency=${concurrency}`, "--test-force-exit",
  ...(shard ? [`--test-shard=${shard}`] : []), ...extra.filter(isOption), ...(named.length ? named : ["tests/*.test.ts"])], { stdio: "inherit" });
child.once("error", (error) => { console.error("The test runner did not start:", error); process.exitCode = 1; });
child.once("exit", (code, signal) => { process.exitCode = code ?? 1; if (signal) console.error(`The test runner stopped with ${signal}.`); });
