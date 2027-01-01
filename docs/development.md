# Development

This guide is for contributors working on the Moguri SDK. Coding agents also
follow [`AGENTS.md`](../AGENTS.md), which holds the repository's binding
architecture rules.

## Toolchain

- macOS on Apple silicon runs the full suite. Linux runs it without the
  checks for macOS-only features (Sandbox, virtual disks, Stainless, updates)
  and needs what [platform support](platform-support.md) lists; the Linux host
  qualification additionally needs a D-Bus session with an unlocked Secret
  Service keyring (below). Windows x64 runs the suite too and needs Git for
  Windows. The suite asserts exact bytes, so set
  `git config --global core.autocrlf false` there, and it creates symbolic
  links, which needs Developer Mode or an elevated shell.
- Node.js 26, pinned in [`.node-version`](../.node-version). `package.json`
  enforces it with `engine-strict`.
- npm (bundled with Node). Dependencies are pinned exactly (`save-exact`).
- Git, and the GitHub CLI (`gh`) for GitHub workflows and releases.
- `rg` (ripgrep) on `PATH`: the service's lean file tools run it, and their
  tests need it. The native dependency cache tests also need Go, Cargo and
  Python 3.11+ with pip. Cargo must be a standalone toolchain, not a rustup
  proxy: the cache runs it with a private `HOME`.
- Apple `container` only for Sandbox images and native qualification.

## Setup and running

```sh
npm ci
npm run build
npm run service        # the local service from TypeScript sources
```

`npm ci` in this repository reads `@moguri-dev/decision` from GitHub Packages,
which needs a token even for public packages. Consumers do not need one: the
packed SDK carries that package (`bundleDependencies`). Put a classic token with `read:packages` in
your user `~/.npmrc` (`//npm.pkg.github.com/:_authToken=...`), never in the
repository.

Kupo's model classes, routing policy and decision calls live in
[moguri-decision](https://github.com/moguri-dev/moguri-decision). Change them
there, release that package, then raise its exact pin here. To try an
unreleased build, run `npm pack` there and unpack the archive over
`node_modules/@moguri-dev/decision`. Never commit a `file:` dependency or an
archive.

State goes to `~/Library/Application Support/Moguri` unless
`MOGURI_STATE_DIR` points to a private directory; use a separate one for
development.

## Code layout

| Path | Contents |
| --- | --- |
| `apps/service` | The local control plane: event store, controller, model and tool workers, MCP gateway, PTY broker, environments and updater |
| `packages/protocol` | Shared TypeBox schemas, events and domain types |
| `packages/sdk`, `packages/client` | The SDK entrypoints and transport client; root and React entrypoints are browser-safe |
| `scripts` | Build, Sandbox distribution, spikes and qualification tooling |
| `examples/starter` | A standalone agent CLI for third-party developers. It ships in the package and imports it by name |
| `tests` | Node test runner suites and generated fixtures |
| `docs` | SDK reference, architecture and decisions |

## Package entrypoints

| Export | Contents |
| --- | --- |
| `@moguri-dev/sdk` | Browser-safe typed client, protocol schemas and helpers |
| `@moguri-dev/sdk/node` | Service discovery, startup and the lazily loaded in-process runtime |
| `@moguri-dev/sdk/react` | React bindings |
| `@moguri-dev/sdk/mcp` | The gateway MCP server |
| `@moguri-dev/sdk/remote-bridge` | The SSH worker bridge (also the `moguri-worker` bin) |
| `@moguri-dev/sdk/sandbox-distribution` | Builds the bundled Sandbox distribution for packaging clients |
| `@moguri-dev/sdk/testing` | Unstable test support for client repositories: service internals their suites drive directly. Not a supported API |

Clients must import only these entrypoints. Service bundles resolve their
workers next to themselves in `dist/`, so new runtime bundles belong there.

## Checks

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | TypeScript for the service, SDK and tests |
| `npm run build` | Bundles, SDK types and `dist/THIRD_PARTY_NOTICES.md` |
| `npm test` | Full Node suite. Run `npm run build` first: some tests execute `dist` bundles. `MOGURI_TEST_SHARD=1/3` runs one shard, `MOGURI_TEST_CONCURRENCY=2` two files at a time, `npm test -- tests/<name>.test.ts` one file |
| `node --import tsx --test tests/<name>.test.ts` | One or more focused suites |
| `npm run test:latency` | Only the suites that carry product latency budgets |
| `npm run verify:sdk` | Packs the package and checks every entrypoint in an external consumer |
| `npm run verify:starter` | Packs the package, follows the README quick start in a clean folder without a registry token, type-checks the starter and runs its demo in a terminal: stream, approval, diff, denial and Ctrl+C. Pass an existing archive to check those exact bytes |
| `npm audit --audit-level=moderate` | Dependency audit |

Tests use generated fixtures only: no real credentials, personal data,
microphones or live provider logins. Fresh macOS checkouts need
`npm exec -- playwright install chromium` once.

## Continuous integration

[`ci.yml`](../.github/workflows/ci.yml) runs on pushes to every branch, so a
pull request's head branch is verified before it merges; pull request events
and tags do not trigger it. A push that only changes Markdown (`*.md`) runs
nothing; if it is the last push of a pull request with code, `main` runs the
suite after the merge. On `main` every commit keeps its own run; on other
branches a new push cancels the superseded run. A `main` commit whose exact Git
tree already passed CI on another branch (a squash or fast-forward merge of an
up-to-date pull request, found through the commit's associated pull requests)
skips the suite: its first job links the verified branch run and the others
show as skipped. Any other `main` commit, such as a merge of a branch behind
`main`, runs everything. Audit
and typecheck run once on Ubuntu. `npm test` runs on macOS, Ubuntu and Windows.
Ubuntu splits it into three shards and Windows into six, because a Windows
runner needs about 150 minutes for the whole suite.
`MOGURI_TEST_SHARD=<n>/3` passes `--test-shard`
to Node, which assigns test files round-robin in glob order, so the shards
partition the suite exactly; leave it unset to run everything.

CI uses one macOS runner per push, because hosted macOS arm64 runners are
scarce and every job waits for its own. That job runs `verify:sdk` on the
reference host for the full packed-consumer checks, reports the product
latency budgets (below), and then runs the whole suite unsplit, which takes
about 100 minutes. A failed packed-consumer check does not stop the suite, so
one run reports both. The `Linux Local runtime` job also runs `verify:sdk`,
for the checks that apply on Linux. Run the relevant checks locally before
opening a PR.

The Ubuntu shards run the suite without macOS-only skips. A test that only
makes sense on macOS (Sandbox, virtual disks, Stainless, updates, the owned
browser's macOS install) says why with `macOnly()` from
`tests/fixtures/mac-only.ts`; do not add a bare platform skip. The
`Linux Local runtime` job is the Linux host qualification
([platform support](platform-support.md)): it installs GNOME Keyring, opens a
D-Bus session, unlocks a new keyring and runs the checks that need a real
host with `MOGURI_LINUX_QUALIFICATION=1`, including
`tests/linux-local-runtime.test.ts`, which packs the SDK, installs it into a
separate consumer and drives the installed service. The job also runs
`verify:starter`, which needs no keyring. Those host checks skip
themselves with a reason anywhere else, and the job fails if one is skipped.
To run them on a Linux machine or container after `npm ci && npm run build`:

```sh
dbus-run-session -- sh -c '
  gnome-keyring-daemon --unlock --components=secrets   # reads a password on stdin
  MOGURI_LINUX_QUALIFICATION=1 node --import tsx --test --test-concurrency=1 --test-force-exit \
    tests/os-keychain.test.ts tests/keep-awake.test.ts tests/process-tree.test.ts \
    tests/state-home.test.ts tests/linux-local-runtime.test.ts
'
```

The logind check in `tests/keep-awake.test.ts` needs a running
systemd-logind, which a plain container does not have; it says so and skips.

The Windows shards work the same way: a test that cannot apply there says why
with `notOnWindows()` from `tests/fixtures/windows.ts`. A test that only fails
there is a defect, not a reason to skip. Use `generatedProgram()` from
`tests/fixtures/generated-program.ts` for a fake executable, because Windows
runs neither `#!` files nor `.cmd` files as programs. The `Windows Local
runtime` job is the Windows qualification: `verify:starter`, the checks of real
Windows calls and the packed SDK in a separate consumer. A skip fails it. To
run it on a Windows computer after `npm ci` and `npm run build`, in Git Bash:

```sh
MOGURI_WINDOWS_QUALIFICATION=1 node --import tsx --test --test-concurrency=1 --test-force-exit \
  tests/windows-support.test.ts tests/windows-host.test.ts tests/windows-local-runtime.test.ts
```

Shared runners run the suite several times slower than a developer Mac, so CI
separates two kinds of timing ([#1](https://github.com/moguri-dev/moguri-sdk/issues/1)):

- **Harness deadlines** (`waitFor`, per-test timeouts, local polling loops,
  subprocess timeouts and wall clocks a fixture chooses for product policy)
  are wrapped in `ciTime()` from `tests/fixtures/time-scale.ts`, and CI sets
  `MOGURI_TEST_TIME_SCALE=4` to stretch them, for `npm test` and `verify:sdk`
  alike. Plain `.mjs` scripts and fixtures define the same one-line helper.
  Wrap new ones the same way, clamping fixture policy limits to their schema
  maximum.
- **Product latency budgets** go through `assertLatencyBudget` or
  `assertOperationLatency` in `tests/fixtures/latency-budgets.ts`. They are
  enforced by default, so they stay hard gates locally, including the
  `verify:sdk` run before tagging a release. `MOGURI_LATENCY_BUDGETS=skip`
  makes the assertions no-ops in the test shards, while the rest of each test
  still runs. The macOS job runs `verify:sdk`, `verify:starter`
  and `npm run test:latency`, and the tag workflow runs `verify:sdk`, all with
  `MOGURI_LATENCY_BUDGETS=report`.
  `scripts/latency-report.mjs` turns every recorded sample into the step
  summary. In CI it runs with `--enforce`, so any miss fails the job after all
  samples are listed
  ([D154](architecture/decisions.md#d154-latency-budgets-hold-on-github-too)); the
  tag workflow only warns. A miss is a regression to investigate; never raise a budget or
  retry a sample to clear it.

[`sandbox-distribution.yml`](../.github/workflows/sandbox-distribution.yml)
runs when the worker image or distribution scripts change (or by hand). It
builds the worker image on `ubuntu-24.04-arm` with docker buildx and then
assembles and verifies the bundled Sandbox distribution on `macos-15` without
Apple `container` ([D93](architecture/decisions.md#d93-worker-image-on-github-hosted-runners)).
macOS arm64 runners sometimes go unassigned for capacity; re-run the failed
jobs when that happens.

The tag-triggered
[`release.yml`](../.github/workflows/release.yml) publishes releases; see
[releasing](releasing.md).

### Worker image

| Command | Where | Result |
| --- | --- | --- |
| `node scripts/prepare-worker-image.mjs --build` | Mac with Apple `container` | Image in the local store; delete superseded `moguri-worker` images afterwards (see AGENTS.md) |
| `node scripts/prepare-worker-image.mjs --build --builder docker --archive worker.oci.tar --receipt image.json` | linux/arm64 with docker buildx (`docker-container` driver) | Verified OCI archive and receipt |
| `node scripts/prepare-sandbox-distribution.mjs --worker-archive worker.oci.tar --worker-receipt image.json --worker-digest sha256:...` | macOS arm64, no Apple `container` needed | Bundled distribution under `.native/sandbox-distribution` |

## Documentation

Put durable documentation under `docs/` and update the relevant SDK or
architecture page in the same change. Keep the [README](../README.md) short.
