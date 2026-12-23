import { parse, type ParseEntry } from "shell-quote";
import { programName } from "../../../packages/client/src/host-paths.ts";

const runtimes = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "node", "nodejs", "python", "python3", "ruby", "perl", "php", "bun", "deno", "pwsh", "powershell", "osascript", "eval", "source", "."]);
const windowsRuntimes = new Set(["cmd", "py", "pyw", "pythonw", "wscript", "cscript", "mshta", "wsl", "start"]);
const isRuntime = (program: string, platform: NodeJS.Platform) => runtimes.has(program) || platform === "win32" && windowsRuntimes.has(program);
const scriptFile = /\.(?:sh|bash|zsh|py|[cm]?js|ts|rb|pl|php|ps1)$/i, windowsScriptFile = /\.(?:psm1|vb[se]|jse|ws[fh]|hta)$|[\\/][^\\/]*\.(?:cmd|bat)$/i;
/** A bare `npm.cmd` is a program found on PATH, but a batch file named by its path is a script. */
const isScriptFile = (word: string, platform: NodeJS.Platform) => scriptFile.test(word) || platform === "win32" && windowsScriptFile.test(word);
const wrappers = new Set(["winpty", "env", "command", "exec", "sudo", "doas", "nohup", "nice", "timeout", "stdbuf"]);
const dataPipes = new Set(["jq", "grep", "rg", "cat", "head", "tail", "wc", "printf", "echo", "tee"]);
const reason = "This command contains unreviewed script execution or dynamic executable selection. Inspect the entire exact source with review_script, assess suspicious payloads/API calls, then use run_script under normal tool policy. Unsafe findings must be reported without asking to execute; only an actual user can force the exact reviewed source.";
const redirections = new Set([">", ">>", "<", ">&", "<&", "<>", ">|", "<<", "<<<"]);
type Token = ParseEntry | { unresolved: true };
/**
 * Heredoc bodies are data for the command that reads them. Drop them so their lines are not parsed as commands; the command that
 * receives them (for example `bash <<EOF`) is still checked as an interpreter.
 */
function withoutHeredocBodies(command: string): string {
  const lines = command.split("\n"), kept: string[] = [];
  let delimiters: { word: string; tabs: boolean }[] = [];
  for (const line of lines) {
    if (delimiters.length) {
      const current = delimiters[0]!;
      if ((current.tabs ? line.replace(/^\t+/, "") : line) === current.word) delimiters = delimiters.slice(1);
      continue;
    }
    kept.push(line);
    for (const match of line.matchAll(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g)) delimiters.push({ word: match[3]!, tabs: match[1] === "-" });
  }
  // Newlines separate commands; shell-quote reads them as spaces. Splitting quoted text too only makes the check stricter.
  return kept.join(" ;\n").replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g, "<< $2");
}
/**
 * `trusted` holds exact absolute paths of files the service already verified (Remote admitted skill packages). Running one of them
 * directly or as an interpreter's script argument is not unreviewed script execution; normal command approval still applies.
 */
export function unreviewedScriptCommand(command: string, depth = 0, trusted: ReadonlySet<string> = new Set(), platform: NodeJS.Platform = process.platform): string | null {
  if (depth > 4) return reason;
  let tokens: Token[];
  try { tokens = parse<{ unresolved: true }>(withoutHeredocBodies(command), () => ({ unresolved: true })); }
  catch { return "The shell expression cannot be parsed for full-source script review. Correct the expression or use the reviewed-script flow; no execution approval was requested."; }
  const groups: Token[][] = [[]];
  let redirectTarget = false;
  for (const token of tokens) {
    if (typeof token !== "string" && "comment" in token) continue;
    // A redirection target (`cat > notes.ts`) is a file the shell opens, not a program it runs.
    if (redirectTarget) { redirectTarget = false; if (typeof token === "string") continue; }
    if (typeof token !== "string" && "op" in token && redirections.has(token.op)) { redirectTarget = true; continue; }
    if (typeof token !== "string" && "op" in token && token.op !== "glob") { groups.push([]); continue; }
    groups.at(-1)!.push(token);
  }
  const commands = groups.filter((group) => group.length).map((group) => {
    const words = [...group];
    while (typeof words[0] === "string" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
    return words;
  }).filter((words) => words.length);
  for (const words of commands) {
    if (typeof words[0] !== "string") return reason;
    const program = programName(words[0], platform), args = words.slice(1);
    if (trusted.has(words[0]) || isRuntime(program, platform) && !["eval", "source", "."].includes(program) && typeof args[0] === "string" && trusted.has(args[0])) continue;
    if (isRuntime(program, platform)) {
      if (args.length === 1 && typeof args[0] === "string" && ["--version", "-V", "-v", "--help", "-h"].includes(args[0])) continue;
      const inline = args.findIndex((argument) => typeof argument === "string" && ["-c", "-e", "--eval", "-p", "--print"].includes(argument));
      const source = args[inline + 1];
      if (inline >= 0 && typeof source === "string") {
        if (["sh", "bash", "zsh", "dash", "ksh"].includes(program)) {
          const nested = unreviewedScriptCommand(source, depth + 1, trusted, platform);
          if (nested) return nested;
        }
        continue;
      }
      return reason;
    }
    if (["curl", "wget"].includes(program)) {
      for (const argument of args) {
        if (typeof argument !== "string") return reason;
        if (/\.(?:sh|bash|zsh|py|[cm]?js|ts|rb|pl|php|ps1)(?:[?#].*)?$/i.test(argument)) return reason;
        if (!/^https?:\/\//i.test(argument)) continue;
        let url: URL;
        try { url = new URL(argument); } catch { return reason; }
        if (["raw.githubusercontent.com", "gist.githubusercontent.com"].includes(url.hostname) ||
          /\/(?:raw|blob|releases\/download)\//.test(url.pathname) || url.pathname.includes("/-/raw/")) return reason;
      }
    }
    if (/^\.\.?\//.test(words[0]) || platform === "win32" && /^\.\.?\\/.test(words[0]) || isScriptFile(words[0], platform)) return reason;
    if (wrappers.has(program) && args.some((word) => typeof word !== "string" || isRuntime(programName(word, platform), platform) || isScriptFile(word, platform))) return reason;
  }
  const downloader = commands.some((words) => typeof words[0] === "string" && ["curl", "wget"].includes(programName(words[0], platform)));
  if (downloader && commands.length > 1 && commands.some((words) => typeof words[0] !== "string" ||
    !["curl", "wget"].includes(programName(words[0], platform)) && !dataPipes.has(programName(words[0], platform)))) return reason;
  return null;
}

const PERMANENT_CHANGES: [RegExp, string][] = [
  [/(?:^|[\s;&|(`])(?:sudo|doas)\s/, "runs a command as an administrator"],
  [/(?:^|[\s;&|(`])brew\s+(?:install|reinstall|upgrade|tap|link|services\s+start)\b/, "installs software with Homebrew"],
  [/(?:^|[\s;&|(`])(?:port|mas)\s+install\b|(?:^|[\s;&|(`])(?:softwareupdate|installer)\s|(?:^|[\s;&|(`])xcode-select\s+--install\b/, "installs software on this Mac"],
  [/(?:^|[\s;&|(`])(?:apt|apt-get|dnf|yum|zypper|snap|flatpak)\s+(?:-\S+\s+)*(?:install|reinstall|upgrade|dist-upgrade|full-upgrade)\b|(?:^|[\s;&|(`])pacman\s+-S\w*\b|(?:^|[\s;&|(`])apk\s+add\b/, "installs software with the system package manager"],
  [/(?:^|[\s;&|(`])(?:npm|pnpm|bun)\s+(?:i|install|add)\b[^;&|]*(?:\s-g\b|\s--global\b|\s--location[= ]global\b)|(?:^|[\s;&|(`])yarn\s+global\s+add\b/, "installs a global package"],
  [/(?:^|[\s;&|(`])(?:pipx|uv\s+tool|cargo|go|gem)\s+install\b|(?:^|[\s;&|(`])pip3?\s+install\b[^;&|]*\s--user\b/, "installs a tool for the whole user account"],
  [/(?:^|[\s;&|(`])gh\s+repo\s+(?:create|fork|delete|archive|rename)\b|(?:^|[\s;&|(`])gh\s+api\b[^;&|]*\b(?:user|orgs\/[^\s/]+)\/repos\b/, "creates or changes a GitHub repository"],
  [/(?:^|[\s;&|(`])(?:curl|wget)\b[^;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/, "pipes a downloaded script into a shell"],
  [/(?:^|[\s;&|(`])launchctl\s+(?:load|bootstrap|enable)\b|(?:^|[\s;&|(`])systemctl\s+(?:-\S+\s+)*enable\b|(?:^|[\s;&|(`])crontab\s/, "installs a background job"],
  [/(?:^|[\s;&|(`])(?:runas|gsudo)\s/, "runs a command as an administrator"],
  [/(?:^|[\s;&|(`])(?:winget|choco|scoop)\s+(?:-\S+\s+)*(?:install|add|upgrade|update|import)\b|(?:^|[\s;&|(`])msiexec\s/, "installs software on this computer"],
  [/(?:^|[\s;&|(`])(?:schtasks\s[^;&|]*\/create|sc\s+(?:create|config)|reg\s+(?:add|import)|setx)\b/, "changes Windows settings or installs a background job"],
];
/**
 * Autopilot runs ordinary commands without asking (D90). It still asks for the few that change the computer or the user's
 * accounts beyond the project: administrator commands, permanent software installs, background jobs and repository creation.
 */
export function permanentChange(command: string, platform: NodeJS.Platform = process.platform): string | null {
  // Windows runs `NPM.CMD` as `npm`, so both spellings are checked. Git Bash writes a `/create` option as `//create`.
  const spellings = platform === "win32" ? [command, command.toLowerCase().replace(/\.(?:exe|com|cmd|bat)(?=["'\s;&|)]|$)/g, "").replaceAll("//", "/")] : [command];
  const match = PERMANENT_CHANGES.find(([pattern]) => spellings.some((text) => pattern.test(text)));
  return match ? `This command ${match[1]}, so it needs your approval even on Autopilot.` : null;
}

const ciReads: Record<string, ReadonlySet<string>> = {
  pr: new Set(["checks", "view", "status", "list", "diff"]),
  run: new Set(["view", "list", "watch"]),
  workflow: new Set(["view", "list"]),
};
const ciApiPath = /^\/?repos\/[^/\s]+\/[^/\s]+\/(?:actions\/(?:runs|jobs|workflows|artifacts)\b|commits\/[^/\s]+\/(?:check-runs|check-suites|status|statuses)\b|check-runs\/|check-suites\/|statuses\/|pulls(?:\/\d+(?:\/(?:commits|files|reviews|comments))?)?(?:\?|$))/;
/**
 * Reading CI and pull request state with the user's own `gh` changes nothing, so it runs without asking at every autonomy level
 * (deny rules and a deny default still win). Only one literal `gh` read, optionally piped into plain text filters, qualifies:
 * anything with a write flag, a redirection, a variable or a second command is an ordinary command again.
 */
export function readOnlyCiCommand(command: string): boolean {
  let tokens: ParseEntry[];
  try { tokens = parse(command, () => { throw new Error("variable"); }); } catch { return false; }
  const groups: string[][] = [[]];
  for (const token of tokens) {
    if (typeof token === "string") { groups.at(-1)!.push(token); continue; }
    if ("op" in token && token.op === "|") { groups.push([]); continue; }
    return false;
  }
  const [read, ...filters] = groups;
  if (!read || read[0] !== "gh" || filters.some((words) => !words.length || !dataPipes.has(words[0]!) || words[0] === "tee")) return false;
  const [, group, action, ...rest] = read;
  if (rest.some((word) => ["--web", "-w"].includes(word))) return false;
  if (group === "api") {
    const args = [action, ...rest].filter((word): word is string => typeof word === "string");
    let path: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const word = args[index]!;
      if (["-X", "--method"].includes(word)) { if (args[++index]?.toUpperCase() !== "GET") return false; continue; }
      if (/^(?:-X|--method=)/.test(word)) { if (word.replace(/^(?:-X|--method=)/, "").toUpperCase() !== "GET") return false; continue; }
      if (/^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/.test(word) || /^-[fF]./.test(word)) return false;
      if (["-H", "--header", "-q", "--jq", "-t", "--template", "--hostname", "--cache"].includes(word)) { index++; continue; }
      if (word.startsWith("-")) continue;
      if (path !== undefined) return false;
      path = word;
    }
    return path !== undefined && ciApiPath.test(path);
  }
  return Boolean(group && action && ciReads[group]?.has(action));
}
