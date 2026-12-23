import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { environmentValue } from "../../packages/client/src/host-environment.ts";
import { gitBashEnvironment, requireGitBash } from "../../apps/service/src/windows-programs.ts";

const windows = process.platform === "win32";
/** What the program runs: a Node.js file, or shell source. `env` is set for it on top of what it inherits. */
export type GeneratedCommand = ({ node: string } | { shell: string }) & { env?: Record<string, string> };
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

// Windows starts only real executables without a shell, so one small launcher is built once and linked under each program's name.
const LAUNCHER = `const {spawnSync}=require("node:child_process");const {readFileSync}=require("node:fs");
const {command,args,env}=JSON.parse(readFileSync(process.execPath+".json","utf8"));
const result=spawnSync(command,[...args,...process.argv.slice(2)],{stdio:"inherit",windowsHide:true,env:{...process.env,...env}});
if(result.error)console.error(result.error.message);process.exit(result.status??1);`;
function launcher(): string {
  const directory = join(tmpdir(), `moguri-generated-launcher-${process.version}`), path = join(directory, "launcher.exe");
  if (existsSync(path)) return path;
  mkdirSync(directory, { recursive: true });
  const name = `launcher-${process.pid}`, output = join(directory, `${name}.exe`);
  writeFileSync(join(directory, `${name}.cjs`), LAUNCHER);
  writeFileSync(join(directory, `${name}.json`), JSON.stringify({ main: join(directory, `${name}.cjs`), output, disableExperimentalSEAWarning: true }));
  execFileSync(process.execPath, ["--build-sea", join(directory, `${name}.json`)], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  renameSync(output, path);
  return path;
}
/** Creates an executable at `path` (plus `.exe` on Windows) and returns the path to run. */
export function generatedProgram(path: string, command: GeneratedCommand): string {
  if (!windows) {
    const variables = Object.entries(command.env ?? {}).map(([name, value]) => `${name}=${quoted(value)} `).join("");
    writeFileSync(path, "node" in command ? `#!/bin/sh\n${variables}exec ${quoted(process.execPath)} ${quoted(command.node)} "$@"\n` : `#!/bin/sh\n${Object.entries(command.env ?? {}).map(([name, value]) => `export ${name}=${quoted(value)}\n`).join("")}${command.shell}\n`, { mode: 0o755 });
    return path;
  }
  const executable = /\.exe$/i.test(path) ? path : `${path}.exe`;
  // A hard link saves 90 MiB per program but cannot cross to another drive.
  try { linkSync(launcher(), executable); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error; copyFileSync(launcher(), executable); }
  const bash = "shell" in command ? requireGitBash() : null;
  writeFileSync(`${executable}.json`, JSON.stringify("node" in command ? { command: process.execPath, args: [command.node], env: command.env } :
    { command: bash!.bash, args: ["-c", `eval "$MOGURI_GENERATED_SHELL"`, basename(path)], env: { ...command.env, MOGURI_GENERATED_SHELL: command.shell, PATH: gitBashEnvironment(bash!, { PATH: environmentValue(process.env, "PATH") }).PATH } }));
  return executable;
}
/** A terminal program that runs this shell source instead of the user's shell. */
export function shellTerminal(source: string): { executable: string; args: string[] } {
  return { executable: windows ? join(dirname(requireGitBash().bash), "sh.exe") : "/bin/sh", args: ["-c", source] };
}

/** Prints the working folder. Git Bash's own `pwd` shows a mounted spelling such as `/tmp/...`, so Windows asks for the drive path. */
export const printFolder = process.platform === "win32" ? "pwd -W" : "pwd";
