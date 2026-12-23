import { readGit } from "./project-git.ts";

export type GitFileMode = "100644" | "100755";
/** The Git mode of each file. Windows has no executable bit, so there Git keeps the mode a tracked file has in the index and adds new files as 100644. */
export async function gitFileModes(root: string, files: readonly { path: string; mode: number }[], signal: AbortSignal): Promise<Map<string, GitFileMode>> {
  if (process.platform !== "win32") return new Map(files.map((file) => [file.path, file.mode & 0o111 ? "100755" : "100644"]));
  const executable = new Set((files.length ? await readGit(root, ["ls-files", "--stage", "-z", "--", ...files.map((file) => file.path)], signal) : "").split("\0")
    .flatMap((line) => line.startsWith("100755 ") ? [line.slice(line.indexOf("\t") + 1)] : []));
  return new Map(files.map((file) => [file.path, executable.has(file.path) ? "100755" : "100644"]));
}

/**
 * The bytes `git add` would store for each working file. Git for Windows turns on core.autocrlf, which checks text files out with CRLF
 * and stores them with LF, so committing the working bytes would mark every line as changed. Other platforms store them as they are.
 */
export async function gitCheckinBytes(root: string, files: readonly { path: string; bytes: Buffer }[], signal: AbortSignal): Promise<Buffer[]> {
  const stored = files.map((file) => file.bytes);
  if (process.platform !== "win32" || !files.some((file) => file.bytes.includes("\r\n"))) return stored;
  const automatic = (await readGit(root, ["config", "--null", "--list"], signal)).split("\0").findLast((entry) => entry.startsWith("core.autocrlf\n"));
  if (!/\n(?:true|input)$/i.test(automatic ?? "")) return stored;
  const converted = new Set((await readGit(root, ["ls-files", "--eol", "-z", "--cached", "--others", "--", ...files.map((file) => file.path)], signal)).split("\0").flatMap((line) => {
    const match = /^i\/(\S*)\s+w\/(\S*)\s+attr\/([^\t]*)\t([^]+)$/.exec(line);
    // As Git does: never for binary content or `-text`, and a file already stored with CRLF keeps it unless an attribute says it is text.
    return match && match[2] !== "-text" && !match[3]!.startsWith("-text") && (match[3]!.startsWith("text") && !match[3]!.startsWith("text=auto") || !["crlf", "mixed", "-text"].includes(match[1]!)) ? [match[4]!] : [];
  }));
  return files.map((file) => converted.has(file.path) ? Buffer.from(file.bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1") : file.bytes);
}
