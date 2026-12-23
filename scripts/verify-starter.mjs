// Follows the starter README as a new developer would: a clean folder outside the checkout, the packed SDK, no registry token,
// no install-script approval and no source checkout. The demo then runs in a real terminal that types the answers.
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import pty from "node-pty";
import { npm, tsc } from "./tool-commands.mjs";
// CI stretches harness deadlines on slower shared runners (#1).
const ciTime = (milliseconds) => milliseconds * Math.max(1, Number(process.env.MOGURI_TEST_TIME_SCALE) || 1);
const seconds = (since) => ((performance.now() - since) / 1000).toFixed(1);

const temporary = await mkdtemp(join(tmpdir(), "moguri-starter-consumer-"));
try {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const archive = process.argv[2] ? resolve(process.argv[2]) :
    join(temporary, JSON.parse(npm(["pack", "--json", "--pack-destination", temporary], { encoding: "utf8" }))[0].filename);
  const project = join(temporary, "my-agent"), userConfig = join(temporary, "empty-npmrc");
  await mkdir(project);
  await writeFile(userConfig, "");
  // No registry credential reaches npm: an empty user configuration and no token variables.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/token|_auth/i.test(name))), NPM_CONFIG_USERCONFIG: userConfig };
  const started = performance.now();
  npm(["install", "--save-exact", archive], { cwd: project, env, stdio: "inherit" });
  const installed = seconds(started);
  // The decision package is only on GitHub Packages, which needs a token, so the SDK archive has to bring it.
  await stat(join(project, "node_modules", manifest.name, "node_modules", "@moguri-dev", "decision", "package.json"));
  await cp(join(project, "node_modules", manifest.name, "examples", "starter"), project, { recursive: true });
  tsc(["--project", "tsconfig.json"], { cwd: project, env, stdio: "inherit" }, project);

  /** Runs the starter in a terminal. `replies` maps text the starter prints to the keys typed once in answer. */
  const drive = (args, replies) => new Promise((done, fail) => {
    const pending = [...replies], terminal = pty.spawn(process.execPath, ["starter.mts", ...args], { cwd: project, env, cols: 200, rows: 50 });
    let output = "", scanned = 0;
    const timer = setTimeout(() => { terminal.kill(); fail(new Error(`The starter did not finish in time. Output so far:\n${output}`)); }, ciTime(120_000));
    terminal.onData((data) => {
      output += data;
      while (pending.length) {
        const at = output.indexOf(pending[0].after, scanned);
        if (at < 0) break;
        scanned = at + pending[0].after.length;
        terminal.write(pending.shift().keys);
      }
    });
    terminal.onExit(({ exitCode }) => { clearTimeout(timer); done({ exitCode, output: stripVTControlCharacters(output).replaceAll("\r\n", "\n") }); });
  });
  const expect = (run, label, checks) => {
    for (const [name, pattern] of Object.entries(checks)) {
      if (!(pattern instanceof RegExp ? pattern.test(run.output) : pattern)) throw new Error(`${label}: ${name} is missing or wrong (exit ${run.exitCode}). Output:\n${run.output}`);
    }
  };
  const gone = async (output) => {
    const repository = /^Repository: (.+)$/m.exec(output)?.[1];
    return Boolean(repository) && await stat(repository).then(() => false, (error) => error.code === "ENOENT");
  };
  const cancel = { after: "3 4 5 ", keys: "\x03" };

  const demoStarted = performance.now();
  const allowed = await drive(["--demo"], [{ after: "Allow this? [y/N]", keys: "y\r" }, cancel]);
  const demo = seconds(demoStarted);
  expect(allowed, "Demo with the write allowed", {
    "a clean exit": allowed.exitCode === 0,
    "the streamed answer": /I will read greeting\.txt before changing it\./,
    "the approval prompt": /Approval needed: write_file/,
    "the proposed diff": /\+\+\+ greeting\.txt \(proposed\)\n@@[^\n]*\n Hello from the Moguri starter\.\n\+Welcome to your first Moguri session\./,
    "the applied change": /\[turn completed\]\n\nUncommitted changes in [^\n]+\ndiff --git a\/greeting\.txt b\/greeting\.txt[^]*\n\+Welcome to your first Moguri session\./,
    "the cancelled turn": /Cancelling the turn\.\.\.[^]*\[turn stopped\]/,
    "a stream that stopped early": !/ 60 /.test(allowed.output),
    "a removed work folder": await gone(allowed.output),
  });
  const denied = await drive(["--demo"], [{ after: "Allow this? [y/N]", keys: "n\r" }, cancel]);
  expect(denied, "Demo with the write denied", {
    "a clean exit": denied.exitCode === 0,
    "the denial": /Denied\.[^]*Nothing was written, so greeting\.txt is unchanged\./,
    "an untouched file": !/Uncommitted changes in [^\n]+\ndiff --git/.test(denied.output),
    "the cancelled turn": /\[turn stopped\]/,
    "a removed work folder": await gone(denied.output),
  });
  const usage = await drive([], []);
  expect(usage, "Starter without options", { "a usage error": usage.exitCode === 2, "the usage text": /Pass --demo, or both --base-url and --model\.[^]*Usage:/ });
  console.log(`Verified the standalone starter from ${archive} on ${process.platform}-${process.arch}: install ${installed} s, demo ${demo} s. No registry token, install script or source checkout was used.`);
} finally {
  await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
// On Windows node-pty keeps a thread for every ended terminal, which would keep this script running.
process.exit(0);
