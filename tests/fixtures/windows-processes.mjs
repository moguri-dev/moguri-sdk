import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile), system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
/** IDs of the live processes whose command line contains `text`, except the query itself and this process. */
export async function processesWith(text) {
  const query = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:GENERATED_TEXT) -and $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }";
  const { stdout } = await run(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", query], { env: { ...process.env, GENERATED_TEXT: text }, windowsHide: true, timeout: 60_000 });
  return stdout.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => pid > 0 && pid !== process.pid);
}
/** The accounts an access list names, as Windows' own tool reports them. */
export async function accountsWithAccess(path) {
  const { stdout } = await run(join(system, "icacls.exe"), [path], { windowsHide: true, timeout: 30_000 });
  return stdout.replace(path, "").split(/\r?\n/).flatMap((line) => /^\s+(.+?):\(/.exec(line)?.[1]?.trim() ?? []);
}
