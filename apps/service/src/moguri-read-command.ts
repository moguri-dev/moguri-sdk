import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { escapesRoot, pathInRoot } from "../../../packages/client/src/private-files.ts";

/**
 * D155. Claude Code has no search tool of its own on every platform and searches with shell commands, so an Ask Moguri chat, which is
 * read-only, accepts commands that can only read and search its folder. This is an allowlist: a program, flag, expansion, redirection or
 * path that is not recognized makes the whole command unrecognized.
 */
interface Word { text: string; /** Has an unquoted `*`, `?` or `[`. */ glob: boolean }
type Token = Word | { op: string };
interface Program { /** One-letter flags without, and with, a value. */ flags: string; valued?: string; long?: readonly string[]; longValued?: readonly string[]; /** The first operand is a pattern, not a path. */ pattern?: true; /** `-20` is a line count. */ count?: true }
const SEARCH: Program = { flags: "abcEFGHhIiLlnoPqRrsSvwx", valued: "ABCegm", pattern: true, count: true,
  long: ["recursive", "ignore-case", "line-number", "files-with-matches", "files-without-match", "count", "fixed-strings", "extended-regexp", "perl-regexp", "word-regexp", "line-regexp", "invert-match", "only-matching", "no-filename", "with-filename", "no-messages", "quiet", "color", "colour"],
  longValued: ["include", "exclude", "exclude-dir", "regexp", "max-count", "after-context", "before-context", "context", "color", "colour"] };
const PROGRAMS: Record<string, Program> = {
  grep: SEARCH, egrep: SEARCH, fgrep: SEARCH,
  rg: { flags: "acFHIiLlNnoPpqSsUuvwx", valued: "ABCegmMtT", pattern: true,
    long: ["ignore-case", "smart-case", "line-number", "no-line-number", "files-with-matches", "files-without-match", "count", "count-matches", "fixed-strings", "word-regexp", "line-regexp", "invert-match", "only-matching", "no-filename", "with-filename", "heading", "no-heading", "hidden", "no-ignore", "multiline", "trim", "json", "column", "quiet", "pcre2"],
    longValued: ["glob", "iglob", "type", "type-not", "regexp", "max-count", "max-columns", "max-depth", "after-context", "before-context", "context", "color", "sort"] },
  ls: { flags: "1AaCdFGghiklmnopRrSstTuUx", long: ["all", "almost-all", "recursive", "human-readable", "color"], longValued: ["color"] },
  cat: { flags: "AbEenstTuv" }, nl: { flags: "", valued: "bw" }, head: { flags: "q", valued: "nc", count: true, longValued: ["lines", "bytes"] }, tail: { flags: "q", valued: "nc", count: true, longValued: ["lines", "bytes"] },
  wc: { flags: "clmw", long: ["lines", "words", "bytes", "chars"] }, sort: { flags: "bdfghnruV", valued: "kt" }, cut: { flags: "s", valued: "bcdf" },
  basename: { flags: "" }, dirname: { flags: "" }, pwd: { flags: "LP" }, true: { flags: "" },
};
const FIND_TESTS = new Set(["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-size"]), FIND_PLAIN = new Set(["-print", "-not", "!", "-o", "-or", "-a", "-and", "(", ")"]);
const SED_PRINT = /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?p;? ?)+$/;
const QUIET = /^(?:2>&1|[12&]?>\/dev\/null)(?=\s|[;|&]|$)/;

/** Words and operators of a command without any expansion; null when the shell would expand, substitute, redirect or background something. */
function tokens(command: string): Token[] | null {
  const result: Token[] = [];
  let text = "", open = false, glob = false;
  const end = () => { if (open) result.push({ text, glob }); text = ""; open = false; glob = false; };
  for (let index = 0; index < command.length;) {
    const char = command[index]!, rest = command.slice(index);
    if (char === "'") {
      const close = command.indexOf("'", index + 1);
      if (close < 0) return null;
      text += command.slice(index + 1, close); open = true; index = close + 1; continue;
    }
    if (char === '"') {
      open = true; index += 1;
      for (;;) {
        const inner = command[index];
        if (inner === undefined || inner === "`" || inner === "$" && !/^\$["\s|)]/.test(command.slice(index))) return null;
        if (inner === '"') { index += 1; break; }
        if (inner === "\\" && /["\\$`]/.test(command[index + 1] ?? "")) { text += command[index + 1]!; index += 2; continue; }
        text += inner; index += 1;
      }
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (next === undefined || next === "\n" || next === "\r") return null;
      text += next; open = true; index += 2; continue;
    }
    if (char === " " || char === "\t") { end(); index += 1; continue; }
    const quiet = open ? null : rest.match(QUIET);
    if (quiet) { index += quiet[0].length; continue; }
    const op = rest.match(/^(?:&&|\|\||[|;])/)?.[0];
    if (op) { end(); result.push({ op }); index += op.length; continue; }
    if (char === "{") {
      // Inside a word, and with plain names only, brace expansion can't add an option or leave the folder.
      const group = open && rest.match(/^\{[A-Za-z0-9_*,-]+\}/)?.[0];
      if (!group) return null;
      text += group; open = true; glob = true; index += group.length; continue;
    }
    if (/[`$&<>(){}#\n\r\0]/.test(char) || !open && (char === "~" || char === "=")) return null;
    if (/[*?[]/.test(char)) glob = true;
    text += char; open = true; index += 1;
  }
  end();
  return result;
}
/** An operand that stays in the folder whatever directory inside it the command runs in. */
function insideFolder(word: Word, root: string): boolean {
  const parts = word.text.split(/[\\/]/);
  if (!word.text || parts.includes("..") || word.glob && parts.some((part) => part.startsWith(".") && /[*?[{]/.test(part))) return false;
  if (!isAbsolute(word.text)) { if (word.text.startsWith("-")) return false; }
  else if (escapesRoot(pathInRoot(root, word.text))) return false;
  const target = resolve(root, word.text);
  return word.glob || !existsSync(target) || !escapesRoot(pathInRoot(realpathSync.native(root), realpathSync.native(target)));
}
function readsOnly(name: string, words: readonly Word[], root: string): boolean {
  // The shell turns an unquoted pattern into file names before the program sees it, wherever it stands.
  if (words.some((word) => word.glob && !word.text.startsWith("-") && !insideFolder(word, root) || word.glob && word.text.split(/[\\/]/).includes(".."))) return false;
  if (name === "echo") return true;
  if (name === "sed") {
    const [quiet, script, ...files] = words;
    return quiet?.text === "-n" && Boolean(script && SED_PRINT.test(script.text)) && files.every((word) => insideFolder(word, root));
  }
  if (name === "find") {
    for (let index = 0, tests = false; index < words.length; index++) {
      const word = words[index]!;
      if (FIND_TESTS.has(word.text)) { tests = true; index += 1; if (!words[index]) return false; }
      else if (FIND_PLAIN.has(word.text)) tests = true;
      else if (tests || !insideFolder(word, root)) return false;
    }
    return true;
  }
  const program = Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name]! : null;
  if (!program) return false;
  let pattern = program.pattern ?? false, options = true;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!, value = word.text;
    if (options && value === "--") { options = false; continue; }
    if (options && value.startsWith("--")) {
      const [flag, given] = [value.slice(2).split("=")[0]!, value.includes("=")];
      if (given ? !program.longValued?.includes(flag) : !program.long?.includes(flag) && !program.longValued?.includes(flag)) return false;
      if (flag === "regexp") pattern = false;
      if (!given && !program.long?.includes(flag) && !words[++index]) return false;
      continue;
    }
    if (options && value.length > 1 && value.startsWith("-")) {
      if (program.count && /^-\d+$/.test(value)) continue;
      for (let at = 1; at < value.length; at++) {
        const flag = value[at]!;
        if (program.valued?.includes(flag)) { if (flag === "e") pattern = false; if (at === value.length - 1 && !words[++index]) return false; break; }
        if (!program.flags.includes(flag)) return false;
      }
      continue;
    }
    if (pattern) { pattern = false; continue; }
    if (!insideFolder(word, root)) return false;
  }
  return true;
}
/** Whether a shell command can only read and search inside `root`. */
export function moguriReadCommand(command: string, root: string, nested = false): boolean {
  if (command.length > 4000) return false;
  const parsed = tokens(command.trim());
  if (!parsed?.length) return false;
  const shell = parsed.length === 3 && parsed.every((token): token is Word => "text" in token) ? parsed : null;
  // Codex records its commands as `/bin/zsh -lc '...'`.
  if (shell && /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh$/.test(shell[0]!.text) && /^-l?c$/.test(shell[1]!.text)) return !nested && moguriReadCommand(shell[2]!.text, root, true);
  const commands: Word[][] = [[]];
  for (const token of parsed) if ("op" in token) commands.push([]); else commands.at(-1)!.push(token);
  if (parsed.at(-1) && "op" in parsed.at(-1)! && (parsed.at(-1) as { op: string }).op === ";") commands.pop();
  return commands.every(([program, ...words]) => {
    if (!program || program.glob) return false;
    return program.text === "cd" ? words.length === 1 && insideFolder(words[0]!, root) : readsOnly(program.text, words, root);
  });
}
