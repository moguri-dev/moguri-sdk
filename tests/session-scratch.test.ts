import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureSessionScratch, insideScratch, removeSessionScratch, sessionScratch } from "../apps/service/src/session-scratch.ts";
import { authorizeTool } from "../apps/service/src/permissions.ts";
import { claudeStreamArgs } from "../apps/service/src/claude-agent-stream.ts";
import { defaultSettings } from "../packages/protocol/src/index.ts";

test("a session gets its own temporary folder, file tools may use it, and it is removed when the session ends", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "moguri-scratch-")));
  try {
    const scratch = ensureSessionScratch("session/one", base);
    assert.equal(scratch, join(base, "moguri", "session_one"));
    assert.equal(sessionScratch("session/one", base), scratch);
    assert.equal(insideScratch(scratch, join(scratch, "notes", "a.txt")), true);
    assert.equal(insideScratch(scratch, join(scratch, "..", "session_two", "a.txt")), false);
    assert.equal(insideScratch(scratch, "/etc/passwd"), false);
    const context = { sessionId: "session/one", projectId: "project-1", env: "Local" as const, autonomy: "Guided" as const, scratch };
    const write = (path: string, extra = context) => authorizeTool(defaultSettings(), { id: "call", name: "write_file", arguments: { path } }, "/work/sample", extra);
    assert.equal(write(join(scratch, "a.txt")).decision, "allow");
    assert.equal(write(join(base, "elsewhere.txt")).decision, "deny");
    assert.equal(write(join(scratch, "a.txt"), { ...context, scratch: undefined as never }).decision, "deny");
    writeFileSync(join(scratch, "a.txt"), "generated\n");
    await removeSessionScratch("session/one", base);
    assert.equal(existsSync(scratch), false);
    await removeSessionScratch("session/one", base);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("Claude Agent is started with the session's temporary folder as an additional directory", () => {
  const start = { kind: "claude.start" as const, transport: "stream-json" as const, executable: "/generated/claude", environment: {}, root: "/work/sample", prompt: "Generated prompt.",
    model: "sonnet", nativeSessionId: "00000000-0000-4000-8000-000000000000", resume: false, readOnly: false, appendSystemPrompt: "Generated." };
  assert.equal(claudeStreamArgs(start).includes("--add-dir"), false);
  const args = claudeStreamArgs({ ...start, extraRoots: ["/tmp/moguri/session_one"] });
  assert.deepEqual(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 3), ["--add-dir", "/tmp/moguri/session_one", "--append-system-prompt"]);
});
