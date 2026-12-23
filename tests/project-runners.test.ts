import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EventStore } from "../apps/service/src/store.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { detectRunners } from "../apps/service/src/installer-detection.ts";
import { setupFixture } from "./fixture.ts";

test("run command detection reads root manifests only and orders likely app starters first", async () => {
  const root = await mkdtemp(join(tmpdir(), "moguri-runners-"));
  try {
    assert.deepEqual(await detectRunners(root), []);
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc", start: "node generated.js", dev: "vite" } }));
    await writeFile(join(root, "pnpm-lock.yaml"), "");
    await writeFile(join(root, "Makefile"), "run:\n\techo generated\nVAR := 1\n");
    await writeFile(join(root, "app.py"), ""); await writeFile(join(root, "go.mod"), "module generated\n"); await writeFile(join(root, "compose.yaml"), "services: {}\n");
    assert.deepEqual((await detectRunners(root)).map((candidate) => candidate.run),
      ["pnpm run dev", "pnpm run start", "make run", "python3 app.py", "go run .", "docker compose up"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("run and cleanup settings must name project scripts, and removing a session runs cleanup first", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const projectId = fixture.session().projectId!;
    const project = fixture.service.controller.snapshot().projects.find((value) => value.id === projectId)!;
    const configure = async (cleanup: string, repo: { runScript?: string; cleanupScript?: string }) => {
      const configuration = (await sdk.projects.configuration(projectId)).configuration;
      return sdk.projects.configure(projectId, { ...configuration.values, scripts: [{ id: "generated-run", name: "Run", command: "echo run" }, { id: "generated-cleanup", name: "Clean", command: cleanup }],
        repo: { ...configuration.values.repo, ...repo } }, configuration.revision);
    };
    await assert.rejects(() => configure("true", { runScript: "generated-missing" }), /must name one of this project's scripts/);
    assert.deepEqual((await sdk.projects.runners(projectId)), []);
    await configure("echo generated failure >&2; exit 3", { runScript: "generated-run", cleanupScript: "generated-cleanup" });
    const failing = (await sdk.sessions.create(projectId, "Generated failing cleanup", { modelId: fixture.modelId }, undefined, "checkout")).id!;
    await assert.rejects(() => sdk.sessions.delete(failing, true), /cleanup script "Clean" failed \(exit 3\)[\s\S]*generated failure/);
    assert.ok(fixture.service.controller.snapshot().sessions.some((session) => session.id === failing));
    await sdk.sessions.delete(failing, true, undefined, undefined, { skipCleanup: true });
    await configure("echo cleaned > generated-cleanup.txt", { runScript: "generated-run", cleanupScript: "generated-cleanup" });
    const session = (await sdk.sessions.create(projectId, "Generated cleanup", { modelId: fixture.modelId }, undefined, "checkout")).id!;
    await sdk.sessions.delete(session, true);
    assert.equal(await readFile(join(project.path, "generated-cleanup.txt"), "utf8"), "cleaned\n");
    assert.ok(!fixture.service.controller.snapshot().sessions.some((value) => value.id === session));
    sdk.disconnect(); await fixture.service.close();
    const raw = new DatabaseSync(fixture.service.store.path);
    try { raw.exec("DELETE FROM retention_metadata WHERE id IN ('tokenless_updates_schema','harness_limits_schema','workspace_preferences_schema','group_repositories_schema','settings_file_schema','group_work_schema','lazy_group_schema','phone_session_schema','repository_creation_schema','kupo_decision_schema','single_chat_schema'); PRAGMA user_version=129"); } finally { raw.close(); }
    assert.throws(() => new EventStore(fixture.service.store.path, fixture.retentionKey), /pre-130 lineage/);
  } finally { sdk.disconnect(); await fixture.close(); }
});
