import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeGenerated } from "./access.ts";

/** A generated repository served over Git's own smart HTTP protocol, which shallow and filtered fetches need. */
export async function instructionsRepositoryFixture() {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-instructions-")), source = join(directory, "source"), bare = join(directory, "served", "generated.git");
  await mkdir(source);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Generated Fixture", "-c", "user.email=generated@example.invalid", ...args], { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "--initial-branch=main");
  git("init", "-q", "--bare", "--initial-branch=main", bare);
  execFileSync("git", ["--git-dir", bare, "config", "uploadpack.allowFilter", "true"]);
  const publish = async (files: Record<string, string | Buffer>, branch = "main") => {
    for (const [name, content] of Object.entries(files)) { await mkdir(dirname(join(source, name)), { recursive: true }); await writeFile(join(source, name), content); }
    git("add", "-A"); git("commit", "--no-gpg-sign", "--allow-empty", "-qm", "Generated instructions"); git("push", "-q", bare, `HEAD:refs/heads/${branch}`);
    return git("rev-parse", "HEAD");
  };
  let online = true, requests = 0;
  const server = createServer((request, response) => {
    requests++;
    if (!online) { response.writeHead(503).end(); return; }
    const url = new URL(request.url!, "http://127.0.0.1");
    const child = spawn("git", ["http-backend"], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: join(directory, "served"), GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "", GIT_PROTOCOL: String(request.headers["git-protocol"] ?? "") } });
    request.pipe(child.stdin); child.stdin.on("error", () => undefined);
    const chunks: Buffer[] = []; child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("close", () => {
      const output = Buffer.concat(chunks), end = output.indexOf("\r\n\r\n"), headers = output.subarray(0, end).toString("utf8").split("\r\n").map((line) => line.split(": ") as [string, string]);
      const status = headers.find(([name]) => name === "Status")?.[1];
      response.writeHead(status ? Number.parseInt(status, 10) : 200, Object.fromEntries(headers.filter(([name]) => name !== "Status"))).end(output.subarray(end + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Generated Git server did not bind.");
  return { repository: `http://127.0.0.1:${address.port}/generated.git`, publish, online: (value: boolean) => { online = value; }, requests: () => requests,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await removeGenerated(directory); } };
}
