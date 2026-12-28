import assert from "node:assert/strict";
import { access, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { startService } from "../apps/service/src/server.ts";
import { resolveReleaseRepository } from "../apps/service/src/updates.ts";
import { generatedApplication, generatedUpdateFeed } from "./fixtures/updates.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { macOnly } from "./fixtures/mac-only.ts";

test("a token saved by an earlier version is deleted from the keychain and never sent; updates stage exact public bytes", macOnly("updates replace a packaged macOS app"), async () => {
  const fixture = await setupFixture(); await fixture.service.close();
  const token = `ghp_${"g".repeat(30)}`, values = new Map<string, string>([["private-github-release", token]]);
  const generated = await generatedApplication(join(fixture.directory, "release")), { fetcher, requests } = generatedUpdateFeed(generated);
  const vault = { read: async (id: string) => values.get(id) ?? null, write: async (id: string, value: string) => { values.set(id, value); }, remove: async (id: string) => { values.delete(id); } };
  let quarantined = 0;
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64", vault, fetch: fetcher, quarantine: async () => { quarantined++; } } });
  const sdk = await new MoguriSdk(service.connection).ready(), global = service.store.view("_global");
  try {
    assert.equal(values.has("private-github-release"), false);
    const started = await sdk.application.updates.check(false, "generated-public-update-command");
    const completed = await waitFor(() => {
      const value = service.application.updates.read(started.id!);
      if (["failed", "partial", "cancelled"].includes(value.status)) throw new Error(value.diagnostic!);
      return value.status === "ready" ? value : null;
    });
    assert.equal(completed.release?.repositoryId, 42); assert.equal(completed.release?.archiveAssetId, 202);
    assert.equal(quarantined, 1); assert.equal((await sdk.application.updates.status()).update.installable, false);
    assert.equal("credential" in (await sdk.application.updates.status()).update, false);
    assert.deepEqual(requests.map((request) => request.authorization), requests.map(() => null));
    assert.equal(JSON.stringify(global.events()).includes(token), false);
    await assert.rejects(() => sdk.application.updates.installPreview(started.id!), /unpackaged|owned.*application|unqualified/i);
    global.db.prepare("DELETE FROM receipts WHERE id='generated-public-update-command'").run();
    const count = requests.length;
    await assert.rejects(() => sdk.application.updates.check(false, "generated-public-update-command"), /retained|replay/i);
    assert.equal(requests.length, count); assert.equal(fixture.requests.length, 0);
  } finally { global.close(); sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("a keychain failure while deleting the old update token does not block startup or checks", macOnly("updates replace a packaged macOS app"), async () => {
  const fixture = await setupFixture(); await fixture.service.close();
  const generated = await generatedApplication(join(fixture.directory, "release")), feed = generatedUpdateFeed(generated);
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64", vault: { read: async () => { throw new Error("Generated keychain failure."); }, write: async () => {}, remove: async () => {} }, fetch: feed.fetcher, quarantine: async () => {} } });
  const sdk = await new MoguriSdk(service.connection).ready();
  try {
    const admitted = await sdk.application.updates.check();
    await waitFor(() => service.application.updates.read(admitted.id!).status === "ready");
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("updates stage exact public release bytes and never send a credential", macOnly("updates replace a packaged macOS app"), async () => {
  const fixture = await setupFixture(); await fixture.service.close();
  const generated = await generatedApplication(join(fixture.directory, "release")), feed = generatedUpdateFeed(generated, "public");
  let quarantined = 0;
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64", vault: { read: async () => null, write: async () => {}, remove: async () => {} }, fetch: feed.fetcher, quarantine: async () => { quarantined++; } } });
  const sdk = await new MoguriSdk(service.connection).ready();
  try {
    const admitted = await sdk.application.updates.check();
    const ready = await waitFor(() => {
      const value = service.application.updates.read(admitted.id!);
      if (["failed", "partial", "cancelled"].includes(value.status)) throw new Error(value.diagnostic!);
      return value.status === "ready" ? value : null;
    });
    assert.equal(ready.release?.manifest.version, generated.manifest.version); assert.equal(quarantined, 1);
    assert.deepEqual(feed.requests.map((request) => request.authorization), feed.requests.map(() => null));
    assert.ok(feed.requests.some((request) => request.url.startsWith("https://release-assets.githubusercontent.com/")));
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("updates follow GitHub's single ID redirect and stage releases that name the pre-transfer repository", macOnly("updates replace a packaged macOS app"), async () => {
  const fixture = await setupFixture(); await fixture.service.close();
  const generated = await generatedApplication(join(fixture.directory, "release"));
  generated.manifest = { ...generated.manifest, repository: "mbianchidev/moguri" }; generated.manifestBytes = Buffer.from(JSON.stringify(generated.manifest));
  const feed = generatedUpdateFeed(generated, "public", "mbianchidev/moguri");
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64", vault: { read: async () => null, write: async () => {}, remove: async () => {} }, fetch: feed.fetcher, quarantine: async () => {} } });
  const sdk = await new MoguriSdk(service.connection).ready();
  try {
    const admitted = await sdk.application.updates.check();
    const ready = await waitFor(() => {
      const value = service.application.updates.read(admitted.id!);
      if (["failed", "partial", "cancelled"].includes(value.status)) throw new Error(value.diagnostic!);
      return value.status === "ready" ? value : null;
    });
    assert.equal(ready.release?.repositoryId, 42); assert.equal(ready.release?.manifest.repository, "mbianchidev/moguri");
    assert.deepEqual(feed.requests.slice(0, 3).map((request) => request.url), [feed.original, feed.base, `${feed.base}/releases?per_page=10`]);
    assert.deepEqual(feed.requests.map((request) => request.authorization), feed.requests.map(() => null));
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("release repository resolution rejects foreign redirects and unknown names", async () => {
  const original = "https://api.github.com/repos/moguri-dev/moguri";
  const cases: Array<{ name: string; location?: string | null; fullName?: string; id?: number }> = [
    { name: "another repository path", location: "https://api.github.com/repos/generated-owner/generated-fork" },
    { name: "another origin", location: "https://generated.invalid/repositories/42" },
    { name: "a query on the alias", location: "https://api.github.com/repositories/42?generated=1" },
    { name: "a redirect without a location", location: null },
    { name: "a mismatched repository ID", location: "https://api.github.com/repositories/42", id: 43 },
    { name: "an unknown repository name", fullName: "generated-owner/moguri-fork" },
  ];
  for (const entry of cases) {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input); requests.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
      if (url === original && entry.location !== undefined) return new Response(null, { status: 301, headers: entry.location ? { Location: entry.location } : {} });
      return Response.json({ id: entry.id ?? 42, full_name: entry.fullName ?? "mbianchidev/moguri", private: true });
    };
    await assert.rejects(() => resolveReleaseRepository(fetcher, AbortSignal.timeout(5_000)), /known Moguri release repository|somewhere other than its own repository ID/, entry.name);
    assert.ok(requests.every((request) => request.url.startsWith("https://api.github.com/") && request.authorization === null), entry.name);
  }
  const moved = await resolveReleaseRepository(async (input) => String(input) === original
    ? new Response(null, { status: 301, headers: { Location: "https://api.github.com/repositories/42" } })
    : Response.json({ id: 42, full_name: "MBianchiDev/Moguri", private: false }), AbortSignal.timeout(5_000));
  assert.deepEqual(moved, { id: 42, fullName: "MBianchiDev/Moguri", base: "https://api.github.com/repositories/42" });
});

test("an app Homebrew installed downloads and offers its own updates", macOnly("updates replace a packaged macOS app"), async (t) => {
  const fixture = await setupFixture(); await fixture.service.close();
  const generated = await generatedApplication(join(fixture.directory, "release")), feed = generatedUpdateFeed(generated, "public");
  const installed = await generatedApplication(join(fixture.directory, "Applications"), "0.30.0-alpha.1"), prefix = join(fixture.directory, "homebrew"), caskroom = join(prefix, "Caskroom/moguri/0.30.0-alpha.1");
  await mkdir(caskroom, { recursive: true }); await symlink(installed.root, join(caskroom, "Moguri.app"));
  const inherited = process.env.HOMEBREW_PREFIX; process.env.HOMEBREW_PREFIX = prefix;
  t.after(() => { if (inherited === undefined) delete process.env.HOMEBREW_PREFIX; else process.env.HOMEBREW_PREFIX = inherited; });
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64", installationRoot: await realpath(installed.root),
      vault: { read: async () => null, write: async () => {}, remove: async () => {} }, fetch: feed.fetcher, quarantine: async () => {} } });
  const sdk = await new MoguriSdk(service.connection).ready();
  try {
    const { id } = await sdk.application.updates.check(true);
    const update = await waitFor(() => { const value = service.application.updates.read(id!); return ["checking", "downloading"].includes(value.status) ? null : value; });
    assert.equal(update.status, "ready", update.diagnostic!); assert.equal(update.release?.manifest.version, generated.manifest.version);
    const status = (await sdk.application.updates.status()).update;
    assert.deepEqual([status.installable, status.manual, status.diagnostic, status.package], [true, undefined, null, "macos"]);
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("anonymous checks of a private or rate-limited upstream fail with the next step and stage nothing", macOnly("updates replace a packaged macOS app"), async () => {
  for (const mode of ["private", "rate-limited"] as const) {
    const fixture = await setupFixture(); await fixture.service.close();
    const generated = await generatedApplication(join(fixture.directory, "release")), feed = generatedUpdateFeed(generated, mode === "private" ? "private" : "public");
    const fetcher: typeof fetch = async (input, init) => mode === "rate-limited"
      ? (feed.requests.push({ url: String(input), authorization: null }), Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } }))
      : feed.fetcher(input, init);
    const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
      updates: { version: "0.30.0-alpha.1", arch: "arm64", vault: { read: async () => null, write: async () => {}, remove: async () => {} }, fetch: fetcher, quarantine: async () => { throw new Error("Nothing may be staged."); } } });
    const sdk = await new MoguriSdk(service.connection).ready();
    try {
      const admitted = await sdk.application.updates.check();
      const failure = await waitFor(() => { const value = service.application.updates.read(admitted.id!); return value.status === "failed" ? value : null; });
      assert.equal(failure.stagedBundle, null); assert.equal(failure.release, null);
      assert.match(failure.diagnostic!, mode === "private" ? /aren't reachable right now/ : /anonymous rate limit/);
      assert.deepEqual(feed.requests.map((request) => request.url), ["https://api.github.com/repos/moguri-dev/moguri"]);
    } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
  }
});

test("foreign redirects and corrupt assets never stage code", macOnly("updates replace a packaged macOS app"), async () => {
  for (const mode of ["redirect", "digest"] as const) {
    const fixture = await setupFixture(); await fixture.service.close();
    const generated = await generatedApplication(join(fixture.directory, "release")), feed = generatedUpdateFeed(generated);
    let quarantined = 0;
    const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
      updates: { version: "0.30.0-alpha.1", arch: "arm64", vault: { read: async () => null, write: async () => {}, remove: async () => {} },
        quarantine: async () => { quarantined++; }, fetch: async (input, init) => {
          const url = String(input);
          if (mode === "redirect" && url.endsWith("/assets/202")) return new Response(null, { status: 302, headers: { Location: "https://generated.invalid/no-credential" } });
          if (mode === "digest" && url.startsWith("https://release-assets.githubusercontent.com/")) { const bytes = new Uint8Array(generated.archive); bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1; return new Response(bytes); }
          return feed.fetcher(input, init);
        } } });
    const sdk = await new MoguriSdk(service.connection).ready();
    try {
      const admitted = await sdk.application.updates.check();
      const failure = await waitFor(() => { const value = service.application.updates.read(admitted.id!); return value.status === "failed" ? value : null; });
      assert.equal(failure.stagedBundle, null); assert.equal(quarantined, 0); assert.equal(fixture.requests.length, 0);
    } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
  }
});

test("actual cancellation and restart retain original update work without replay, and automatic checks honor the current root flag", macOnly("updates replace a packaged macOS app"), async () => {
  const fixture = await setupFixture(); await fixture.service.close();
  const generated = await generatedApplication(join(fixture.directory, "release")), feed = generatedUpdateFeed(generated);
  let waiting = false;
  const fetcher: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/assets/202")) { waiting = true; return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) reject(new DOMException("Generated owned update cancelled.", "AbortError"));
      else init?.signal?.addEventListener("abort", () => reject(new DOMException("Generated owned update cancelled.", "AbortError")), { once: true });
    }); }
    return feed.fetcher(input, init);
  };
  const options = { stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64" as const, vault: { read: async () => null, write: async () => {}, remove: async () => {} }, quarantine: async () => {}, fetch: fetcher } };
  let service = await startService(options), sdk = await new MoguriSdk(service.connection).ready();
  try {
    const config = (await sdk.application.status()).configuration;
    await sdk.application.configure({ automaticUpdates: false }, config.revision);
    await assert.rejects(() => sdk.application.updates.check(true), /disabled/); assert.equal(feed.requests.length, 0);
    const admitted = await sdk.application.updates.check(false, "generated-cancelled-update"); await waitFor(() => waiting);
    await sdk.application.updates.cancel(admitted.id!);
    await waitFor(() => service.application.updates.read(admitted.id!).status === "cancelled");
    const requests = feed.requests.length;
    sdk.disconnect(); await service.close(); service = await startService(options); sdk = await new MoguriSdk(service.connection).ready();
    assert.equal((await sdk.application.updates.read(admitted.id!)).update.status, "cancelled");
    assert.equal((await sdk.application.updates.check(false, "generated-cancelled-update")).id, admitted.id);
    assert.equal(feed.requests.length, requests);
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("a download waiting to be installed is replaced by the latest release, never followed by it", macOnly("updates replace a packaged macOS app"), async () => {
  const fixture = await setupFixture(); await fixture.service.close();
  const releases = await Promise.all(["0.31.0", "0.34.0"].map((version) => generatedApplication(join(fixture.directory, version), version)));
  let feed = generatedUpdateFeed(releases[0]!), offline = false;
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64", vault: { read: async () => null, write: async () => {}, remove: async () => {} }, quarantine: async () => {},
      fetch: async (input, init) => { if (offline) throw new Error("Generated offline."); return feed.fetcher(input, init); } } });
  const sdk = await new MoguriSdk(service.connection).ready();
  const check = async (automatic: boolean) => {
    const { id } = await sdk.application.updates.check(automatic);
    return waitFor(() => { const value = service.application.updates.read(id!); return ["checking", "downloading"].includes(value.status) ? null : value; });
  };
  const offered = async () => (await sdk.application.updates.status()).update.operation!;
  const archives = () => feed.requests.filter(({ url }) => url.endsWith("/assets/202")).length;
  try {
    const first = await check(true); assert.equal(first.status, "ready", first.diagnostic!);
    // The same release again keeps the download on offer under the same ID and fetches nothing twice.
    for (const automatic of [true, false]) { const again = await check(automatic); assert.equal(again.status, "completed", again.diagnostic!); assert.match(again.diagnostic!, /0\.31\.0 is already downloaded/); }
    assert.equal((await offered()).id, first.id); assert.equal(archives(), 1);
    // A failed check says so and leaves the verified download on offer.
    offline = true; assert.equal((await check(true)).status, "failed"); offline = false;
    const kept = await offered(); assert.deepEqual([kept.id, kept.status], [first.id, "ready"]); assert.match(kept.diagnostic!, /couldn't check for a newer version: Generated offline/);

    feed = generatedUpdateFeed(releases[1]!);
    const latest = await check(true); assert.equal(latest.status, "ready", latest.diagnostic!); assert.equal(latest.release?.manifest.version, "0.34.0");
    assert.equal((await offered()).id, latest.id);
    const replaced = service.application.updates.read(first.id); assert.equal(replaced.status, "completed"); assert.match(replaced.diagnostic!, /replaced this download of Moguri 0\.31\.0/);
    await service.application.updates["cleaning"]; await assert.rejects(access(first.stagedBundle!)); await access(latest.stagedBundle!);

    // A download that no longer matches its manifest is fetched again instead of being offered.
    await writeFile(join(latest.stagedBundle!, "Contents/Resources/app/package.json"), "{}");
    const repaired = await check(false); assert.equal(repaired.status, "ready", repaired.diagnostic!); assert.notEqual(repaired.id, latest.id); assert.equal((await offered()).id, repaired.id);
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});

test("a download interrupted by a restart does not stop later automatic checks", macOnly("updates replace a packaged macOS app"), async () => {
  const fixture = await setupFixture(), global = fixture.service.store.view("_global"), id = "10000000-0000-4000-8000-000000000001";
  global.commit([{ event_type: "application.update_recorded", profile_id: "_global", payload: { update: { id, commandId: "generated-interrupted", status: "downloading", currentVersion: "0.30.0-alpha.1", release: null, stagedBundle: null, installation: null, diagnostic: null } } }]);
  global.close(); await fixture.service.close();
  const feed = generatedUpdateFeed(await generatedApplication(join(fixture.directory, "release")));
  const service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
    updates: { version: "0.30.0-alpha.1", arch: "arm64", vault: { read: async () => null, write: async () => {}, remove: async () => {} }, fetch: feed.fetcher, quarantine: async () => {} } });
  const sdk = await new MoguriSdk(service.connection).ready();
  try {
    assert.equal(service.application.updates.read(id).status, "partial");
    const admitted = await sdk.application.updates.check(true);
    await waitFor(() => service.application.updates.read(admitted.id!).status === "ready");
  } finally { sdk.disconnect(); await service.close(); await fixture.close(); }
});
