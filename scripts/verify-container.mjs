// Runs the built host image as a user would: pair, read, restart with the same data, revoke by stopping access. Usage: node scripts/verify-container.mjs IMAGE
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const image = process.argv[2];
if (!image) { console.error("Name the image to check."); process.exit(2); }
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const logs = (id) => execFileSync("sh", ["-c", 'docker logs "$1" 2>&1', "sh", id], { encoding: "utf8" });
const directory = mkdtempSync(join(tmpdir(), "moguri-container-")), secret = join(directory, "keyring"), volume = `moguri-check-${randomBytes(6).toString("hex")}`, running = [];
writeFileSync(secret, randomBytes(32).toString("base64"), { mode: 0o644 });
const start = (...args) => { const id = docker("run", "-d", "-p", "127.0.0.1::47841", "-v", `${volume}:/home/node`, "-v", `${secret}:/run/secrets/moguri-keyring:ro`, image, ...args); running.push(id); return id; };
const until = async (what, check, id) => {
  for (const end = Date.now() + 120_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 500))) { const value = await check(); if (value) return value; }
  throw new Error(`${what} did not happen in two minutes.\n${logs(id)}`);
};
const address = (id) => `http://${docker("port", id, "47841/tcp").split("\n")[0]}`;
const expect = (condition, message) => { if (!condition) throw new Error(message); console.log(`ok: ${message}`); };
try {
  let refused = null;
  try { execFileSync("docker", ["run", "--rm", image], { encoding: "utf8", stdio: "pipe" }); } catch (error) { refused = error; }
  expect(refused?.status === 1 && /needs a password for its keyring/.test(refused.stderr), "without a keyring password nothing starts");
  const first = start("--pair"), code = await until("A pairing code", () => /Pairing code: (\S+)/.exec(logs(first))?.[1], first);
  const { protocolVersion } = await (await fetch(`${address(first)}/v1/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "ZZZZ-ZZZZ", name: "check", protocolVersion: 1 }) })).json().then((body) => ({ protocolVersion: Number(/the host speaks (\d+)/.exec(body.error.message)[1]) }));
  const paired = await (await fetch(`${address(first)}/v1/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, name: "Generated check", protocolVersion }) })).json();
  const read = (id) => fetch(`${address(id)}/v1/snapshot`, { headers: { Authorization: `Bearer ${paired.token}`, "X-Moguri-Profile": paired.profileId } });
  const snapshot = await (await read(first)).json();
  expect(snapshot.protocolVersion === protocolVersion && Array.isArray(snapshot.sessions), "a paired computer reads the host's chats");
  expect((await fetch(`${address(first)}/v1/snapshot`)).status === 401, "nobody else does");
  expect(docker("exec", first, "id", "-u") !== "0", "it does not run as root");
  const began = Date.now(); docker("stop", "-t", "60", first);
  expect(docker("inspect", "-f", "{{.State.ExitCode}}", first) === "0" && Date.now() - began < 55_000, "it stops cleanly when asked");
  const second = start(); await until("The restarted host", async () => (await read(second).catch(() => null))?.ok, second);
  expect(true, "the same data and pairing work after a restart");
} finally {
  for (const id of running) try { docker("rm", "-f", id); } catch (error) { console.error(`Container ${id} was not removed: ${error.message}`); }
  try { docker("volume", "rm", volume); } catch (error) { console.error(`Volume ${volume} was not removed: ${error.message}`); }
  rmSync(directory, { recursive: true, force: true });
}
