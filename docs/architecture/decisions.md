# Moguri architecture decisions

**Decided 2026-10-17 by the project owner. Status: accepted, pending the Phase 0 validation spikes below.**

**Initial executable checkpoint, 2026-10-18.** The [Phase 0 results](phase-zero.md)
authorize a deliberately smaller development checkpoint: macOS Local execution,
fixed GitHub Copilot models, Manual approvals, and Unlimited budget through both
clients. This is not completion of the first milestone. Unsupported environments,
routing, delegation, attachment types and finite budgets were initially
unavailable. Later qualified slices below do not silently approximate guarantees
or fall back to Local. External-service and
release-packaging failures remain release blockers.

The [D14 SDK platform slice](#d14-one-importable-sdk-and-user-controlled-capability-platform)
also supports explicit exact tool/command grants, Guided human confirmation
and bounded Autopilot, while Manual remains the factory default. It does not
enable Autopilot Max, qualified SendBox or Remote execution.

These decisions define the implementation stack and constraints for the [implementation specification][B]. Moguri is built from zero and does not fork OpenCode or Pi. The [README][I] and [`AGENTS.md`][A] follow these decisions.

## Summary

| ID | Decision | Revisit if |
| --- | --- | --- |
| D01 | Build from zero and borrow libraries for commodity parts. | Phase 0 shows the event model or either client is not feasible within the project constraints. |
| D02 | Node.js 26 runs the service and the TUI. | OpenTUI drops Node support, or native modules cannot be packaged reliably. |
| D03 | The desktop app uses Electron, React and Vite. | Measured memory or startup budgets still fail after optimization. |
| D04 | The TUI uses OpenTUI with React. | OpenTUI churn or Node incompatibility blocks the TUI. Fall back to Ink. |
| D05 | Moguri owns a thin agent loop and uses `pi-ai` for providers and authentication. | `pi-ai` stops supporting a required provider, or its API churn costs more than an own adapter. |
| D06 | Rust helpers handle process control, PTYs, file search and Git reads. | A spike shows Node equivalents meet the budgets with less complexity. |
| D07 | The local client API is HTTP on loopback plus WebSocket events, protected by a token; Remote workers use a separate scoped SSH channel. | Non-SSH network clients require a different authenticated transport. |
| D08 | macOS ships first, Linux next, then Windows. The Local runtime is qualified on macOS, Linux and Windows x64 (revised 2026-12-23, below). | A packaged Windows app exists. |
| D09 | The VS Code and `vslocal` extension follows a stable TUI and desktop protocol. | The protocol stays unstable after the first release. |
| D10 | Env defaults to Local; Sandbox uses native SendBox. User-only allowed-env policy may permit only Sandbox or Remote for new turns. | Phase 0 cannot prove the worker boundary, transport, or required containment on a supported host. |
| D11 | Users choose a fixed model or `kupo`, a synthetic router/orchestrator spanning approved local and hosted models with single, cascade, and critique/revision workflows. | Evaluation cannot meet the chosen quality, cost, latency, or isolation budgets. |
| D12 | Autonomy level defaults to Manual. Guided, Autopilot, and System One-backed Autopilot Max (shown as Autonomous and Autopilot since D60) are independent of model, Env, and Budget; Jev is an optional decision adapter. | A decision provider cannot satisfy the typed contract, privacy requirements, or evaluated decision thresholds. |
| D13 | Remote SSH runs the agent task and model calls on a user-configured reachable machine; the local control plane retains durable authority. | Phase 0 cannot prove secure transport, remote model access, cancellation, and reconnect recovery. |
| D14 | One importable SDK powers both clients, default-dark branding and user-controlled memory, extensions, MCP and local dictation. | SDK packaging, policy, recovery or physical runtime qualification fails. |
| D15 | Verified dependency archives and local project Kanban extend the SDK, with read-only linked-PR observation and optional Linear imports. | Integrity/advisory admission, lifecycle isolation, branch/restart safety or integration revocation fails. |
| D16 | Ghostty embeds the desktop terminal; shared held queues, read-only/side sessions and retained project artifacts extend the same SDK/event authority. | Native input/resize/cancellation, retention-key migration, multi-client policy or packaged-client acceptance fails. |
| D17 | Compact icon controls expose shared working-context/thinking settings, estimated context preview and provenance-safe usage, with the original red-pom-pom mascot. | Supported transport options, bounded request sizing, migration/restart or compact native-popover behavior fails. |
| D18 | Project-free chats, explicit MCP OAuth, scoped suggestions/reviewed metachat and shared attention extend the same SDK authority. | Scope isolation, issuer/resource binding, exact configuration review, cancellation, migration or private notification delivery fails. |
| D19 | Configured local models, snapshotted startup defaults and typed reviewed context extend the shared runtime. | Provider identity, resource-bound credentials, source consent or migration/recovery fails. |
| D20 | Core SSH execution uses a pinned owned worker bridge and durable late receipts without replay. | Host/build/root verification, actual remote inference or truthful loss/cancellation accounting fails. |
| D21 | Managed Local worktrees use explicit owned roots and per-root writer leases across every SDK/client filesystem surface. | Safe Git creation/removal, root consistency, concurrency or restart reconciliation fails. |
| D22 | Typed text artifacts have independent encryption/revisions and exact source provenance; project removal binds an explicit reviewed retention choice. | Legacy rekeying, source-actor separation, deletion isolation or persistent client export fails. |
| D23 | Structured clarifications record actual owning-turn answers; optional retained artifacts and saved-draft consumption are one transaction, never permissions. | Actor/turn/revision isolation, cancellation, atomic retention or cross-client answer/queue behavior fails. |
| D24 | Artifact repository copies bind exact source/root/policy and optional new local commit intent; deleting stored grants requires real copy/commit verification. | Copy persistence, no-overwrite/index isolation, cancellation/recovery or deletion proof fails. |
| D25 | Every owned model dispatch has an atomic profile-owned reservation. Finite limits require explicit estimates; unknown completion holds capacity and settings resets cannot lift policy. | Concurrent/late/restart accounting, actual output forwarding, unknown-price handling or role/source retention fails. |
| D26 | Immutable profile views share one root event authority. Credentials/data stay scoped; global environment policy, startup values and budgets remain root-owned across client switching. | Default migration, cross-client isolation, atomic policy/cap races, resource ownership or external SDK/native preview qualification fails. |
| D27 | Reviewed platform workflows add independent tiered knowledge, bounded lifecycle hooks, repository-backed catalogs, explicit Git/GitHub/Linear writes and scoped ecosystem caches; whole-descendant guarantees require qualified SendBox. | Exact review, privacy, compatibility, root leases, command/no-replay, migration/recovery, native VM teardown or packed-client qualification fails. |
| D28 | Plan checklist completion is periodically observed; long-task owning-model estimates stay separate, untrusted advice without hidden inference. | Plan/root ownership, stale reports, cancellation, recovery or cross-client comparison fails. |
| D29 | Document attachments reuse scoped encrypted snapshots and bounded inspection; PDF.js and streamed ZIP/strict XML parse in restricted resource-bounded processes. | Parser content/resource qualification, grant retention, provenance, worker transport or browser-safe packed SDK checks fail. |
| D30 | Lazy typed discovery and compact recoverable views reuse the owned worker; deterministic utilities, structured authoring/SQL and root-bound parent/child coordination extend the same SDK/policy/budget authority. | Required evidence becomes unreachable, actual actor/root/cap ownership fails, or representative task-quality evaluation regresses. |
| D31 | Profile-owned retained-request backoff, one-time scheduled input and evidence-qualified Kupo modes share the existing SDK/worker/ledger; smart compaction is on by default (revised 2026-11-17, below) and all-role finite holds retain exact owners. | Deadline/order, source/account identity, cancellation/restart, model/effort/context evidence, packed-client or exact native-byte qualification fails. |
| D32 | Model-free native schedule preparation uses the existing managed capture; bounded decision/metadata-finishing roles remain on the exact SSH/native parent with separate private-role release, all-role holds and terminal no-replay. | Source/policy/draft scope, actual transport/cancellation, atomic failed/late receipts, client/packed SDK or exact native-byte qualification fails. |
| D34 | Actual session identities/dependencies/bulk controls, explicit voice lifecycle, native JS/TS semantics, isolated HTML and owned Local Playwright outputs reuse the service/SDK/event authority. | Exact task/account/root identity, atomic migration/cleanup, real capture/interaction/output, isolation or packed-consumer qualification fails. |
| D35 | A configured profile-owned My Work GitHub inbox reuses source-bound native reads, retained CI watches, capability jobs and attention; explicit refresh needs no scheduler. | Account/root/head isolation, actual review/thread parsing, complete pagination, truthful partial/restart behavior or shared client/packed SDK qualification fails. |
| D36 | Claude Agent runs the user's own installed, unmodified Claude Code as an off-by-default external harness, with every tool call approved by Moguri and the user's own sign-in. | Anthropic's terms change, Claude Code's control protocol stops routing every tool call to the host, or truthful stop/process cleanup fails. |
| D38 | Milestone regression runs a checked-in covering array (pairwise plus env x selection tuples), an exact manual-Kupo-effort refusal set and the focused contract tests; the 10,080-cell full product is opt-in. | A defect is found only by an untested axis interaction, a newly dependent axis appears, or a release needs the full product. |
| D39 | Optional Stainless runs as a Moguri-owned headless instance with a disposable profile through the owned Playwright tool, plus a Local open-with handoff; detection reads Info.plist only. | Stainless ships its policy-enforcing MCP (#80), disables Chromium automation switches, or a tested build fails `spike:stainless`. |
| D40 | OWASP AST follow-up: deterministic source indicators gate model-approved scripts (user may accept the risk) and refuse hidden-character trusted-folder loads; per-profile saved publisher keys and permanent key/version blocks. Transparency log/PKI, Local whole-descendant isolation, malware scanning and live-model testing are signed-off exclusions. | A qualified transparency log, scanner or isolation boundary is reviewed, or findings show the rules are too noisy or too weak. |
| D41 | OTLP gains opt-in fixed-template logs correlated with spans, finite failure outcomes, correction logs instead of duplicate spans and secret-backend credential headers bound to the collector origin; peers and guests stay uninstrumented. | In-peer/guest propagation is qualified, or a collector needs a header/transport this contract refuses. |
| D42 | Remote (SSH) sessions load skills under the same admission rules as Local; the first use copies the complete admitted package into a digest-named Moguri folder on the SSH host, re-verified before every command that runs from it, and bundled scripts run through normal command approval. | A skill needs binary payloads, Remote reviewed-script execution is qualified, or SSH hosts need a cache-retention policy. |
| D43 | A user steer moves a running model `run_command` to the background: the agent is told at once, the steer applies, and the final result arrives as a notice; the turn waits for it before ending and Stop still kills it. | Commands need to outlive their turn, or a qualified Sandbox image changes the worker transport. |
| D44 | Archiving or deleting a running session, in any client or in bulk, and removing a project with one always warn and need explicit confirmation; "don't ask again" preferences never skip it and the service refuses without `confirmRunning`. | A running session can be archived without stopping its work. |
| D45 | The Code Change view offers Address code review, Fix merge conflicts and Fix CI for a linked PR, enabled from a fresh unretained read of reviews, merge state, checks and the checkout branch; a click queues the matching workflow preset in this chat under normal approvals. | Thread resolution or review data needs GraphQL, or Remote sessions qualify their own GitHub reads. |

D35's [My Work contract](my-work.md) records the existing MIT/GPL library reuse,
protocol95's additive source/refresh marker, original no-replay ownership and
measured Phase 0 prerequisites. It preserves the session/telemetry dashboard
and normal permission/Env boundaries, without adding a GitHub client or claiming
hosted account/CI eligibility or changed physical native payload qualification.

D28's [task progress contract](task-progress.md) records generated checklist and
hidden-client qualification. D29's [document contract](document-attachments.md)
records parser licenses, limits and measured Phase 0 results before integration.
Neither decision expands unrelated roadmap, model authority or unqualified
execution transports.

D31's [recovery/scheduling/Kupo contract](recovery-scheduling-kupo.md) begins at
genuine merged83 `023fa014`, adds three independent protocol84 markers atomically
and preserves all combined80/81/82/83 ciphertext, source reviews and receipts.
The user chose current-profile recovery, oldest currently failed prompt order,
reset only on a complete metered recovered response, unchanged manual-retry
countdowns, overdue one-time scheduled admission and explicitly enabled
automatic text compaction. None is a permission or source-acceptance grant.

**D31 revision, 2026-11-17: smart compaction is the default.** The owner asked
for default smart compaction ([#55](https://github.com/moguri-dev/moguri/issues/55)),
replacing "compaction is explicit opt-in". Automatic text compaction now starts
on for every profile: fixed-model chats summarize older complete turns with
their own model, and Kupo inherits the shared setting unless its reviewed policy
says otherwise. The trigger is the smallest of 75% of the working window, an
eighth of the window before admission headroom, and 200,000 tokens, following
the [Shelley](https://shelley.dev/) observation that long frontier sessions
work best when compacted near 200k. Every call stays a separately metered
compaction role under budgets and cancellation; unknown usage is held, not zero;
images and recent turns are never compacted; history is never truncated and
original events stay restorable. The factory default is recorded as
`default-policy`, distinct from a saved `user-policy`. Settings / Context
compaction or `compaction.automatic: false` turns it off. Details are in
[context compaction](context-compaction.md#smart-compaction-default).
Model/authorization/root changes and unknown effects remain authoritative.

The supplied [HyDRA v1](https://arxiv.org/html/2605.17106v1) informs separation of
requirements, benchmark profiles and pricing, not a claim of provided weights,
calibrated quality, Cascade/Critique specification or a qualified System One
adapter. New modes select actual supported effort and maximum context; budgeted
or alias-clamped High cannot become Performance. Finite automatic Local response
sets use the existing `planBatch`/exact transfer plus reserved checkpoint, with
distinct `routing` plan purpose and no refund of consumed/unknown work.
The cache API is unchanged; its patched closure and exact third-party notices
are built into distributed Node runtimes so packed consumers do not inherit
development-root overrides. Current worker/native bytes still need their own
physical receipt. Missing Jev output bounds, Remote/native wind-down and other
real gates were not qualified by protocol84.

D32's [owned model transport contract](owned-model-transports.md) extends
genuine84 with separate `scheduled_native_preparation_schema`,
`owned_model_transport_schema` and `transport_finishing_schema` markers in one
atomic85 migration. It retains the original `d6aeae4` installer/receipt identity,
not a relabeled Local model or previous guest qualification. A tool-less role
inside a rooted parent is not a rootless OS process. Raw late data/accounting
may improve one originally admitted step without changing terminal work,
cleanup, delegation or source acceptance. Jev remains upstream-unqualified.

D32's [snapshot retry/checkpoint continuation](native-retry-checkpoints.md)
adds protocol86's independent `native_retry_restaging_schema` and
`transport_checkpoint_schema` markers. The actual user permits restaging only
the complete byte-verified original private snapshot under an explicit off-by-
default retry policy, never a changed live-source capture or substituted owner.
The user separately chose new-branch Git publication at the original Local
repository after native-source acceptance; current Local and Sandbox policy
both apply. Remote accepted-work Git stays on its pinned SSH peer/root.
Separate source acceptance, Git review and partial-effect inspection never turn
metadata into acceptance, replay work, clear unknown charges or relabel a
partial job as completed.

The owner-requested [shared themes and TUI follow-up](themes-and-tui.md) retains
OpenTUI/React and the existing profile settings/event authority. Protocol 78 adds
one independent theme-catalogue marker, not a second preference store or the
separately reserved protocol-77 model-continuity migration. Its original JRPG
presentation and actual mouse navigation do not copy franchise assets, create a
GitHub inbox or qualify changed native worker/bridge payloads by version alone.

The [protocol-81 session/Git follow-up](session-reliability.md#explicit-selection-and-retained-request-follow-up)
preserves the actually combined80 lineage and this stack. Explicit autonomy
selection, original-result identities and command receipts share the existing
authority; finite [native Git tools](github-workflows.md#git-operations) reuse
the reviewed CLI/root/job lifecycle, not another Git engine. No dependency or
client queue is added. Both new migration markers are transactional, and changed
worker/bridge bytes require fresh qualification rather than inherited receipts.

The [protocol-82 command/tool preference follow-up](command-tool-preferences.md)
adds original workflow presets, atomic assigned children and a profile-owned
ranked method preference. Exact discovered MCP leaves may expose their own
typed model schemas while retaining gateway execution/account/root approvals.
The existing worker, queue, coordination, SDK and stack remain authoritative;
no dependency, new scheduler, global subagent opt-in or credential bypass is
introduced. Its two distinct migration markers are atomic and preserve genuine
81 and combined80 history. Changed worker/native bytes need a fresh receipt.

D30's [lean tooling and coordination contract](lean-tooling.md) records
prerequisite measurements, independent implementation, reused MIT libraries,
strict schema-58 lineage convergence and qualified/unsupported boundaries. Typed native
schemas won the generated interface comparison over a generic untyped gateway;
that comparison is not live token/cache/quality evidence. Node supervises
existing `rg`/`jq` and isolated data workers under the D06 checkpoint allowance.
No new Rust helper, agent framework, silent compaction or permission-bearing
model/router advice is introduced.

The [protocol-59 workspace experience](workspace-experience.md) retains this stack
while adding refreshed profile-owned skill discovery through the shared SDK/MCP
gateway, explicit global suggestion previews, and four event/accounting-backed
dashboard pages. Its measured prerequisite results, additive migration and
unqualified execution boundaries are recorded in that contract.
The protocol-60 session-navigation follow-up keeps the same stack and owner
lifecycle, removes Global Terminal surfaces and the session grip, and adds
revision-bound child-detachment review with a profile-owned opt-out.

The owner-requested [project Kanban/pricing follow-up](project-kanban.md)
reuses those primitives for a project board chat, one explicitly delegated
Local item through its draft PR, native project context menus/reordering and
originating-provider API-equivalent estimates. It adds no agent framework,
scheduler, credential forwarding or inferred billed costs. The contract
records prerequisite measurements, cancellation/no-replay boundaries and the
separate actual-user consent required for finite USD reference-rate admission.
Protocol 63 explicitly converges its earlier schema-61/62 state with the
automatic-Kupo schema-61 lineage without rewriting consent, selected responses
or accounting. Project context menus retain Kupo-era rainbow/custom colors
alongside Kanban visibility and drag ordering.

## D01. Build from zero with borrowed libraries

**Decision.** Moguri owns its domain model, event store, protocol, local service and clients. It does not fork OpenCode or Pi. Maintained libraries supply providers, MCP, PTYs, terminal rendering, diffs, SQLite and UI toolkits.

**Why.** The durable event model, truthful cancellation and one protocol shared by every client are the reasons Moguri exists. Moguri owns those product-specific foundations and borrows libraries for commodity capabilities.

**Consequences.**

- A from-zero harness starts behind mature harnesses on agent quality. A golden-task evaluation suite starts in Phase 1.
- Phase 0 validates the chosen libraries, toolchains, and packaging before feature work.

## D02. Node.js runtime

**Decision.** The service, session worker, and TUI run on Node.js 26, not Bun.

**Why.**

- Electron is built on Node.js, so one runtime model covers the service, TUI and desktop app.
- Node-API addons, including those built with napi-rs, keep a stable ABI across Node.js versions. [R1]
- OpenTUI runs on Node.js 26.4 or later. [L1]

**Consequences.**

- Node.js 24 LTS is too old for OpenTUI. Node.js 26 is the Current line on the decision date and is scheduled to enter LTS on 2026-10-28. [N1]
- Moguri ships its own pinned Node.js runtime rather than depending on the user's installation.
- The macOS app also ships an `exec`-based [CLI/TUI launcher](cli-launcher.md).
  Installing or removing the user-local command is explicit; copying the app
  does not run the TUI or edit PATH.
- CPU-heavy work must not block the event loop. Use worker threads or the Rust helpers in D06.

## D03. Electron, React and Vite desktop

**Decision.** The desktop app uses Electron with a React and Vite renderer.

**Why.** Chromium renders the same on macOS and Linux. React matches the project's frontend preference, and React views can be reused in VS Code webviews. Electron needs no second language runtime.

**Rules.**

- The renderer talks to the service protocol. A minimal preload bridge exposes only the operating-system features the renderer needs. Context isolation stays on and Node integration stays off in the renderer. This also keeps the renderer portable if D03 is revisited.
- Electron's main process never runs the agent loop or owns durable state.
- Stay on a supported Electron major. Electron supports the latest three stable majors. [X1]
- Electron's real costs are memory and startup time. Phase 0 sets budgets for both and measures them in benchmark runs.

## D04. OpenTUI with React

**Decision.** The TUI uses OpenTUI's React renderer.

**Why.** The TUI and desktop app share the protocol, the client SDK and renderer-agnostic React state hooks. Components are not shared, because the terminal and DOM renderers differ.

**Consequences.**

- OpenTUI is pre-1.0. Pin its version and expect API changes.
- OpenTUI on Node requires Node.js 26.4 or later (D02). [L1]
- Ink is the fallback. It keeps the shared React hooks.

## D05. Moguri-owned agent loop, `pi-ai` providers

**Decision.** Moguri writes its own agent loop: step scheduling, tool dispatch, steer points, compaction triggers, budget checks and cancellation. `pi-ai` supplies provider adapters, GitHub Copilot sign-in and OpenAI-compatible endpoints such as `ds4-server`. The maintained npm package is now `@earendil-works/pi-ai`; the deprecated `@mariozechner/pi-ai` package is not used. Moguri does not use `pi-agent-core`. [P1]

**Why.** Queue, Steer and Interrupt, hard budget stops before each model request, per-step events and cancellation all depend on step boundaries that Moguri controls.

**Consequences.**

- Wrap `pi-ai` behind a Moguri provider interface. Pin its version and keep raw provider data for debugging.
- The loop runs in a session worker on the D10 execution backend. Sandboxed sessions do not run the loop or executable agent tools in the host control-plane process.
- Pi's MIT-licensed tool implementations may be reused where they fit, with their license notices kept.
- Check GitHub's current terms before advertising Copilot sign-in.
- Reuse this loop for every kupo solver leg. D11 adds orchestration, not a second session runtime; D12 adds a separate decision-provider interface for non-chat APIs.

## D06. Rust helpers

**Decision.** Rust handles operating-system and CPU-heavy work. TypeScript handles everything else.

| Helper | Form | Libraries | Responsibility |
| --- | --- | --- | --- |
| `moguri-supervisor` | Separate process | `process-wrap`, `portable-pty` [R2], [R3] | Start commands and PTYs in their own process groups or sessions, stream output, stop process trees and report exactly what survived. |
| `@moguri/native` | Node-API addon built with napi-rs [R1] | ripgrep's `ignore` and `grep` crates, `gix` [R4], [R5] | Search files while respecting ignore rules. Read Git status, diffs, history and blame. |

**Why.**

- Process ownership and cancellation are the riskiest first-release subsystem, and the most operating-system-specific. `process-wrap` supports process groups and sessions on Unix and Job Objects on Windows, which lowers the cost of later Windows support. [R2]
- File search and Git reads are CPU-bound and would otherwise block the Node.js event loop.
- Rust is proven for agent harnesses. OpenAI's Codex CLI is written mainly in Rust. [R6]

**Rules.**

- Git writes go through the user's `git` CLI: worktree creation and removal, commits, push, merge, rebase and branch deletion. This keeps hooks, credentials, signing and Git configuration working as the user expects. `gix` does not yet support push or checkout orchestration. [R4]
- The supervisor executes and reports. The Node.js service records every durable event and remains the only state owner.
- A supervisor crash must not crash the service. Phase 0 decides whether supervised processes survive a service restart and how the service reattaches to them. Either way, survivors are reported.
- Keep a Cargo workspace beside the JavaScript workspace. Ship prebuilt binaries for each target and sign them with the app.
- SendBox workloads need Linux builds of the worker's native addon and supervisor. Local helpers may supervise SendBox/SSH and serve trusted UI queries, but cannot execute Sandbox or Remote agent tool requests locally.
- Move more work into Rust only when a measured budget fails.

**Initial-checkpoint exception.** Rust could not be validated on the available
host. The bounded Node filesystem/Git baseline and `node-pty` process-group
cancellation passed the recorded macOS budgets. The development checkpoint uses
a separate Node worker, `node-pty`, and explicit process-group escalation instead
of claiming that unbuilt Rust helpers work. Workers stop owned commands on parent
disconnect. A service restart marks interrupted work partial and does not replay
effects or assume that cleanup succeeded. Large-repository native search and
the Rust implementation remain unvalidated; Linux supervision was qualified
with the same Node worker and `node-pty` (D08, revised 2026-12-21). Revisit
this exception before release.
Because process groups do not contain arbitrarily detached descendants, shell
cancellation/deadlines remain partial and pause admission even after the known
group exits. Do not treat the measured nested-process fixture as proof of
complete containment or enable background execution. On Linux a stopped or
timed-out command also stops the user's processes that still carry the
command's environment mark, wherever they were reparented; a process that
replaced its environment escapes, so the result stays partial there too.

The later [user-terminal reattachment prerequisite](terminal-reattachment-primitives.md)
qualifies a separate generated Node/Node-PTY broker on macOS: a controller
SIGKILL preserves one actual PTY, with authenticated scope-bound reconnect,
bounded volatile output and no relaunch/input replay. Protocol 23 integrates
[restart-reattachable user consoles](terminal-reattachment.md), with one
authenticated owner per profile, durable intent and explicit private cleanup.
Source/native, exact packed SDK and actual packaged memory/lifecycle acceptance
remain separate gates recorded in setup. This is for explicitly opened user
terminals and intentional service restart, not general model/agent background
execution, Linux/Rust acceptance or complete descendant containment.

**Reviewed PTY maintenance exception, 2026-11-12.** The first full native
acceptance run exposed the macOS allocator leak in stable `node-pty`1.1.0.
Its completed children retained an extra `/dev/ptmx` handle until process exit,
eventually reaching the unchanged host limit of511. A bounded generated probe
failed after20 exits with21 handles versus its one-handle baseline; the newer
available Node26.13 runtime also reproduced it. The user explicitly approved
pinning maintained MIT `node-pty`1.2.0-beta.18, whose macOS spawn implementation
closes the reserved low descriptors and parent slave on its cleanup path.
The exact npm SHA-512 is retained in the lock. The installed release passes
600 sequential real exits with no allocator growth in4,063.1455ms. This is a
deliberate beta dependency, not a claim that a stable patched release exists.
No host limit, service, network or raw descriptor-closing workaround changed.
Node, Electron, packed consumers and the rebuilt Linux guest remain separate
qualification gates; old passing package/image receipts cannot qualify it.

## D07. Local API transport

**Decision.** The service listens on loopback. Commands use HTTP. Events stream over WebSocket with sequence numbers, so clients can replay missed events after reconnecting.

**Why.** The TUI, the desktop app and VS Code extension hosts all speak HTTP and WebSocket natively, and standard tools can inspect the traffic.

**Security rules.** Loopback does not protect against other local processes or against web pages in a browser.

- Bind only to loopback addresses, on a random port.
- On start, write a connection file containing the port, protocol version and a random token to the user's Moguri state directory. Only the user can read it.
- Require the token on every HTTP request and WebSocket connection. Browser WebSocket clients cannot set headers, so send the token in the first message or a subprotocol, never in a URL. Never log it.
- Reject requests whose `Host` header is not a loopback address, which blocks DNS rebinding. Reject `Origin` values other than Moguri's own clients. Do not enable CORS.
- D13 Remote workers use an authenticated, run-scoped channel inside verified SSH, not unrestricted access to the local API or its token. Public network clients and managed hosted control planes remain out of scope.

## D08. Platforms

**Decision.** macOS ships first, signed and notarized. Linux follows. Windows is deferred.

**Consequences.** Avoid Unix-only assumptions where they are cheap to avoid, because the D06 Rust libraries already support Windows. The first release has no Windows acceptance checks.

**Revision, 2026-12-21 (no protocol change).** Linux is
phase 1 of [moguri#161](https://github.com/moguri-dev/moguri/issues/161), and
the Local runtime is now qualified there
([moguri-sdk#30](https://github.com/moguri-dev/moguri-sdk/issues/30),
[moguri-sdk#15](https://github.com/moguri-dev/moguri-sdk/issues/15) R4).
[Platform support](../platform-support.md) is the support matrix; it keeps
client imports apart from the local runtime.

- **One explicit switch.** `apps/service/src/host-platform.ts` names the
  qualified hosts. Local reports ready on macOS and Linux; any other platform
  reports not ready with a reason and starts nothing locally.
- **Credentials.** Linux uses the Secret Service over D-Bus through the same
  keyring module as the macOS Keychain. There is no plain-text fallback: with
  no keyring the service does not start, and the client that launched it
  gets the service's own reason and the fix. The client passes the service
  the session bus address and the XDG runtime and state bases, and nothing
  else from its environment.
- **State.** Private state follows `XDG_STATE_HOME`, with the macOS owner and
  mode rules unchanged. `~/.moguri` stays where it is on every platform.
- **Process trees.** A stopped or timed-out command also stops descendants
  that left its process group, found by an environment mark in `/proc`. A
  command that finishes keeps the macOS rule.
- **No port, said plainly.** Sandbox, virtual disks, Stainless and updates
  report that they are unsupported on the host with a reason, and Sandbox
  never falls back to Local. Keep awake holds a logind idle lock where
  `systemd-inhibit` exists and reports why not otherwise.
- **Proof.** The suite runs on Linux without its macOS-only skips, and a CI
  job drives the packed, installed SDK on a Linux runner with a real keyring.

Considered and not done: a systemd user unit (macOS does not use launchd
either, so clients start the service on both), a sleep lock for keep awake
(polkit refuses it outside an active local session), a file-backed key store
for headless hosts (it would be plain text at rest), and any Windows work
(phase 2). Revisit when a packaged Linux app exists, when a desktop is found
that ignores the idle lock, or when Windows starts.

**Revision, 2026-12-23 (protocol 137, no new field).** Windows is phase 2 of
[moguri#161](https://github.com/moguri-dev/moguri/issues/161). The Local
runtime is qualified natively on Windows x64; WSL is not used.
[Platform support](../platform-support.md) has the matrix and the limits.

- **Shell.** Agents get Bash from Git for Windows, the shell they already write
  for. Without it Local is not ready and names what to install. There is no
  fallback to PowerShell or `cmd.exe`, and WSL's `bash.exe` is never taken.
- **Windows calls.** `koffi`, a prebuilt foreign function interface, calls the
  Win32 API from `packages/client/src/windows-native.ts` and is loaded on
  Windows only. It needs no compiler and no install script. A helper program of
  our own would need signing and a build for each architecture, and a
  PowerShell helper is slow to start and can be blocked by policy.
- **Private state.** Mode bits mean nothing on Windows, so the check reads the
  access list of the opened object. The owner is the user, SYSTEM or
  Administrators, and any entry that lets another account in refuses the file.
  Administrators stay allowed because Windows lets them take ownership anyway.
  New private folders are created with a protected list in one step, and a
  replaced file keeps the list the user had set.
- **Process trees.** Each child joins a Job Object right after it starts, in
  the same tick, with "kill on close" and no breakaway. Stopping ends the job,
  and the job also ends with the service. `taskkill` and parent-ID walks were
  rejected: they race with reused process IDs and miss orphans. What a child
  started before it joined is found by parent and creation time. A process ID
  without a job is never signalled. The limits are that there is no gentle stop
  and that work handed to a Windows service or Task Scheduler is not contained.
- **Terminals and local sockets.** Terminals use ConPTY through `node-pty`.
  Unix sockets become named pipes with a random name, created as the first
  instance, with an access list for this user, SYSTEM and Administrators. A
  client checks the pipe's owner and list before it sends anything. The
  existing key proof on each connection is unchanged.
- **Reviewed scripts.** The reviewed bytes go to the interpreter over a pipe,
  never through a file that could change after review. The command review reads
  Windows spellings like the portable ones: `NODE.EXE` is `node`, and `cmd`,
  `wscript`, `mshta`, `py` and `wsl` are interpreters too. Commands that install
  software, elevate, schedule a task, add a service or write the registry ask
  like their counterparts elsewhere.
- **Credentials.** Credential Manager holds at most 2,560 bytes per entry, so a
  longer value is split. The parts are written first and the entry that names
  them, with their digest, last. Nothing is stored in plain text.
- **Programs.** Only absolute `PATH` folders are searched, never the current
  one. Batch files get only arguments that `cmd.exe` cannot interpret, and
  other arguments are refused rather than escaped.
- **Git.** The isolated Git configuration keeps the user's line-ending
  settings. Reviews and commits use the bytes `git add` would store.
- **Paths.** Only local disk paths with a drive letter. Network paths are
  refused, because their access lists and file identities are the server's
  claims.
- **Remote.** Windows' own OpenSSH client works because Moguri never needed
  connection multiplexing. The Remote host itself stays Mac or Linux.
- **No port, said plainly.** Sandbox, virtual disks, Stainless, updates and
  speech report that they are unsupported, with the reason.

Considered and not done: Windows on Arm (nothing checks it), PowerShell as a
second shell, updates (they need a packaged, signed app first) and speech (its
upstream runtimes publish Windows builds that nobody has qualified here).

**Revision, 2026-12-23.** The desktop app ships for Linux as a `.deb` and an
AppImage, and updates work there
([D116](#d116-linux-updates-an-appimage-replaces-itself-everything-else-gets-a-command)).
The client also passes `APPIMAGE`, `APPDIR` and `HOMEBREW_PREFIX`.

## D09. VS Code and `vslocal` extension

**Decision.** Build the extension after the TUI and desktop app share a stable protocol. It is a thin client: commands, a webview reusing desktop React views, native diff views and terminal bridging.

**Rules.**

- Negotiate the protocol version on connect. The extension updates on a different schedule from the desktop app.
- Declare the extension as a UI extension (`extensionKind: ["ui"]`), so it runs beside the local Moguri service. It may select the same D13 Remote env through that service; this does not automatically integrate every VS Code remote/container workspace or create a second control plane.
- Publish to Open VSX for `vslocal` and to the Visual Studio Marketplace for VS Code.

## D10. Native SendBox execution and global enforcement

**Decision.** The setting is **Execution environment**, shortened to **Env**, with Local (default), Sandbox (native SendBox), and Remote (D13 SSH). Global user-only allowed-env policy initially permits all three, subject to readiness. It may restrict execution to Sandbox or Remote, accepting the approved SSH machine without requiring SendBox there. A Sandbox-only restriction remains possible. No profile, repo/project preference, autonomy level, model, plugin, or automation may widen the allowed set.

**Policy changes.** Only explicit user action may change global enforcement. Excluding Local lets already-running Local turns finish under their recorded prior env policy, but blocks new Local turn admission immediately, including queued, child-agent, and restarted work. Persist the policy revision and eligible running turns atomically; clients label those turns Local finishing, not sandboxed. Other permissions, budgets, and manual stop controls remain in force. Defaults never switch a running turn's backend in place.

**Integration boundary.**

- Use SendBox's supported CLI and policy interface behind a typed Moguri backend adapter, not private Rust APIs or a model-generated wrapper. SendBox supports custom guest executables, headless JSON events, and explicit exit status; its `--json` and `--interactive` modes cannot be combined. Phase 0 must prove the worker control and terminal transport rather than assume a ready-made SDK. [S2]
- The host control plane owns durable state. In SendBox mode, the agent worker, model-facing tool execution, subagents, and executable agent extensions live in the guest or use explicitly scoped SendBox brokers. The guest gets a run-scoped authenticated bridge, not the host control-plane token, home directory, secret store, or unrestricted API.
- Build a digest-pinned Linux workload image containing the Moguri worker, its pinned Node.js runtime, Linux Rust helpers, and development tools. SendBox agent profiles do not install the agent. Validate runtime, guest artifacts, image, version compatibility, workspace policy, and credentials before launch. [S1], [S2]
- SendBox currently uses Apple Containerization on macOS 26+ with Apple silicon, or Kata on virtualization-capable Linux. Unsupported hosts or absent prerequisites block Sandbox runs with setup diagnostics; they never cause fallback to Local. VM isolation and intentionally writable workspace mounts are shown separately. [S1]
- Copilot and other remote providers remain external services. A host-side `ds4-server` may remain on the host, but guest access needs an explicitly approved, supported provider connection. Validate scoped authentication and network access; never mount host login state or bypass network policy to make a provider work. The setting governs Moguri session execution, not where an independent inference server runs.
- Check the latest policy and authenticated backend readiness before each new turn. No model request starts for a new turn until its required sandbox is ready. Guest loss interrupts that work and preserves failure or partial outcomes; no host retry is allowed. Supervision and teardown must account for both the SendBox process and guest workload, rather than treating a CLI exit as proof of complete cleanup.
- Preserve the same typed commands, events, budgets, Git policies, and cancellation semantics across all envs. In Sandbox, terminals and agent file/tool operations stay within the approved guest workspace and brokers. Remote is off-machine execution, not an assertion of SendBox controls or protection of unrelated data on that remote host.

**Managed desktop setup direction.** The owner now requires bundled SendBox
(0.2.10, D133) and a compatible pinned Linux worker/runtime/dependency image, reviewed
in-app setup and public-release update checks, automatic private workspaces
without per-turn text previews, and selected-provider endpoint/CNAME resolution.
[Managed Sandbox](managed-sandbox.md) records the prerequisite measurements,
root-owned no-script installer requirement and exact data/egress authority.
This supersedes the developer-tooling setup UX, not the root-ownership,
private staging, no-replay, permission or budget boundaries. Legacy manual
configurations are not silently granted the new managed policy.

Explicitly reviewed `*.domain.com` tool rules use the existing released native
matcher. Exact entries remain exact, the apex is separate, and actual provider
endpoints/CNAME provenance stay exact. The adapter adds no wildcard or
dependency. For the default, the owner explicitly selected GitHub Meta
delegation with clear setup disclosure. The `github.com` grant includes Meta
domains and IPv4/IPv6 CIDRs, including shared-cloud ranges. The SendBox host
fetches them into one machine-wide cache, revalidates it at most hourly and
seeds each guest before readiness; guests never contact GitHub Meta. It is not
labeled exact-host-only egress; the service's review digest binds this warning
and activation still requires the user's network-policy acknowledgement.
Actual guest qualification remains separate from authenticated
artifact/package verification.

SendBox 0.2.10 is the only pinned release and the minimum supported one. The
[default release pin](managed-sandbox.md#default-sendbox-release) keeps a saved
older selection and its signed history readable but blocks it before native
execution until the user explicitly reviews the bundled 0.2.10 setup; it is
never silently upgraded and never falls back to Local. The last physical
qualification, on 0.2.7, is recorded in the
[native combination record](milestone-combination-matrix.md); earlier
releases' receipts are not current evidence.

## D11. kupo synthetic model and routing

**Decision.** Users can select a fixed model or **Kupo** (`kupo` in the SDK).
Kupo is Moguri's synthetic model with a versioned automatic orchestration policy
over configured local and hosted models. It follows HydraFusion's public
single, cascade, and independent critique/revision patterns, without assuming
access to GitHub's internal implementation or a standalone HydraFusion API. [H1]

**Rules.**

- Keep fixed-model selection available. kupo selection grants no extra autonomy, permissions, providers, or network access. Autonomy level, Env, and Budget remain separate.
- Always show Kupo in the model catalogue, including its unavailable state. Discover authenticated provider models and configured local endpoints before forming the pool, using metadata and health checks rather than paid inference or arbitrary network scans. Recheck accessibility from the selected env; Remote makes model calls on the SSH machine. An unset/unusable generative pool blocks inference, and decision-only Jev configuration does not supply a solver.
- Filter the candidate pool by profile policy, data locality, capabilities, context and output limits, health, and budget before sending classifier input. Validate the typed plan and recheck eligibility at each dispatch; remote classifiers are themselves data destinations requiring permission.
- The automatic default uses configured models, subject to explicit pool/privacy policy. One eligible model always runs Single without a classifier. With multiple models, an eligible classifier selects a workflow and concrete bindings using declared capability categories and task complexity; it cannot invent quality scores, providers or policy. Explicit Single/Compound classifier policies remain supported. Leg calls never invoke Kupo recursively.
- Single uses the normal loop. Cascade gates an efficient draft with explicit validation before accepting it or escalating. Critique uses an independent, read-only, tool-less model from a different family and a bounded solver revision; two aliases for the same model are not independent critics. If a pattern's prerequisites are absent, choose another eligible pattern or report it unavailable.
- Automatic ordinary-composer orchestration selects a response/tool intent before normal tool permissions. Unselected responses never execute tools or become solver history. This is not patch application or test validation. The separate reviewed worktree workflow reuses owned workspaces and leases: only an accepted, validated patch may be applied against its recorded base. Neither path replays Git/network writes or hides already-performed effects and partial cleanup.
- Bound legs, revisions, escalations, retries, spend, and time. Every classifier, draft, critic, revision, and fallback request belongs to the same cancellation tree and cost ledger, with its role, provider, resolved model version, configuration, and outcome recorded.
- With a finite token/USD cap, reserve wind-down capacity and try to checkpoint and commit accepted work before exhaustion. Git policy and the autonomy level still govern approval; do not add calls past the cap or claim a denied/failed commit succeeded. Unlimited is the session preference default, not permission to lift inherited hard limits.
- Expose the selected `kupo` label and actual per-leg models in both clients. Failure, unavailable models, invalid plans, or low confidence may use only a visible, preconfigured eligible fallback, or pause for the user. Never silently cross a privacy, budget, or sandbox boundary.

**Schema impact.** Phase 1 defines versioned routing-policy snapshots, plans, leg ownership, candidate bases, acceptance/application outcomes, and complete per-call accounting. Use the existing event/projection model and normal migration and restart-recovery rules; do not build a second hidden workflow store.

**Automatic response slice, introduced in protocol 61.** The
[automatic Kupo contract](automatic-kupo.md) records the user-selected normal
composer behavior, reused licenses, prerequisite measurements, capability
inventory, original-response selection, exact Manual approvals and no-replay
recovery. Three through twenty configured models are covered without pool
truncation. Critique still requires reviewed lineage (D56 later adds
name-based cross-lab pairs and Council); finite automatic budgets,
images, tuning, Sandbox and live quality remain unqualified. Historical
explicit Single and reviewed worktree policies below are not silently widened.

**Measured prerequisite.** The [generated routing transport probe](routing-primitives.md)
passes eight mechanical Single-pattern cases through maintained pi-ai:
actual 128/64 output bounds, role telemetry, approved snapshot membership,
receipt failure, unknown usage, changed eligibility and cancellation before
solver dispatch. It does not qualify production routing, calibrated quality,
durable all-role admission, compound candidates or budget wind-down.

The subsequent [private compound transport gate](compound-routing-primitives.md)
exercises an efficient Cascade draft/one configured escalation and independent
Critique/one bounded revision using generated canonical/family metadata.
Every actual pi-ai role forwards its admitted output bound and retains
known/unknown costs before continuation. The result is only a tool-less
proposal. This does not qualify real model-family independence, candidate
workspaces/acceptance/application, the owned ledger or finite wind-down.
The subsequent [private owned-file probe](candidate-primitives.md) exercises
actual SDK worktree staging, exact base/byte review and partial application
without changing the source index/HEAD. Its caller hooks do not qualify durable
candidate ownership, recovery, scheduler accounting or public admission.

**Executable alpha boundary.** [Protocol 16 Single](routing.md) now adds an
explicitly approved scoped pool/hosted-data flag, actual router/solver
reservations and one acknowledged continuation in the existing owned worker.
It is disabled by default and pauses on invalid/stale/unmetered advice, without
a fallback. Local and qualified core SSH use the same approvals and accounting.
Any finite inherited cap, images or per-model tuning block this alpha.
The protocol-29 [manual Local candidate workflow](candidate-workflows.md)
now implements separately reviewed staging/application through all clients,
with independent retention, exact writer ownership and real SIGKILL recovery.
It calls no model and proves base/byte checks, not code quality.
Cascade, independent critique/revision and their candidate/ledger integration,
calibrated thresholds and reserved wind-down remain incomplete; this is not
completion of D11 or its full Phase 0 quality evaluation.

The 0.23 [private checkpoint gate](winddown-primitives.md) additionally proves
pre-reserved role dispatch at exact current caps, stale-session/price rejection,
no borrowed profile capacity and real accepted-work Git mechanics. It passes
42 generated checks, with 93 expanded compatibility cases. The actual
three-role path reports 126 tokens inside its captured 279-token cap.
Production compound ownership/wind-down recovery and public admission remain
gated; these are not live quality, pricing or automatic-approval results.

Protocol 30 adds the [planned-budget foundation](budget-plans.md): future holds
are distinct from model calls, atomically transfer once, and release only while
provably undispatched after the exact owner ends. The actual SIGKILL case
preserves interrupted model usage while releasing only its unused plan.
Production compound/checkpoint ownership and live quality remain unqualified.

Protocol 31 adds [owned reviewed generation](candidate-generations.md): one
explicit fixed-model Local draft reuses the production worker and ledger with
zero tools, exact selected source, independent input/result/provenance and
canonical no-paid-replay intent. Staging/application remain separate real-user
reviews. This is an integrated first model role, not completion of compound
patterns, finite kupo wind-down, calibrated quality or D11.

Protocol 57 intentionally changes only
[candidate/proposal retention](candidate-cleanup.md). Permanent deletion of
the canonical origin session, or fresh policy-allowed verification that the
exact associated PR merged, erases candidate-owned compartments after exact
cancellation/settlement. Archiving alone preserves them; ordinary role/compound
reports and budget accounting remain independent. Repository-free/folder-only
sessions cannot create candidates. Original provenance and first PR association
are migrated without guessed ownership, new inference or filesystem effects.

The 0.24 [private owned-role protocol](owned-role-protocol.md) now exercises
acknowledged candidate-stage continuation in that same actual worker, with
complete planned-capacity transfer and retained results before another role.
It keeps model/host advice separate from acceptance and halts on unknown
usage, failed receipts, stop or control loss. This is not a durable compound
workflow, real-family quality gate or public routing configuration.

Protocol 32 adds the [independent role-state foundation](role-sequences.md):
exact original role/plan/input/result observations survive source retention,
remain data-only and cannot authorize another call on unknown accounting.
This adds shared inspection and no-replay recovery, not a new model-start,
quality or public compound policy.

Source 0.26 connects those records and complete future context/role holds to the
actual control plane and worker. Its internal Node executor shares original
intent, concurrency, receipts and removal/commit guards. Actual per-role raw
contexts/results survive real controller SIGKILL and source deletion without
replay; later contexts explicitly label prior output as untrusted data.
The extended `compound-routing-spike.mjs` covers this integrated mechanical
path alongside the earlier transport/pure-ledger probes. No new event shape,
database, model loop or outward SDK creator is introduced. Pattern/pool
selection, genuine family/quality, candidate decisions and actually authorized
accepted-work wind-down remain separate gates; finite kupo stays blocked.

Source 0.27/protocol 33 adds [canonical final-role proposal origin](role-proposals.md),
not public pattern admission. Read-only resolution verifies the actual final
proposer/input/result/known ledger, while exact staging preview binds its
self-contained origin. Independent candidate grants retain the original raw
inputs/results through source-role deletion; source application still records
separate actual-user acceptance. The additive marker preserves old state and
version-5 exports disclose the new copy. No quality or Git authority follows.

Source 0.28/protocol 34 adds
[explicit provider-declared model inspection](model-evidence.md).
Normal Copilot login/discovery/inference is unchanged. One exact available
model can expose bounded family/vendor/version declarations from the
authenticated catalogue without project content, inference, a durable cache
or inferred aliases. The report's digest binds its observation, not independent
training or quality. Unknown/local/synthetic lineage remains unknown; neither
this report nor its metadata labels can enable compound routing, finite kupo,
Max or acceptance. The additive compatibility marker preserves schema-33
candidate origin and independent raw-copy history.

## D12. System One decisions and autonomy levels

*(Since [D60](#d60-autonomy-and-remote-host-labels-ssh) the `Autopilot` value is
shown as Autonomous and `Autopilot Max` as Autopilot; stored values are
unchanged.)*

**Decision, amended by the owner's session-handling request.** Keep the typed
decision-provider interface and optional **Jev by TypeSafe AI** adapter.
**Manual** remains default and **Guided** still requires human confirmation.
Explicitly selecting **Autopilot** now delegates automatic tool/command
approvals for all subsequent session turns. **Autopilot Max** has the same
unattended approvals and adds a qualified System One-compatible decision layer
for delegated technical choices and steering. Neither changes model, Env,
Budget, hard denials, root ownership or user-only settings. Existing bounded
selections retain their old behavior until explicitly reselected. See the
[protocol-61 contract](session-github-workflows.md).

**Provider contract.** Jev is a structured decision model, not a code/chat generator. Its documented hosted API evaluates state against typed Noul (yes/no probability), Choice, and Score questions; some types include a separate confidence value. Use a dedicated adapter to `POST https://api.typesafe.ai/v1/systemone`, not an invented OpenAI-compatible endpoint or assumed `pi-ai` integration. Other local or hosted providers must declare and satisfy equivalent capabilities. [J1], [J2]

**Rules.**

- Represent structured user questions and steering as bounded typed decisions with explicit alternatives and escalation. Legacy bounded-Max tool decisions remain attributable to their original policy. Missing user-only facts still require clarification; models cannot set their own permission limits.
- Current Autopilot Max automatically approves tools under actual user-selected autonomy, not model advice. Its decision provider can answer qualified technical alternatives and steer at safe boundaries. It needs an explicitly configured compatible provider, without fallback; steering cannot change a pinned model, expand the task/workspace or grant permissions.
- The control plane's deterministic authorizer remains final. User-delegated scope may permit automatic decisions, but a high confidence score cannot override a hard denial, lift a budget, expose a secret, widen allowed envs, or change another user-only security setting. Git and other consequential writes still need explicit user action or policy.
- Validate question/answer types, option membership, numeric bounds, and confidence semantics. Treat input content as data, not instructions. Evaluate decision thresholds on generated fixtures; vendor calibration, speed, or cost claims are not permission or a reliability guarantee. Probability and confidence are not interchangeable. [J2]
- Bind each decision to the exact pending request, arguments/context, delegation, and policy revision. Recheck before tool execution, applying an answer, or admitting a steer. User intervention, revoked delegation, changed input, or cancellation invalidates stale results. Persist the actual model actor, rubric, and available evidence references, never a fake user-authored response or reasoning the provider did not return. Automated answers cannot become user-only Core instructions.
- Keep model keys in the profile's secret backend. Hosted decision inputs need explicit data/network permission from the selected env; a policy forbidding third-party data transfer also forbids sending those questions to hosted Jev. Account for every decision call and retry, with independent deadlines and cancellation. A timeout, invalid output, provider outage, or insufficient confidence pauses or escalates; it never means approval.
- Pin an evaluated Jev version when thresholds depend on it, and record the resolved version returned by the provider even when the user selects an alias. Aliases can move without a client update. [J3]

**Schema impact.** Phase 1 defines autonomy-level settings and default sources, bounded delegation, decision requests and results, recommendation versus human/automated approval actors, policy revisions, invalidation, and requested/applied steering events. Recovery must preserve pending questions and accounting without re-executing effects; durable changes require migrations.

**Measured prerequisite.** The [generated System One wire/schema probe](decision-primitives.md)
passes eight checks without a real account or automatic authority. The
documented request has no output-token-limit field; finite-token contexts
cannot admit this adapter until a qualified bound exists. Missing telemetry
is unreported, invalid advice preserves valid cost units and transport abort
never proves provider-side cancellation. Owned-call/ledger, calibrated
delegation and live/remote integration remain unqualified.

**Guided slice.** The existing solver may attach an offered-choice
recommendation to `ask_user`; the service stamps actual step/model provenance.
The same call pays for that output. Desktop/TUI expose advice without answering
or approving. Exact-step tool narration may guide the human, never replace the
deterministic authorizer. Migration 15 preserves old questions/keys/receipts
and defaults legacy advice to null. This does not enable a decision provider,
Autopilot Max or automated steering.

**Protocol-40 source slice.** The [owned decision integration](owned-decisions.md)
adds an explicitly selected bounded-model System One-compatible alternative
over the existing root-less worker, all-role ledger and deterministic
authorizer. Local Max can review already-delegated tools, exact user-declared
technical choices and bounded user-authored safe-boundary steering without
human impersonation. Actual worker exit, context/policy/human rechecks,
independent reports and real controller-loss recovery remain required.
SDK, CLI, actual TUI and hidden desktop now share explicit configuration,
service readiness, immutable evidence and real human override. Automated
answers retain original copied evidence independently of both report and
source retention. Jev never silently substitutes this alternative; D149 describes
how it is admitted without an output limit.
The final generated full/packed/native sweep passes without changing factory
defaults or qualified archives. Remote/native Max and live
reliability/calibration remain distinct gates.

**Protocol-61 source slice.** Remembered approvals reuse `settings.updated`;
actual user answers and scoped grants are one transaction. A metadata-only
schema marker preserves encrypted history and legacy autonomy behavior.
Automatic approvals record an `autonomy` actor bound to the explicit consent
marker. New Max does not wait for legacy tool review, while the existing
bounded question/steering worker, ledger and failure rules stay unchanged.
The same slice adds controller-account repository discovery, exact reviewed
GitHub source starts, native client pickers and existing reviewed PR/issue
publication. It adds no dependency or Jev/Remote/native qualification.

### Laya optional provider evaluation

**Assessment, 2026-10-26.** Recommend qualifying
[Laya](https://github.com/NandhaKishorM/laya) as an opt-in, separately installed
System 1 decision provider alongside the Jev target, not replacing Jev or
silently substituting for it. The user would choose the provider and exact
checkpoint independently of the generative solver, kupo, Env and autonomy.
The existing bounded-model alternative also remains separate. This is an
evaluation, not an implemented adapter, an installation or automatic-decision
qualification. D149 has since added both providers; the section below is the
evaluation it was built from.

**Evidence boundary.** Source review pins Laya to
`b9fe351ce81e2d974bca2bf219c1e4030c0a05ea`, whose package declares `0.4.16`.
PyPI and the latest GitHub release reported `0.4.15` on the assessment date.
Do not assume a plain `pip install` contains every reviewed source behavior.
No Laya package, weights or server was installed or executed for this review;
no live Jev call or Moguri laptop benchmark was performed. [LY1], [LY8]

**Technical fit.** Laya uses an encoder and fixed decision heads rather than
autoregressive text generation. It returns named `choice`, `noul` (P(true))
and ordinal `score` answers. Its optional `laya[serve]` Python package exposes
`POST /v1/systemone`, `POST /v1/systemone/batch` and `GET /health`. There is no
OpenAI-compatible chat endpoint, so it cannot be registered as an ordinary
Moguri local chat model or sent through the existing pi-ai worker unchanged.
A fixed answer space prevents invented labels, not confident wrong decisions.
[LY1], [LY2]

| Checkpoint | Parameters | Published token window | Appropriate evaluation |
|---|---|---|---|
| [English](https://huggingface.co/convaiinnovations/laya/blob/7b928d828b7b0e022f929d9bd2e44165aa270148/README.md) | 421M | 512 | Short English classification |
| [Multilingual](https://huggingface.co/convaiinnovations/laya-multilingual/blob/1720e3e3357cfe1e281542e223f8273b0890ca34/README.md) | 322M | 1,024 by default; explicitly configurable to 8,192 | Mixed-language and longer bounded state |
| [Typed decisions](https://huggingface.co/convaiinnovations/laya-typed-decisions/blob/e929ae5cf69bc34259cd2f95c9e91145b818b1f0/README.md) | 421M | 1,024 | Specialist trained on four synthetic workflows, not general coding approvals |

These are whole per-question row windows: instructions, alternatives and
special tokens take space away from the state. The model-card links pin the
observed Hub revisions, not tested or approved deployment artifacts.
The source license and all three model cards declare Apache-2.0. This is a
permissive integration candidate, not a completed training-data or transitive
license audit. Separate installation avoids embedding Python, PyTorch, ONNX
or model weights in Moguri; any later redistribution needs its own dependency,
license/notice and exact-artifact review. [LY3], [LY9]

**Deployment and user ownership.** Both deployment modes would use one
dedicated service-owned HTTP adapter and one shared SDK configuration:

| Deployment | Required boundary |
|---|---|
| Same laptop | The user separately provisions Python 3.10+, `laya[serve]` and selected checkpoint weights, then starts the server on loopback, explicitly setting `LAYA_HOST=127.0.0.1`; upstream defaults to `0.0.0.0`. Prefer the host Python runtime when evaluating Metal/MPS rather than assuming a Linux container exposes it. |
| User-managed endpoint | The user supplies the exact approved destination and any profile-owned bearer secret reference. Require authenticated encrypted transport for non-loopback use and separate data/network consent; self-hosted is not synonymous with local-only. |

Moguri must not install Laya, download weights, scan for servers, start or
terminate the user's service, or acquire credentials implicitly. The external
server's normal lazy/preload behavior can download weights, so provision the
reviewed artifacts separately before an offline deployment. Preload only the
selected checkpoint when cold-load latency matters; default all-model
preloading increases residency. A remote HTTP destination does not itself
select the Remote execution Env. Future Remote calls must originate on the
captured SSH machine; existing Remote/native Max gates stay blocked. [LY1], [LY2]

**Compatibility gaps that block a settings-only switch:**

1. **Exact identity.** The response's top-level `model` is the constant
   `laya-rl-agent`, not a Jev version or checkpoint identity. `routing` reports
   the selected checkpoint/repository; authenticated health exposes loaded
   revisions. Unrecognized non-path model names, including Jev IDs, can mean
   "let the router choose." Send a recognized explicitly selected checkpoint,
   pin its revision and artifact digests, and reject unexpected routing.
   Upstream supports opt-in `LAYA_REVISION`/`LAYA_SHA256_DIGESTS`; its
   `reviewed` alias refers to its own pinned table, not a Moguri qualification.
   A separate health read is not atomic per-call provenance. Automatic
   application still needs evidence binding the actual inference to the
   configured runtime, weights, tokenizer/configuration and calibration. [LY2], [LY4], [LY6]
2. **Lossless input.** Moguri's 64 KiB state and 4,096-character criteria
   limits do not establish a fit in these windows. Laya can return an answer
   after cutting state, instruction text or option descriptions.
   `usage.truncated`/`state_tokens_dropped` expose state loss, but do not prove
   that instructions and all option text survived: `build_head` caps each
   option's encoding at 48 tokens and can shorten the combined head further.
   Require exact-renderer/tokenizer preflight or additional server evidence
   covering the complete question and state; reject loss, collisions or
   missing evidence. Do not silently summarize, window, repair or drop
   alternatives to make a request fit. [LY2], [LY3]
3. **Confidence and authority.** Laya's `confidence` is normalized entropy for
   choice/score, while `answer_confidence` is the reported answer's probability.
   `x_jev_confidence` computes a Jev-style formula over Laya probabilities;
   neither it nor wire compatibility makes existing Jev thresholds calibrated
   for Laya. Preserve these distinct semantics and fit/validate thresholds on
   held-out generated Moguri decisions. Upstream documents overconfidence,
   label-sensitive yes/no answers, score weaknesses and an
   `action.act_probability` head with little usable signal. None can authorize
   tools, supply user-only facts or override policy. [LY1], [LY2]
4. **Wire validation.** The full response carries extra routing, confidence,
   action and truncation fields; it is not the exact inner
   `DecisionAdviceSchema`. Validate and retain the raw provider envelope before
   projecting the declared typed advice. Keep `LAYA_JEV_STRICT=0`: strict mode
   removes routing and truncation evidence and does not convert entropy
   confidence into Jev confidence. Test four-decimal probability/score rounding
   against Moguri's existing 0.001 consistency tolerance at every supported
   option count; restrict unsupported shapes rather than globally weakening
   validation or silently repairing results. Disable tournament/shortlist
   paths for an initial one-call adapter, since they change alternatives,
   confidence and accounting. [LY2]
5. **Honest accounting.** Laya reports zero generated output tokens by design,
   but nonzero input work: `input_tokens` sums non-padding rows, including the
   repeated state and question/options for each question. A one-state context
   estimate would underreserve multi-question work. Current
   `decisionCapability`, `DecisionRecord` and `BudgetRuntime.reservation`
   require positive generative output capacity; a new provider-specific,
   provably non-generative admission path is needed, not an invented
   `max_tokens` field, fake generated tokens or zero-cost bypass. Reserve the
   entire bounded question set before dispatch and retain every actual role,
   input usage and known/unknown charge. No API invoice does not imply an
   approved zero USD rate, and JSON response bytes are not generated tokens.
   Unknown completion keeps its hold. [LY4]
6. **Cancellation and readiness.** HTTP abort/deadline cannot prove the
   synchronous inference thread stopped; upstream explicitly allows an
   already-running forward pass to continue after request cancellation.
   `/health` is liveness, not loaded-model readiness, and a wrong/missing
   bearer can still receive `{"status":"ok"}`. Require exact authenticated
   capability checks, bounded request/response bodies and deadlines. Report
   unavailable, busy, failed, partial and cancellation-unconfirmed outcomes;
   do not retry an uncertain call, switch providers or apply a stale late
   result. Stopping Moguri must not kill a separately owned Laya server. [LY2], [LY5]

**Quality and performance judgment.** The 322-421M parameter range and
CPU/MPS support make a separate laptop service plausible, not qualified.
Upstream reports about 2.3 GB for the three-checkpoint download; that is not
resident RAM including PyTorch, activations and caches. Its macOS Intel/Radeon
measurements report 121-146 ms for four short questions on MPS and roughly
13 seconds of first-call Metal compilation. These are not Apple Silicon
laptop or Moguri end-to-end measurements, nor does the advertised 33 ms T4
figure predict them. The specialist's reported 0.766 accuracy versus Jev's
published 0.727 is not a controlled head-to-head: upstream states that it had
no TypeSafe API access and prompts/sample sizes differ. Neither those four
workflows nor a confidence threshold qualifies coding-tool decisions. [LY1], [LY7]

**Qualification and implementation impact.** First run the documented Phase 0
prerequisites and add a separately recorded Laya adapter spike. Generated
fixtures must cover exact named alternatives/legends and confidence semantics,
input/head truncation, Unicode/rounding, alias/revision drift, auth/readiness,
oversized/malformed replies and busy/error responses. Prove concurrent
all-role input-only admission under finite token/USD policy, unknown/late
usage, cancellation failure, actual controller loss/restart, source/report
retention, human intervention and revoked delegation without call/effect
replay. A separately provisioned real-weight run must measure cold/warm
latency, peak RSS, actual device, full supported input sizes and held-out
false-allow/abstention rates; transport fixtures alone cannot qualify quality.
No such Laya qualification is claimed here.

Reuse Node fetch/abort/HTTP (MIT), TypeBox (MIT), existing owned decision
reports, authorizer and append-only all-role ledger, not another agent loop
or client-specific Python binding. An implementation needs a versioned
decision-provider configuration/capability contract, endpoint and secret
references, non-generative bounds/accounting and retained exact inference
provenance. Durable additions require migrations, protocol compatibility,
packed SDK and restart-recovery coverage; old Jev/bounded-model settings
remain intact and defaults stay off. CLI/TUI/desktop must share SDK readiness,
selection, errors, actual actors/usage and stop behavior. This evaluation
changes no dependency, schema, event, API or executable behavior.

## D13. Remote SSH execution

*(Since [D60](#d60-autonomy-and-remote-host-labels-ssh) this Env is shown as
Remote host and `/remote` is `/ssh`; the stored value stays `Remote`.)*

**Decision.** Include a user-configured **Remote** env in the first release. It runs the agent task, tools, and all router/solver/critic/decision model calls on the SSH machine. The user's local Moguri service still owns durable state and the client API; the remote worker reports through a versioned, run-scoped protocol inside SSH.

**Rules.**

- Use an explicitly selected reachable host and approved workspace. Verify host keys, authenticate with the user's SSH agent or secret-backed identity, and check worker/runtime/platform compatibility. Do not disable host-key verification, forward an agent implicitly, copy private SSH keys into the worker, or automatically provision a cloud machine.
- Model access must work from the remote machine using its approved provider setup or explicit scoped credential delivery. A remote localhost endpoint means the remote host; reaching a model server on the user's local machine needs an approved tunnel. Do not silently relocate inference to the local controller.
- Scope remote workspace, files, environment, and credential access. Local attachments are approved snapshots to transfer, not permission to mount the user's home directory or synchronize the secret store. Repository/worktree identity includes the host and remote path; do not substitute a same-named local directory.
- Supervise remote processes and track request/run identities, replay positions, late usage, and cancellation acknowledgements. An SSH disconnect or CLI exit alone proves neither task completion nor process-tree termination. Reconnect without replaying side effects, starting duplicate workers, or falling back to Local; surface unknown/partial outcomes and remote survivors explicitly.
- Remote satisfies an allowed-env policy that permits Sandbox or Remote. State plainly that SSH secures transport and moves execution off the local machine, but does not itself isolate the worker from other data or processes on the remote host. Only a real SendBox runtime may be labeled SendBox-protected.
- Reuse the same permissions, autonomy levels, budgets, Git gates, event schemas, and cancellation tree. Remote work does not introduce a remote scheduler or second durable authority. Broader managed cloud provisioning and hosted orchestration remain deferred.

**Composer/default contract.** Follow the implementation specification's Env/Model/Autonomy level/Budget controls, typed attachment triggers, and global/profile/repo/project/session precedence. Factory values are Local, model unset until a generative provider login or local-model configuration, Manual, and Unlimited. Default changes do not rewrite a running turn or override policy.

**Executable read boundary.** Protocol 17 adds shared read-only Files, Changes
and Plan views through the pinned SSH worker, never the attached Local folder.
Root/env/peer/policy are rechecked after awaiting the bounded read. Git hooks,
filters and protected/denied paths stay suppressed; cancellation/close stops
owned queries. CLI/TUI return Remote plan text, not a Local file action. The
updated inspector can verify authenticated protocol-16 receipts but cannot
attach or resume that legacy worker. This does not qualify Remote consoles,
MCP/memory execution, direct plan saves or native Sandbox.

## Phase 0 validation spikes

Each spike records a pass or fail result and its measurements under `docs/`.

1. **Providers.** `pi-ai` with GitHub Copilot sign-in and streaming, `ds4-server` streaming with tool calls, and cancellation of in-flight requests.
2. **Supervisor.** Start a PTY with a nested process tree on macOS and Linux, stop it, and report survivors. Decide behavior across service restarts.
3. **Event store.** Single-writer SQLite append latency, a crash during a write, and projection rebuilds.
4. **Desktop.** An Electron shell attaching to the service. Measure cold start, idle memory and scrolling through a long timeline.
5. **TUI.** OpenTUI with React on Node.js 26 rendering a streaming timeline.
6. **Native addon.** File search and Git status on a large generated repository, compared with a Node.js baseline.
7. **Packaging.** A signed and notarized macOS app containing the Node.js runtime, the service, the native addon and the supervisor, and a Linux CLI installation.
8. **Native SendBox.** Run the Moguri worker as a custom guest executable on supported macOS and Linux hosts; prove bidirectional control, terminal transport, scoped Copilot and host-side ds4 connectivity, MCP containment, cancellation, guest loss, and restart reconciliation. Exercise Local defaults, per-session selection, allowed-env policy, already-running-turn completion, and the absence of Local fallback.
9. **kupo.** Exercise all three patterns with generated local/hosted tasks against a fixed-model baseline. Measure verified quality, complete cost, latency, and cancellation; test ineligible routes, missing critics, unsafe fallbacks, conflicting candidate patches, budget wind-down and authorized/denied/failed checkpoint commits, and restart without duplicate side effects. Do not claim HydraFusion's benchmark results as Moguri's.
10. **System One and approvals.** Verify Jev's real typed request/response contract and a pluggable alternative using generated fixtures. Cover Manual defaults, Guided confirmation, bounded Autopilot and Autopilot Max with both fixed and kupo models, confidence versus probability, malformed output, missing facts, prompt injection, revoked grants, concurrent human intervention, rate limits, outages, and SendBox/budget enforcement.
11. **Remote SSH.** Prove remote worker and model execution, host verification, scoped credentials/workspaces, attachment transfer, local-model reachability, reconnect/replay, cancellation across a lost connection, and truthful late outcomes without Local fallback or duplicate execution.
12. **Composer and defaults.** Exercise all attachment triggers and clipboard capability states; provider discovery and the no-model setup state; Local/Manual/Unlimited defaults and repo/project overrides; invalid inherited values; concurrent token/USD reservations, telemetry gaps, and session restart without resetting usage.

## D14. One importable SDK and user-controlled capability platform

**Decision, 2026-10-18.** The `moguri` package exposes browser-safe SDK and React
entrypoints plus a Node entrypoint for service discovery/embedding and the CLI.
Both TUI and desktop import that SDK. SDK capabilities own API access and domain
semantics; Electron adds only native affordances and presentation. Protocol 2
and transactional database migration 2 extend existing state without reset.
The [SDK platform contract](sdk-platform.md) records validation and gates.
The [settings platform contract](settings-platform.md) extends this boundary
with searchable grouped settings, profile-wide left navigation and reviewed
native preferences. Desktop-only affordances do not become a second authority.

User-viewable/editable system instructions have shared defaults and reset.
Deterministic permissions cannot be weakened through prompt text. Repository
vector/import-symbol graph indexes are local derived data and explicit opt-in.
Standard skills, approved evolution proposals, scripts, optional read-only
subagents, plugin manifests and the native MCP gateway extend the same policy,
ledger and cancellation tree. Later unattended/self-modifying modes are not
silently enabled.

Dark is the desktop factory theme. Local dictation uses pinned native
NeMo-Speech.cpp and a user-downloaded Nemotron 3.5 GGUF, with NVIDIA's documented
locale tiers shown accurately. No cloud ASR fallback or implicit model download
is allowed. Protocol 107 also lets a profile trust an existing streaming model
file after a read-only review locks its SHA-256: NeMo-Speech streaming GGUF on
the same runtime, or transcribe.cpp 0.4.2 (MIT) streaming GGUF through a pinned
library archive driven by `node:ffi` in an isolated host process. Non-streaming
models such as Whisper are rejected, a changed digest needs a new review, and
external files are never deleted. SendBox remains unavailable until its real transport and guest
prerequisites pass; configuration alone is not proof of containment.

## D15. Shared cache and local project workflow

**Decision, 2026-10-19.** The user-requested
[workspace slice](workspace-platform.md) adds shared content-addressed npm/pnpm
archives, script-free managed installs, local feature/bug/misc boards and
read-only PR/optional Linear integrations through the same SDK.
Protocol/database migration 3 preserves previous state and rejects incompatible
clients. These are explicit bounded additions, not permission to activate
unattended self-modification or the remaining deferred roadmap.

Package/version identity includes SHA-512 and the exact manifest/lock plan.
Advisory checks happen before artifact download/reuse; unknown is not clean.
Project scripts/hooks/configuration are not evaluated during managed installs.
No package gets a malware-free guarantee and no lifecycle code runs on the host
as a fake SendBox substitute. Only qualified adapters are offered; workspace,
private-registry and further ecosystem support were initial explicit limits.
The separately owner-requested protocol-41
[scoped adapters](dependency-cache-scopes.md) extend those formats without
removing integrity, fresh-advisory, credential/resource or lifecycle gates.

Tickets are local and independent of sessions, with revisioned configurable
phases and no assignee. A verified merged PR can advance phase under the
board's read-only observation policy. Linear starts off and imports only
explicit pages using a scoped user key; local issues are never auto-exported.
Those original observation/import paths do not start CI, merge, push or grant
permissions. D27 adds separately reviewed user workflows, not automatic export
or a mutation hidden inside an observation.

CI is restricted to pushes to `main`. Feature/PR checks are performed locally.
The [metadata-only OTLP contract](otlp-export.md) is a bounded D14 extension:
explicit profile-owned opt-in exports existing committed execution/accounting
records through pinned Apache-2.0 OpenTelemetry codecs. It adds no accounting
authority, automatic instrumentation, hosted destination or payload capture.
Its generated Node26/pi-ai primitive qualification precedes integration.
The explicit 30-minute job timeout has been removed. Omitting
`timeout-minutes` uses GitHub's documented 360-minute default, subject to the
six-hour GitHub-hosted job execution limit, not unlimited execution.
Process, provider, HTTP, VM and user-facing CI-watch deadlines remain separate.
Sources: [workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idtimeout-minutes)
and [Actions limits](https://docs.github.com/en/actions/reference/limits).

The [protocol-91 repository-management slice](repository-management.md)
extends the existing Local clone/reviewed Git authority with retained URL-list
batches and actual-user shared-config remote changes. Node/Git, SDK clients,
independent retention and all earlier execution/release boundaries remain
unchanged. No additional repository engine, account authentication or
client-owned import queue is introduced.

## D16. Session workspace, Ghostty and retention

**Decision.** Use maintained `ghostty-web` 0.4.0 (MIT) with Ghostty's actual
WASM VT core and its supplied renderer. Node-PTY remains only the owned
transport. No homemade VT renderer or xterm.js substitution. The generated
[session workspace spike](session-workspace.md) qualifies self-hosted WASM
under sandboxed Electron and strict CSP before feature work.

Cmd/Ctrl+Enter creates a held prompt without starting work. One SDK slash
catalogue drives desktop and TUI; native panel actions are thin bindings.
Read-only mode is enforced at declaration, authorization and execution, not by
prompt text. User-created side/subsessions are distinct from opt-in model
subagents. Agent writers serialize; question-only work may run in parallel.

Protocol/database migration 4 retains immutable event identities and sequences,
using independent encrypted profile/project/session payload compartments.
Deleting a session removes its payload keys, not project-owned artifacts or
external PRs. Production keys use an explicit OS-keychain master; tests inject
generated keys. Missing/corrupt keys fail closed. This is operational retention,
not forensic erasure or deletion of backups.

User consoles have ephemeral input/output and never enter durable command
receipts or model context. Restart never relaunches or replays them. Unconfirmed
ownership requires inspection. Project default files are published only after
an explicit user action, on a non-protected branch, preserving the current
checkout/index. Failed or interrupted publication is partial, not successful.
Repo MCP imports bind the exact reviewed digest and start disabled. Porto is
read-only inventory access, not daemon/process control.

The isolated browser uses Electron's existing `WebContentsView`, with optional
user-enabled [Local agent control](agent-browser.md) through maintained Chromium
accessibility/input APIs and the existing exact-approval MCP gateway. No
personal browser, debug port, new browser runtime or Stainless release is
required. The top switch defaults off and revokes pending control immediately.
The separate optional Stainless integration is [D39](#d39-moguri-owned-stainless-automation);
this does not qualify Sandbox or Remote browser transports or the wider release gates.
CI remains main-push-only.

## D17. Compact composer and model settings

**Decision.** The user-requested [composer/model contract](model-controls.md)
uses one icon toolbar with native lightweight popovers. Cmd/Ctrl visibly
switches Send to a held-queue clock. Default-unlimited usage stays behind the
infinity icon; unknown usage and dollar values are not fabricated.

Working context is an explicitly configured limit within the model's fixed
maximum, with labeled estimates and the maintained provider library's output
headroom. Oversized requests fail without dropping history or adding a paid
call. Thinking settings expose only the actual transport's qualified values:
the generated spike proves OpenAI Responses/Anthropic forwarding and detects
Copilot Gemini's explicitly ignored effort knob. No silent clamping/fallback.
Model options and context preview are SDK operations, not client-only state.

Protocol/database migration 5 preserves existing encrypted state and event
identity, while permitting optional typed model settings and per-step sizing/
effort provenance. The original mascot gains a small red pom-pom using online
trait references, not embedded/copied artwork. Existing protection, budget
qualification and model-provider boundaries are unchanged.

## D18. OAuth and reviewed metachat

**Decision.** The [engagement contract](engagement.md) adds true nullable project
scope, not a synthetic project. The explicit protocol-72
[Home amendment](project-free-execution.md) gives ordinary project-free Local
chats a captured canonical Home/device/inode for approved file/command tools,
matching their existing user-console default. It grants no permissions,
repository identity, indexing, project publication or non-Local fallback.
Model-only chats stay parallel; actual Home writers retain independent
profile/root ownership through failed cleanup, source deletion and restart.
Private roles stay root-less/tool-less. All clients consume the same typed SDK.

Reuse the official MIT-licensed MCP SDK for OAuth discovery, registration,
S256 PKCE and resource-bound exchange/refresh. Owned loopback callbacks require
exact state and one exchange. Secrets stay in the explicit keychain backend;
new grants are unusable until a durable connected event confirms them.
Cancellation settles or explicitly reports uncertain credential cleanup.
No model starts login and no authorization opens without a user action.

Suggestions preview bounded prior user prompts locally. Project-free scope
excludes project chats unless the user explicitly reviews an all-project
preview. Analysis is an ordinary accounted/cancellable model turn in a settings
chat. The model may read non-secret settings or propose an exact change, never
apply, authenticate or grant permissions. Human decisions bind content/base
digests, revisions, evidence and risk; skills install disabled and instruction
writes remain local.

Question/bell/done attention is derived in the same SQLite transaction as the
underlying state. Question detection is a nonblocking heuristic, not a human
answer. Desktop banners are opt-in, generic by default and not replayed on
startup; TUI and GUI share read acknowledgements without resolving work.
Protocol/database migration 6 preserves earlier encrypted history and grants.

## D19. Local model registry, resolved controls and typed context

**Decision.** Reuse maintained pi-ai's OpenAI-compatible adapter for explicitly
configured local endpoints. Never scan hosts, download weights or silently
replace a failed selection. Canonical model/provider identity and actual API
model ID are distinct, and Copilot account readiness remains independent.
Resource-bound keys use the explicit secret backend; untrusted provider echo is
redacted before public persistence, including split stream chunks.

Resolve complete new-session controls once from factory, global,
Default-profile, project and explicit session layers, retaining source/revision
provenance. This is not yet multiple isolated profiles, and preferences never
widen hard policy or rewrite active sessions.

Reuse Sharp (Apache-2.0; bundled libvips LGPL-2.1-or-later) for local bounded,
metadata-stripped image normalization. Reuse existing nested-ignore and exact
GitHub read helpers for reviewed folder/reference snapshots. Images and
snapshots use the existing encrypted destination-session grants; unsupported
image models preserve the full draft/queue instead of dropping or captioning
content. Shared SDK inputs power CLI, TUI and desktop, with no fake terminal
clipboard support.

Protocol/database migration 7 preserves old event identities, defaults,
ciphertext grants and recovery behavior. The [runtime contract](runtime-foundation.md)
records actual provider and failing native qualification; the [input contract](context-inputs.md)
records limits, consent, generated decoder measurements and restart boundaries.
SendBox remains unavailable until a genuinely qualified worker/model/tool
transport exists; a test-signed guest is not a production attested release.

## D20. Owned SSH worker bridge and late receipts

**Decision.** Use system OpenSSH (BSD) with one explicit pinned host identity,
user-selected local private identity, private remote state path and exact
installed worker build. Never disable host verification, forward an agent,
infer a workspace from its local name or silently tunnel localhost. Remote
models and tools run there; the local controller remains authoritative.

An owned Node supervisor forks the existing worker over real IPC and carries
bounded, versioned control frames over SSH. Transport keys live in the explicit
local secret backend and remote supervisor memory; private replay frames are
encrypted and credential-bearing controller replies are never journaled.
Durable local frame receipts bind sequence/digest to primary events atomically.
Reconnect/restart inspects an existing run, never creates another or replays a
side effect. Late usage can improve unknown accounting but cannot turn a
partial turn into successful work.

Model declarations are env-scoped. Remote-local discovery and inference
originate on the SSH host; Copilot forwarding is an explicit short-lived grant
and its model metadata is rechecked remotely. Project-free chats keep null
roots. Changed host keys, targets, workspaces, permissions and approvals fail
closed. Additional transports are qualified separately, never locally
substituted: protocol 17 adds read-only files/Git/plan, protocol 20 exact
provider-free plan saves, and protocol 24 [reviewed Remote MCP](remote-mcp.md)
with independent peer/resource access grants and no refresh forwarding.
Protocol 25 adds [owned Remote user consoles](remote-user-consoles.md)
through a separate pinned, bounded carrier with explicit env/peer/root
identity and the same SDK/client lifecycle. Qualified protocol 27 adds
[repository memory](remote-repository-memory.md) with actual-host bounded
source capture/freshness and atomic typed control-plane derived caches.
Session SDK/clients/model/MCP bind the same peer/root; legacy project APIs
remain explicitly Local. Optional memory is still off, its output untrusted,
and no protected transport falls back to Local.

Protocol/database migration 8 preserves prior inputs, settings and event/grant
identities. Actual generated macOS SSH, worker/file/model operations, image
transfer, lost-completion accounting and SIGKILL recovery qualify the core
path. This is not Linux release qualification, live Copilot entitlement or
detached-descendant containment. The [transport contract](execution-transports.md)
records measurements, ownership and remaining limits. Native SendBox still
requires the separately rebuilt/qualified guest and genuine worker transport.

## D21. Managed Local worktrees and root-scoped leases

**Decision.** Use the user's Git executable (GPL-2.0) and existing Node/SDK/store
without a second workspace database or new library. Unlike explicit Git
publication, automated worktree setup never executes repository hooks, filters,
fsmonitor helpers or submodule fetches. It creates a named non-protected branch
from a resolved local base; no implicit fetch, checkout switch, push or deletion.

Protocol101 makes an owned worktree the default for new single-project Local
Git tasks, atomically retaining its session binding with creation intent.
Explicit checkout preferences and existing roots remain unchanged. Unqualified
multi-repository automatic worktrees fail rather than editing original Git
checkouts. Code-change guidance targets a draft PR unless the actual user opts
out or the task makes no repository changes; it grants no GitHub permission.
The [repository workflow contract](repository-workflow-defaults.md) also keeps
actual-user script trust separate from model advice and normal execution
approval. New/generated/package scripts do not inherit that exact baseline.

Record exact private owned path, directory identity, common Git directory,
branch/base, change-set association and job intent before effects. Every
filesystem surface shares this binding, including memory/cache/MCP and terminal
cwd. Writers serialize per actual root and a failed worktree does not quarantine
unrelated branches. A changed/missing root fails closed, never becomes the base.

Removal requires clean, idle, unbound owned state, retains the branch/artifacts
and never force-deletes partial work. Restart marks unfinished intent partial;
explicit reconciliation checks the filesystem without replaying Git.
Session retention does not delete a worktree. Project relocation/removal blocks
while roots remain. Discovery reads registrations without adopting them.
Protocol/database migration 9 preserves older events, keys, grants, IDs and
defaults. [The contract](managed-workspaces.md) records the measured primitive,
Local slice and remaining Remote/Sandbox/orchestration boundaries.

## D22. Independent artifact keys and canonical provenance

**Decision.** Reuse Node AES-GCM, the explicit keychain and append-only SQLite
authority. Give each typed text document its own key and revision history,
separate from its source conversation. Plan, decision, answer, research note
and report are real classes, not headings in a session transcript.

Migration 10 transactionally rekeys legacy plans while preserving event
plaintext, IDs/sequences, receipts and content digests. Source promotion binds
the canonical event/text and actual user/model/tool actor; file authorship is
unknown, and manual entry is not proof of human authorship. User edits do not
relabel model text or grant instructions/permissions.

Project removal reviews an exact set/digest and explicitly retains to profile,
exports then deletes, or deletes artifact grants. Client exports use an explicit
save action and a new private file, never silent overwrite or repository
publication. Restart, concurrency, shared-content grants and rollback are
generated acceptance. Structured questions, repository materialization/local
commits and work-item/folder organization are separate slices in D23/D24.

## D23. Structured questions and actual-answer authority

**Decision.** Reuse the worker's real tool/delegation path and shared durable
composer. A typed model clarification is untrusted task context, not permission
to execute its contents. Routing respects explicit tool denials but does not
ask the user for redundant permission to ask a question.

Only an actual owning-turn/revision-bound user endpoint records actor `user`.
Choices do not consume unrelated draft text; freeform answers may atomically
consume the exact saved draft while preserving attachments. Cmd/Ctrl+Enter
still holds queued intent. Stop/restart cancels the wait without inventing an
answer or blocking cancellation behind a human response.

Migration 11 preserves prior state and adds source events plus explicit
answer-retention settings, on by default as requested. Answer, independently
keyed artifact/source actors, optional draft clearing and receipt commit
together. Models and delegated decision providers cannot reuse this endpoint
or promote automated answers into user-only Core memory. Their own evaluated
policy/call path remains a separate capability.

## D24. Reviewed repository artifact copies and associations

**Decision.** Reuse Node filesystem/crypto and system Git's independent-index
publication path. Folders and same-project work items are revisioned artifact
associations, never filesystem authority. Migration 12 projects missing legacy
associations as null without rewriting history; project retain clears the
removed work-item link.

Explicit Local previews bind source/history, canonical directory identity,
policy and optional new local branch/base. The owned job/receipt precede
effects. Copy an exact new private history bundle under `artifacts/`, without
overwrites or symlink aliases. Optional commit creates only a reviewed new
non-protected local branch; no checkout, push, signing or hook/filter execution,
and no changes to the real index or unrelated edits.

Partial/cancelled/interrupted effects preserve documents and quarantine the
root, never replay. Project removal revalidates a completed job, exact source
set, actual bytes and requested local commit before forgetting grants.
Independent exports, repository copies and automated answers never become
instructions or user-only memory. Remote/Sandbox publication remains
unavailable until its own qualified transport exists.

## D25. Cumulative reservations and explicit estimated admission

**Decision.** Reuse maintained pi-ai metering and SQLite events; never treat
adapter default cost zero as reported pricing. The generated
[metering prerequisite](budgets.md) proves cache totals and actual output-limit
forwarding before feature work.

Migration 13 preserves source history and imports legacy usage once by actual
step. Model-created children charge their owner; solver/side/subagent and future
routing/decision roles share admission. Persist the profile-owned reservation
with model start before dispatch. Provider reports settle once; unknown/lost
completion keeps capacity through source deletion, stop and restart. Late SSH
usage never rewrites a partial turn as successful.

Only explicit estimate-based finite controls are offered. USD needs fresh,
dated model-specific approved estimates; unbounded/unpriced history blocks
affected units. Separate hard profile policy is not a preference and cannot
be lifted by factory/default reset. Reported overages and output-bound
violations remain visible, never hidden by increasing a cap or refund.

SDK/CLI/TUI/desktop share cumulative status, policy and role/provider/model
dashboard. Budget exhaustion retains a deterministic checkpoint without an
extra model call or claimed commit. Exact bills, routed kupo wind-down,
approved committed checkpoints and broader repository/visibility metadata
remain separate qualification.

## D26. Immutable profiles over one root authority

**Decision.** Reuse Node/React/TypeBox (MIT), SQLite (public domain), the
existing AES-GCM compartments and explicit keychain backend. No new library,
provider loop or per-client database is introduced. Follow the
[profile contract](profiles.md).

Migration 14 preserves Default IDs, receipt results, ciphertexts, wrapped keys,
directories and credential names. New UUID profiles have owned private resource
markers and explicit creating/ready/partial state. Restart never replays setup;
retry/stop is an actual user action. Profiles cannot copy or merge accounts.

Every store/controller/client is scoped; a client property cannot be rebound
even by JavaScript assignment. A switch flushes old editors before constructing
the new client, blocks unsaved forms/dialogs/dictation and never moves owned work.
Native notifications and preview partitions bind profile plus session identity.
Shared verified public archives/official weights may deduplicate, while mutable
installs, captures, grants, memory/style/indexes and task content stay private.

Global environment policy and its per-profile replicas commit atomically,
preserving only actual running Local turn exceptions. Revision checks happen
after asynchronous initialization. Global estimated caps aggregate profile-owned
reservations; deletion/reset/switching cannot refund them. Content-free sequence
invalidation updates available capacity without exposing foreign model events.
Global startup preferences are shared intentionally, with a separate explicit
revisioned reset; profile resets preserve shared values and hard policy.
Remote writer identity uses the execution's captured pinned SSH key and
canonical root, not a profile's Local mapping or target alias. Existing
execution/quarantine events enforce that identity across restart without
rewriting durable payloads. Effective mode/acquisition, not a requested
read-only label, determines when the common writer lease is released.

## D27. Reviewed platform workflows and whole-session boundary

**Decision, 2026-10-22.** The owner requested the
[platform workflow extension](platform-workflows.md) through the same
control plane, SDK, CLI/TUI and desktop. It is a source extension, not a
declaration that the first milestone or unrelated deferred work is complete.

Sky has an exact turn/session lifetime; Terra is project/work-item scoped;
Glacier is independently retained and explicitly promoted profile-wide
compressed knowledge. Tiered model-context injection is separately off by
default. Per-note compartment expiry does not erase independently promoted
copies, retain source text in tombstones, or replay original creation commands.

Lifecycle hooks use the existing worker/tool path with exact user-authored
commands, bounded start/end triggers and actual approvals. They cannot create
model reservations before permission, run in tool-less/read-only roles, become
model context, or grant permissions. Reviewed installation, enabling and
execution remain distinct. Versions and complete bundle rollback are retained.

The selected marketplace is **repository-backed**, with reviewed exact Git
objects and inline compatible manifests. No hosted account, package installer,
mutable checkout, credential discovery or arbitrary plugin entrypoint is added.
Git/GitHub and Linear writes retain independent original user intent/results;
remote version checks and explicit protected-action confirmations do not claim
stronger external atomicity than the API actually supplies. Interrupted writes
are partial and never replayed.

Cache scope is npm/pnpm private registries/workspaces plus Python, Rust/Cargo
and Go. C# stays deferred. Native managers do not authorize host build scripts,
source distributions, toolchain downloads, ambient credentials or cross-profile
private-byte reuse.

The owner explicitly chose **qualified SendBox for guaranteed descendant
containment**. Native Local/SSH process groups remain limited for arbitrary
setsid/double-fork/reparenting. Global Sandbox-only policy blocks new native
turns without switching their Env or relabeling grandfathered Local work.
Only verification of the exact owned VM's absence establishes the complete
process boundary; it does not establish successful filesystem rollback,
permission or prompt-injection resistance. No unsupported macOS fork tracker,
privileged helper, PID inference or unrelated workload is substituted.

## D34. Session controls and owned interactive tools

**Decision, 2026-11-02.** Follow the
[session-control and tool contract](session-controls-and-tools.md) from genuine
merged protocol 86. Reuse the existing store, scoped SDK, worker, context,
GitHub/browser and native speech primitives. There is no new agent loop,
language-server framework, general-purpose scheduler or native OS controller.

TypeScript **7.0.2** moves from development-only to the runtime dependency
closure. Its pinned Apache-2.0 native async semantic API supplies real JS/TS
definitions/references through a closed, bounded virtual filesystem.
Playwright-core **1.64.1**, Apache-2.0, supplies bounded newly owned
Electron/Chromium batches without implicit browser downloads. Its normal
Local executor is separate from restricted document/data parsers and is not
SendBox containment. Restricted/read-only and non-Local app launches stay
blocked. Changed native/worker bytes require fresh qualification, never
earlier protocol-86 receipts.

Five independent protocol-87 markers commit atomically. Actual wait intents
fence current-turn and queued-command completions; retries, unknown results,
source changes and future tasks cannot release them. Navigation/bulk
attachment grants no new execution authority, and independent artifacts and
unknown budget capacity survive conversation deletion. Verified multiple PR
associations never move first-association candidate cleanup provenance.
CI/watch/reviews bind the original account/repository/head independently of
GitHub writes.

Voice enable/disable owns only the single pinned managed model. The factory
Ctrl+Space shortcut remains held push-to-talk; the microphone button remains
click-record/click-confirm. Protocol 88 adds `voice_shortcut_schema` and an
explicit optional `voice.shortcutMode` independent of the retained obsolete
button boolean. Absence means held, never inferred toggle; migration preserves
original values and ciphertext. Input-free warm-up
is not microphone access, and focused-composer standby has separate visible
consent and exact teardown. Native HTML uses its own opaque isolated renderer
without Moguri/Node/filesystem/network access. Genuine screenshot bytes are
retained under their original user/model tool actor and delivered in chat,
not implicitly promoted to model image context.

## D36. External agent harnesses (Claude Agent, Codex Agent)

**Decision, 2026-11-16.** Follow the [agent harness contract](agent-harnesses.md),
modelled on how T3 Code (MIT) drives Claude Code and Codex. A harness session runs
the user's own installed agent with the user's own sign-in: unmodified Claude Code
(Claude Agent) or the Codex CLI through `codex app-server` (Codex Agent). The
harness owns its model calls and tool execution; Moguri owns the session, event
history, an exact decision for every tool call it is asked about, stop records and
the Local root. D05's Moguri-owned loop is unchanged for every other model, and D05
does not make either harness a Moguri provider: no Kupo role, helper role or direct
model call can use it.

Anthropic's `@anthropic-ai/claude-agent-sdk` 0.3.358 (proprietary, Anthropic
Commercial Terms) is a pinned devDependency bundled into the Claude worker. Its
optional per-platform Claude binaries are overridden with an empty stub, so Moguri
never installs, runs or redistributes a bundled Claude Code. A `stream-json`
transport speaks the same control protocol without the SDK. Codex needs no
dependency: Moguri speaks the documented app-server JSONL protocol directly and
never installs Codex or brokers its tokens (T3's managed mode is not adopted).
Every harness runs in a Moguri-owned process group.

Harnesses are off by default and limited to Local, Unlimited, ordinary single-root
text chats, and Manual, Guided or Autopilot. Moguri cannot enforce finite budgets
because it cannot reserve before the harness's own model calls. Codex Agent asks
with `approvalPolicy: "untrusted"`; anything Codex runs without asking is adopted
only as a policy-allowed read, otherwise recorded as unconfirmed, and Codex Agent
is blocked under a default-deny policy. Migration 108 adds
`claude_agent_harness_schema` and four `agent.*` events; claude.ai login, finite
caps, Sandbox/Remote, steering and remembered harness tool grants remain
unavailable.

## D37. Hosted provider accounts and generic endpoint headers

**Decision, 2026-11-16.** Follow the [hosted provider contract](hosted-providers.md).
OpenRouter (API key or key-minting sign-in), the Anthropic API (API key only), the
OpenAI API (API key) and a ChatGPT account (Sign in with ChatGPT, OpenAI's
documented flow for open-source, local apps) are named providers built on the
pinned `@earendil-works/pi-ai` 1.3.0 providers, OAuth flows and locked refresh. No
other runtime, gateway or proxy is added. Credentials live only in the profile
secret backend; settings keep only which providers are connected and the ChatGPT
host ID. OpenAI API keys and ChatGPT sign-in are separate providers so billing never
mixes. Claude.ai subscription sign-in is not offered, and Claude subscription tokens
are refused, per Anthropic's credential policy. Generic endpoints gain plain
headers, header-scoped keys and explicit-only models; credential-bearing header
names must use the secret backend. Hosted models run in the Local Env only.

## D38. Covering-array milestone regression

**Decision, 2026-11-16, signed off by the project owner on #69.** Future
milestone regression and qualification select cells with a deterministic,
checked-in covering array instead of the full Cartesian product of the seven
composer axes. The array covers every supported pair of axis values and every
supported Env x selection x budget, Env x selection x input and Env x selection
x effort tuple, and it contains the 15 Env x selection client journeys. Manual
Kupo effort is not a supported cell: one test per Env proves all 24 Kupo
selection x non-default effort refusals happen before any session, event,
reservation, request or worker. The focused contract tests (actor/cap
questions, exact arbitrary windows, mixed attachments, finite native critique,
oversized witnesses and the conditional/failure criteria) keep proving per-axis
behavior.

The [`docs/implementation.md`](https://github.com/moguri-dev/moguri/blob/main/docs/implementation.md#milestone-acceptance-criteria)
criterion requires every supported combination to use the same control-plane
authorization and events; it never required exhaustive per-cell execution. The
full product stays available as `npm run test:matrix`, with the native
whole-run and complete-group merge tooling, for explicit release qualification.
Milestone 1's 2026-11-15 acceptance used the full product and stays recorded as
such; covering-array reports are never relabeled as full-product qualification,
and earlier reports keep their original meaning. The method, sizes and measured
times are in the [combination matrix contract](milestone-combination-matrix.md#regression-method-covering-array).

This changes test selection and reporting only. No control semantics, approval
policy, budget accounting, dependency, durable event, schema or migration
changes.

## D39. Moguri-owned Stainless automation

**Decision, 2026-11-17, owner choice on #12.** Stainless publishes no MCP,
automation API or external URL scheme yet (mbianchidev/stainless#22). Rather
than wait, Moguri drives the user's installed Stainless itself: detection reads
only `Info.plist`; agents get a new headless instance with a disposable profile
through the existing owned `playwright` tool and normal approvals; previews hand
one URL to the exact bundle with `open -a` for Local sessions only. It is off by
default, tested only on exact listed builds, and other builds need a user-run
check. No new dependency (`playwright-core` is already pinned, Apache-2.0) and
Stainless itself is never bundled. Protocol/schema 111 adds a metadata marker
and an optional setting; no event type changes. Integrating a future Stainless
MCP was [#80](https://github.com/moguri-dev/moguri/issues/80), closed as not planned (D74). Contract and
evidence: [Stainless integration](stainless.md).

## D40. OWASP Agentic Skills Top 10 follow-up (#45)

**Decision, 2026-11-17, chosen by the project owner from concrete options.**
Against the unchanged OWASP AST revision `d6f7d7d`:

- **AST05/AST08:** a built-in, versioned, deterministic indicator scanner runs
  over complete skill and script sources (code and instruction layers) and is
  shown in reviews and to the model. Download-and-execute, run-time install and
  decode-and-execute findings stop a model's "safe" script verdict; only the
  actual user's force can run such a script, or the user may explicitly accept
  that risk with an off-by-default Settings / Scripts switch. No external
  malware scanner is integrated.
- **Trusted folders (#70):** auto-admission is refused only for invisible or
  bidirectional control characters; every other finding is disclosed.
- **AST02/AST07:** per-profile saved Ed25519 publisher keys plus permanent key
  and exact-version blocks. A public transparency log or external PKI is
  excluded.
- **AST06:** Local whole-descendant isolation is excluded; Local is host
  execution by design, Sandbox is the isolation boundary and the existing
  allowed-environments policy can require it. Remote reviewed scripts stay
  unsupported; Remote skill loading was added later the same day by
  [D42](#d42-remote-skill-packages-over-ssh).
- **AST01:** qualification uses generated models only; live-model resistance
  testing is excluded.

No new dependency is added. Protocol/schema 112 adds `skill.publisher_saved`,
`skill.trust_blocked`, the `saved-ed25519` publisher kind and
`settings.scriptReview`, with lineage checks. This is not OWASP certification.
The [category matrix](file-access.md#owasp-source-and-review-boundary) records
controls, evidence and the signed-off exclusions.

## D41. OTLP logs, credential headers and coverage (#23)

**Decision, 2026-11-17.** Extend the [metadata-only exporter](otlp-export.md)
rather than adopt OpenTelemetry auto-instrumentation: an opt-in log signal of
fixed-template outcome/correction records correlated with their spans, finite
`error.type` outcomes, a correction log instead of duplicate spans, and
credential headers whose values live only in the profile secret backend, bound
to the collector origin. Logs or headers need a fresh disclosure-2 review;
traces-and-metrics configurations keep disclosure 1 and their protocol-97 shape. SSH
peers and Sandbox guests are not instrumented: their accepted outcomes are
exported from control-plane records, and in-process propagation stays an
explicit coverage gap. `@opentelemetry/sdk-logs` 3.1.0 (Apache-2.0, already a
transitive dependency) is pinned directly for its log record type. Telemetry
stays off by default, never becomes a second ledger and grants no authority.

## D42. Remote skill packages over SSH

**Decision, 2026-11-17, requested by the project owner and chosen from concrete
options.** Remote sessions can load skills on demand; Local skill sources are
the user's trusted input. Admission is unchanged: enabled folders and imported
skills auto-admit read-only, HTTPS archives and skills with hidden or
bidirectional control characters need explicit review, and blocks/revocation
apply as in Local. A Remote grant binds the pinned SSH peer, the project's
explicit canonical remote workspace and its root lease, never a Local root.

The complete skill text enters the agent's context as in Local. On first use
the complete admitted text package, including bundled scripts, is copied over
the existing authenticated bridge into `<state>/skills/<artifact SHA-256>/` on
the SSH host, verified per file and atomically published. Those exact files run
only through ordinary `run_command` approval: the unreviewed-script guard
exempts their exact paths while the grant is active, and the service re-proves
(or restores) the package before each such command. A failed copy is disclosed
in the load; nothing falls back to the controller. SSH remains host execution,
not isolation; Remote `review_script`/`run_script` and Sandbox skill transport
stay unsupported. No new dependency or durable event is added. Contract:
[Remote skill packages](skills-and-rewind.md#remote-skill-packages-protocol-112).

## D43. Steer-backgrounded commands

**Decision, 2026-11-17, requested by the project owner and chosen from concrete
options.** While the agent waits on a running `run_command`, a user steer no
longer waits for the command. The worker returns "Read interrupted by user
steering; shell continues in background." as the call's result, the remaining
calls of that response are not run, and the steer applies. The process keeps
its original timeout and owner. Its actual result is retained as
`tool.background_completed` and given to the agent as a service notice at its
next step. If the agent finishes first, the turn waits for the command (the
owner's choice over stopping it or letting it outlive the turn), then lets the
agent respond. Stop and failures still stop it. No dependency is added; schema
112 adds the event and a lineage marker. Contract:
[steering while a command runs](session-interactions.md#steering-while-a-command-runs-protocol-112).

## D44. Confirm before stopping running sessions

**Decision, 2026-11-17, requested by the project owner.** Desktop, TUI and CLI
always ask before archiving or deleting a running session, even when the user
turned off archive/delete confirmations ("don't ask again"). Running means an
active turn (including one waiting for an approval or answer) or a running owned
job anywhere in the affected tree; bulk actions and project removal follow the
same rule. The service is the backstop: `session.archive`, `session.delete`,
`sessions.bulk` and `project.remove` refuse with `session_running` unless the
client sends `confirmRunning: true` after showing the warning. Automatic
retention already never archives running sessions. No durable event or schema
change. Contract:
[running-session confirmation](session-interactions.md#running-session-confirmation-protocol-112).

## D45. Pull request follow-up actions

**Decision, 2026-11-17, requested by the project owner and chosen from concrete
options.** Code Change shows Address code review, Fix merge conflicts and Fix
CI for the session's linked PR, enabled only when they apply (the owner chose
status gating over always-on buttons or new child sessions). A fresh bounded
read of the PR, its reviews, head checks, GitHub mergeability and the checkout
branch decides; nothing is retained. A click queues the `address-review`,
`fix-conflicts` or `fix-ci` workflow preset in this chat, so every push or
reply stays an ordinary approved tool call. Local sessions only. No dependency
is added; schema 112 keeps the new workflow kinds out of older lineages.
Contract: [pull request follow-up actions](session-github-workflows.md#pull-request-follow-up-actions-protocol-112).

## D46. Clean pushed worktrees when archiving

**Decision, 2026-11-17, requested by the project owner and chosen from concrete
options.** Archiving a session removes its Moguri-created worktree and deletes
that worktree's local branch, but only when the worktree is clean (no
uncommitted or untracked files, and no ignored files beyond rebuildable
dependency, build and cache output), the branch still points at the worktree's
head, and that head is already on a remote-tracking branch. Otherwise both are
kept and the reason is recorded on the worktree. This replaces the earlier rule
that archive never touches a workspace or branch. It is a Retention setting,
`retention.archiveBranchCleanup`, on by default (absent means on), so branch
deletion stays an explicit user action under a user policy. Restoring the
session recreates the worktree from the recorded head and remote branch (the
owner's choice over a fresh base-branch worktree or a read-only session); a
different local branch with the same name blocks the restore instead of being
replaced. Deletion is an exact compare-and-delete (`git update-ref -d` with the
recorded head), and a worktree that `git worktree remove` refuses stays ready.
Sessions without a Moguri worktree (checkout or folder sessions) are untouched.
Schema 112 keeps the new worktree fields and setting out of older lineages.
Contract: [archive cleanup](managed-workspaces.md#archive-cleanup-and-restore-protocol-112).

## D47. Moguri virtual disk for session worktrees

**Decision, 2026-11-17, requested by the project owner and chosen from concrete
options.** An optional, user-sized APFS sparse disk image (macOS `hdiutil`,
system tool, no new dependency) holds new session worktrees, so session work
can't fill the Mac. The owner chose a real disk image over a Moguri-measured
folder budget, worktrees only (the encrypted store stays outside so Moguri can
always start and record what happened), and this pressure policy: below a free
space reserve (5% of the size, at least 512 MiB), Moguri first parks the oldest
archived worktrees that are clean and fully pushed (the D46 primitive), then
pauses work on the disk until free space returns above 125% of the reserve.
Paused means queued turns wait and running turns wait before their next model
call; Stop still works and nothing uncommitted or unpushed is removed. The disk
is global and root-owned, shared by every profile, and stays mounted across
service restarts so user terminals in its worktrees survive. Resizing needs no
running work on the disk; turning it off needs no worktrees on it. Existing
worktrees stay where they were created. Phase 0 measurements and the contract:
[virtual disk](virtual-disk.md).

## D48. Queued prompts look like sent prompts and edit in place

**Decision, 2026-11-18, requested by the project owner and chosen from concrete
options.** Desktop queued prompts render like sent prompts with a dashed
outline, at the bottom above the composer, and keep drag/Alt+Arrow reordering.
Hover or focus shows icon-only Copy, Send now and Delete; clicking a prompt
edits it in place with icon-only Attach, Cancel and Save. While editing, every
composer attachment source works (project files and folders, local files,
images, documents, GitHub, sessions); captures are staged in memory for that
prompt and saved only by Save, never into the draft and never sent. Send now
steers the prompt into the live solver turn (the owner's choice over stopping
the turn or moving it to the front); with no live turn it runs the prompt next:
released, moved to the front, resuming a paused chat. Commands, scheduled
prompts and workflow or delegated tasks can't steer. New
`queue.send-now`; `queue.edit` gains an optional complete `attachments` list;
attachment captures accept `queueItemId`. They emit only existing events, so no
schema change. Contract:
[queued prompt editing](session-workspace.md#queued-prompt-editing-and-send-now).

## D49. Skills and Artifacts workspace tabs

**Decision, 2026-11-19, requested by the project owner (#82).** Skills and
Artifacts join Automations in the left navigation. Skills has three sections:
installed skills with immediate On/Off switches, a marketplace whose
configurable repositories are the existing skill sources (installing re-reads
the exact bytes and creates a disabled skill in one project or every project),
and the agent's built-in toolsets plus custom scripts that users write or ask
the agent to write and then review and turn on. Settings / Skills keeps
import, admission and publisher trust. Suggestions detect repeated requests a
script tool could handle with a deterministic local phrase match; an optional
recurring automation (off by default; every 6, 12, 24 or 168 hours while
Moguri runs, no catch-up) raises one sessionless Inbox entry per suggested name.
Artifacts lists, per project, metadata of build outputs in the checkout and
session worktrees, agent-written files, chat images, links and retained
documents, each linked to its chat; the desktop's All projects scope combines
those per-project lists with project-free chats. Finder reveal re-verifies the exact listed
path and never opens or runs a file. Built-in tools are listed, not toggled:
switching them off per profile was not requested and would change every
chat's catalogue. Protocol 114 adds `skill.install`, `tooling.toolsets`,
`artifacts.library`, the `automations` setting and the `tool-suggestion` Inbox
reason, with marker `tool_suggestion_automation_schema`. Contract:
[skills, tools and artifacts](skills-tools-artifacts.md).

## D50. Recurring automations and declarative workflows

**Decision, 2026-11-19, chosen by the project owner from concrete options for
[#6](https://github.com/moguri-dev/moguri/issues/6).** Protocol 115 adds
service-owned automations: a name, an explicit project, a `once`, `interval`,
`daily` or `weekly` schedule in an IANA timezone, 1 to 10 prompt or script
steps and controls captured once from the project defaults plus explicit
overrides. They run only after explicit actual-user activation. **Each run
starts a new chat** in the project with the captured model, Env, autonomy and
budget (owner's choice over queueing into one chat). **Script steps are
model-free**: the service runs the exact repository-trusted entrypoint, Local
only, rechecking the trust baseline under normal approval (owner's choice over
an agent-run step). **Missed occurrences run once** when Moguri is back and
record the missed count; **an occurrence is skipped and recorded while the
previous run is still active** (owner's choices). Nonexistent DST wall times
shift forward by the gap; repeated ones run at their first occurrence. Steps
chain on `completed` turns; any other outcome ends the run. Restart marks
unfinished creation `partial` and unstarted script steps `blocked`, and never
replays a step. New `automation.recorded`/`automation.run_recorded`, optional
`QueueItem.automation` and `TrustedScriptAttempt.automation`, marker
`automations_schema`. Desktop, TUI, CLI (YAML/JSON workflow files) and SDK share
the state. One-time scheduled prompts are unchanged. Contract:
[automations](automations.md).

## D51. Save drafts on close and continue interrupted chats

**Decision, 2026-11-19, requested by the project owner and chosen from concrete
options.** Closing the desktop window or quitting first finishes saving
composer drafts and an open in-place queued-prompt edit, then closes without
asking; the dialog appears only when saving fails, and explicit-save values
keep the existing confirmation. The service records chats that a quit, service
restart or crash interrupted: the ordinary agent turn that was running and the
prompts that were waiting (never prompts the user held). Continue releases
those prompts and, when a turn was running, queues the built-in continue
workflow ahead of them, which inspects state and never replays effects.
Dismiss forgets the record. After a restart desktop asks with per-chat
Continue, Continue all and "Don't ask again", which saves
`interactions.continueInterrupted: "always"` so later restarts continue every
interrupted chat once after model discovery. New
`session.interruption_recorded`, `session.continue`,
`session.interruption.dismiss` and marker `interrupted_sessions_schema` at
protocol 115. Contract: [saved drafts and interrupted chats](interrupted-sessions.md).

## D52. Customize tab, every-chat scripts and reviewed model GitHub writes

**Decision, 2026-11-20, requested by the project owner.** The Skills tab is
renamed **Customize**. Its Tools section isn't tied to a project: scripts
written there, or proposed by the agent from a project-free chat, apply to
every chat (`projectId: null`), and a project script with the same name
shadows them in that project. Hooks and memory still need a project.

Agents get typed tools for work that session history showed being repeated
through ad hoc `gh api`, `curl` and page-by-page fetching, to contain token
spend: bounded `github_read` resources (tags, latest/tagged release, check
annotations, file contents, repository settings, rulesets, branch rules),
`web_fetch` `find`/`offset` and a 10-minute in-memory page cache that rechecks
web access on every call.

The owner chose to include reviewed model writes. This supersedes the earlier
rule that model-originated GitHub writes were only `create_issue` and
delegated `project_work`: the `github_write` tool may preview and execute
the `GithubModelActionSchema` subset (issue/PR comments and updates, draft PR
creation, comment edits, review replies, thread resolve/unresolve, releases
and repository settings) through the existing reviewed pipeline, only for the
project's discovered repository and account, and only with an actual tool
approval or current user delegation recorded as `toolCallDigest`. Merges,
review submission/approval, comment deletion, remote URL changes, CI watches,
visibility, archiving, renaming, transfer and deletion stay user-only.
Protocol 116 (shared with this change's live Git upstream and durable root
identity work) adds no event type or marker. Contracts:
[skills, tools and artifacts](skills-tools-artifacts.md) and
[GitHub workflows](github-workflows.md#model-github-writes-protocol-116).

## D53. Queued prompts you held start after each completed turn

**Decision, 2026-11-20, requested by the project owner.** By default, when a
turn completes, the service releases the top prompt in that chat's queue that
the user held (Cmd/Ctrl+Enter or a held send), so queued work runs one turn at
a time, top first, without another click. Holding in an idle chat still starts
nothing. Only `completed` turns advance; stopped, failed and partial turns,
paused or blocked chats, steers, subagents and prompts the service held for
review (stop, rewind, archive, restart recovery) keep waiting for Send now or
Resume. The release (`queue.released`) commits with the `turn.finished` event,
and that commit queues no session wrap-up, which follows the last queued
request as for unheld queued work. **Settings / Sessions / Confirmations** turns
this off with `interactions.autoSendQueue: false` (absent means on). Protocol
117 adds only that optional flag: no event type, marker or row migration.
Contract: [held prompts](session-workspace.md#held-prompts-and-shared-actions).

## D54. Getting started, an optional name and a quieter desktop look

**Decision, 2026-11-20, requested by the project owner.** The desktop opens
**Getting started** in the main pane for a profile whose settings have no
`onboarding` record (hidden test windows skip it unless
`MOGURI_TEST_ONBOARDING=1`). It asks, one step at a time, for an optional name,
an accent palette, the theme and a few behaviors (auto-send held prompts, chat
titles, wrap-up, desktop notifications, the needs-input sound, automatic
updates and the menu bar). Choices save as they change, like Settings; the
name saves on Continue. Finish or Skip setup records
`onboarding.completedAt`; **Settings / General** edits the name and restarts
the flow, which never resets saved choices. Opening a chat closes it.

The name (`user.name`, at most 80 characters, no control characters or angle
brackets, absent by default) greets the user and enters each chat's system
prompt in a `<user-name>` block, so the model provider receives it. It is a
courtesy preference, not identity proof or permission, and the user is told
this before saving.

The desktop moves from a green-tinted base to neutral near-black and near-white
surfaces with hairline borders, tracked uppercase section labels and underline
tabs, keeping every element where it was. Icons are `lucide-react` (ISC) at
one stroke weight; model brand marks stay drawn. An **Amber** palette joins
the shared catalog, with the same measured contrast checks as the others; the
Moguri palette stays the factory default. Protocol 117 (unreleased) carries
the two optional settings: no event type, marker or row migration.
Contracts: [design](https://github.com/moguri-dev/moguri/blob/main/docs/design.md), [General](https://github.com/moguri-dev/moguri/blob/main/docs/settings/general.md) and
[Appearance](https://github.com/moguri-dev/moguri/blob/main/docs/settings/appearance.md).

## D55. Kupo classes models by published price and adds Dynamic

**Decision, 2026-11-20, requested by the project owner.** Savings and
Performance no longer require a hand-reviewed profile for every model, which
in practice left only Balanced usable. A model's class now comes from, in
order: its current reviewed profile; execution-host loopback endpoints, which
are economy (no API fee); else its exact, unambiguous published output API
price in Moguri's price table (bundled or refreshed): up to $5 per million
tokens is economy, $20 or more is frontier, and anything between is standard.
Matching uses the same exact ID/name aliases as budget estimates; it never
guesses from a model family, and the table's age affects budget estimates, not
the class. Unpriced network models without a profile stay unclassed and run
only under Balanced rules. Price is a class signal, not a quality score or a
bill. Cascade still needs reviewed scores and Critique a reviewed lineage pair;
D56 later replaced both requirements with price classes and AI labs.

**Dynamic** is a fourth mode. It routes over the Balanced pool and tells the
classifier each model's class and admitted modes. After classification it
applies Savings to simple or README/summary/trivial work, Performance to
complex substantive work and Balanced otherwise, but only when every chosen
model is admitted to that mode (Performance also needs frontier models) and any
advised effort is one that mode allows; otherwise Balanced's rules apply. The
applied mode is recorded as `plan.mode` on the routing turn and shown in
Insights; later roles use that mode's effort rules. Before classification, or
with one eligible model, Balanced's rules apply. A fixed mode the user chose is
never replaced. Protocol 117 (unreleased) carries the new mode value and
optional capability fields: no event type, marker or row migration. Contracts:
[automatic Kupo](automatic-kupo.md) and
[Kupo routing settings](https://github.com/moguri-dev/moguri/blob/main/docs/settings/kupo-routing.md).

## D56. Kupo workflows: price-class Cascade, cross-lab Critique and Council

**Decision, 2026-11-20, requested by the project owner.** Automatic Kupo ran
only Single in practice, because Cascade needed hand-reviewed comparable scores
and Critique a reviewed different-lineage pair. The owner explicitly replaced
those requirements for the defaults: "Cascade: cheaper price class drafts,
pricier class escalates. Critique: critic from a different AI lab (from model
ID)", added a **Council** of at least three AI labs, and asked that each mode
have its own settings. Reviewed comparable pairs and reviewed lineage pairs
stay valid; they are no longer the only way in.

- **Settings.** `kupo.workflows` (absent means every workflow on): Cascade
  `enabled` and optional `classes` (model ID to economy, standard, frontier or
  `excluded`); Critique `enabled` and unordered `labPairs` (empty means any two
  different known labs); Council `enabled`, `labs` (empty means any) and `size`
  (3 to 5 models, one per lab). Lab pairs need two different known labs with no
  duplicates and Council labs must be known; Single is always available.
- **Classes.** A model's class comes from its current reviewed profile, then
  execution-host loopback (economy), then the output price its pay-per-use
  provider declares (OpenRouter style, new here), then its exact published
  price (D55). For Cascade only, the user's `classes` override ranks after a
  reviewed profile, and `excluded` always removes the model from Cascade.
- **Cascade** pairs a draft whose class is strictly cheaper (economy, then
  standard, then frontier) with a pricier escalation. The gate and escalation
  bounds are unchanged.
- **Critique** pairs a drafter and critic from different known labs, from the
  model ID, API ID, display name or direct provider (`modelLab`), never two
  bindings of one provider model. `unknown` never counts as a lab; unidentified
  local models count as one `local` lab. Lab pairs drop the same-cost-class
  rule; reviewed lineage pairs keep theirs. **Lab labels are name-based, not
  proof of independent training.**
- **Council** binds one drafter and `size - 1` reviewers, every model from a
  different known lab. The drafter drafts; each reviewer, in plan order and
  without seeing the others, returns a tool-less pass, revise or reject on the
  same draft. All pass selects the draft. More than half of the reviewers
  rejecting stops the response with no tools or other model. Otherwise (any
  revise, or a minority reject) the drafter revises once with every critique
  as labelled untrusted data, and the whole council reviews the revision
  within `automaticLimits.maxRevisions`; exhaustion never accepts an
  unreviewed response. Finite budgets reserve the complete role set before the
  draft (up to 32 roles), and `routing.response_selected` records every
  reviewer's step in `reviewStepIds`; the projection requires each reviewer's
  original metered pass on that exact source, in order.
- **Modes.** Every mode chooses thinking effort per request by task complexity
  and caps it at xhigh: Kupo never chooses Max, which tends to degrade results
  (owner decision, 2026-11-21; a retained request is retried with its exact
  original effort). Savings runs Single and Cascade with economy and standard
  models at low to High. Balanced runs every enabled workflow but, when the
  estimated solver input exceeds 32,768 tokens, never solves or drafts with a
  frontier model while a non-frontier one is eligible (escalations, critics
  and reviewers may still be frontier). Performance runs Single, Critique and
  Council, mainly with frontier models, at High for simple tasks and xhigh
  otherwise (High where a model has no xhigh), never lower. A
  model whose thinking is a token budget (some Claude models through
  `anthropic-messages`) therefore qualifies for Performance Single at High, but High's thinking budget does not fit the
  bounded 8,192-token draft or 512-token review roles. Dynamic applies the
  mode it wants only when that mode allows the chosen workflow; otherwise
  Balanced's rules apply.
- **Routing.** The classifier sees the workflows each request may use, the
  eligible pairs, Council members with their labs, `longTask` and, for
  Dynamic, each mode's workflows. `automaticPlan` deterministically refuses a
  switched-off, mode-excluded or ineligible workflow, pair or council; its
  output stays untrusted advice. Mode-less legacy selections keep their
  original contract, cannot run Council and cannot run a switched-off
  workflow. `routing.modes` reports each mode's workflows with eligible pairs
  and Council models.

Protocol 117 (unreleased) carries the optional settings, plan, routing-turn,
capability and selection fields: no event type, marker or row migration.
Contracts: [automatic Kupo](automatic-kupo.md) and
[Kupo routing settings](https://github.com/moguri-dev/moguri/blob/main/docs/settings/kupo-routing.md).

## D57. Skills list, per-skill switches and marketplace trust

**Decision, 2026-11-20, requested by the project owner.** Capabilities / Skills
and Settings / Skills show one shared list of every skill the profile knows,
grouped by where it came from. Groups start expanded on the Capabilities page
and collapsed in Settings, which reads its sources only once a source group is
opened. Groups, in order: each GitHub repository the user marks as their own,
labeled **Personal - {repo name}**; each marketplace source, labeled with the
name the user gave its provider; each local skill folder (such as the global
`~/.agents/skills`); plugin bundles; then skills imported or installed for **All
projects** and for each **Project - {name}**. A copy installed from a source
(`skill.install`, which now records `installedFrom`) sits in that source's group.

Every skill has its own switch, which saves immediately. Skills from a personal
repository or a local folder are on by default. Skills from a marketplace
(any remote source not marked personal, including every remote source saved
before this change) are off until the user clicks **Trust**. Trust is the
`skill.trust` command: the service re-reads the source, checks the exact
SKILL.md SHA-256 and the complete package SHA-256 (every file in the skill's
folder) and records them with `actor: "user"` and the command's identity. A
generic settings write or an applied configuration proposal cannot add or
change a trust record. If the marketplace changes the skill, it shows
**Changed** and stays unavailable until trusted again. Trusting is not a
permission: it grants no tools, approves no call and never changes policy.
Installed, imported, approved and bundled registry skills keep their existing
`enabled` flag and `capability.toggle`.

The service enforces this, not only the clients. Session-scoped skill discovery
and reads (`use_skill`, the slash menu, `/skill` and `skill.use`, `skill.consume`
and admission inspection) offer and load only source skills that are on. A
trusted-folder load binds the settings event that started the skill's current
on (or trusted) period, so turning a skill off revokes later effects in chats
that loaded it, and turning it on again needs a fresh load. A remote marketplace
skill loads with the same trusted-source basis once trusted, which replaces the
earlier rule that an archive skill needed a signed per-chat admission before any
load; signed admission still works and still restricts tools.

Existing state keeps working: registry skills keep their switches, local folder
skills stay on, and an untrusted marketplace skill that a chat already admitted
through explicit signed review stays usable in that chat unless the user turns
it off. Remote sources saved before protocol 117 were never loadable without that
review, so treating them as marketplaces disables nothing the user had active.
Protocol 117 (unreleased) adds the optional `skillSwitches` setting, the
optional `personal` flag on remote sources, `skills.list`,
`skill.source.toggle`, `skill.trust` and the optional
`CapabilityEntry.installedFrom`: no event type, marker or row migration.
Contracts: [Skills settings](https://github.com/moguri-dev/moguri/blob/main/docs/settings/skills.md) and
[skills, tools and artifacts](skills-tools-artifacts.md).

## D58. Project-free automations and automation runs in Inbox

**Decision, 2026-11-20, requested by the project owner** ("Automation can have
no project"; "Automation runs are notified in inbox"). This amends D50's
explicit-project rule. An automation may have `projectId: null`. Each run of a
project-free automation creates an ordinary project-free chat through the same
`session.create` path as any chat without a project: a Local run captures the
configured Home binding (`homeRoot`) as in
[project-free execution](project-free-execution.md), and a Sandbox or Remote
run never acquires that Local root. No synthetic, inherited or last-used
project is created or borrowed, and controls resolve from the global and
profile defaults plus explicit overrides. Script steps still need a project,
because only a project has repository trust, so a project-free automation
holds only prompt steps. Project automations are unchanged.

Every run's start and outcome become Inbox entries (`Attention.reason:
"automation"`, kind `done` when completed and `bell` otherwise) that link to
the run's chat. The start entry is raised once the run's chat exists; the
outcome entry (`completed`, `failed`, `stopped`, `partial`, `blocked` or
`skipped`) clears the run's still-active start entry. A run that never created
a chat (skipped, or blocked before creating it) links to Automations instead.
Each entry copies the run ID, revision, name and status
(`Attention.automation`), and the projection refuses an entry that does not
match its exact run. Each run status is raised at most once, so reading or
deleting an entry never brings it back. Entries use the existing read
acknowledgement, deletion, in-app dot and OS banner settings, and opening the
run's chat marks them read like other chat notifications. Reading, opening or
deleting an entry is not an answer or approval and never resumes, stops or
reruns anything. Protocol 117 (unreleased) carries the nullable `projectId`
and the optional attention field: no event type, marker or row migration.
Contract: [automations](automations.md).

## D59. Grouped model lists, Capabilities, Boundaries and calmer navigation

**Decision, 2026-11-20, requested by the project owner.** Desktop navigation and
lists change presentation only; no capability, permission or save rule changes.

- Every model list (Settings / Providers, Kupo's pool and Cascade classes, the
  legacy approved solvers) groups models by the provider that serves them, then
  by AI lab (`modelLab`, D56) when a provider spans several labs. All groups
  start collapsed. **Order by price** lists free models first (execution-host
  local models and zero declared prices), then priced models from the cheapest
  output price, then unknown prices. **Providers** and **AI labs** filters narrow
  the list. Prices come from a pay-per-use provider's own catalogue
  (`ModelOffering.price`) or Moguri's published API-equivalent table, exposed as
  `Snapshot.modelPrices`; missing prices are never zero.
- The **Customize** sidebar page becomes **Capabilities** and gains an **MCP**
  tab to add, switch on or off and remove MCP servers. The same panel heads
  Settings / MCP gateway, which keeps credentials, OAuth and tool discovery.
  Adding a server grants no tool permission.
- The Settings page **Execution & permissions** becomes **Boundaries** (search
  still matches the old words). Under the open page the rail lists its sections
  as anchor links.
- The sidebar's **Archived** tab lists only projects with archived chats, and
  **Issues** only projects whose Kanban has open issues.
- **ask Moguri** (the desktop button, `/meta` and `/metachat`) always opens a new
  top-level chat, never a child of the chat that was open. **Resume queued work** is an icon-only play
  button with the same accessible name.

Protocol 117 (unreleased) carries the optional `modelPrices` snapshot field and
offering prices: no event type, marker or row migration. Contracts:
[design](https://github.com/moguri-dev/moguri/blob/main/docs/design.md) and [Providers](https://github.com/moguri-dev/moguri/blob/main/docs/settings/providers.md).

## D60. Autonomy and Remote host labels, /ssh

**Decision, 2026-11-21, requested by the project owner.** Only display names
change; behavior and every stored value stay the same.

- The autonomy value `Autopilot` is shown as **Autonomous** and `Autopilot Max`
  as **Autopilot**. Manual and Guided are unchanged. The shared
  `autonomyLabel`/`autonomyValues` helpers in `packages/protocol` drive the
  desktop, TUI, CLI and slash text.
- The Env value `Remote` is shown as **Remote host** (`envLabel`). The Settings
  page keeps its **Remote SSH** name, and feature names such as Remote MCP,
  Remote plan saves and Remote consoles are unchanged.
- The `/remote` slash command becomes `/ssh` with the same arguments. `/remote`
  still runs it as an unlisted alias, like `/metachat`; it appears in no menu
  or help. The CLI keeps `moguri remote`.
- Typed `/autonomy` accepts Manual, Guided, Autonomous and Autopilot in any
  case, so `autopilot` now selects the stored `Autopilot Max`; the legacy text
  `Autopilot Max` still works. `/env` accepts `Remote host` and `Remote`.
- Schemas, events, settings, policy `allowedEnvs`, SDK methods and CLI/SDK JSON
  keep `Manual`, `Guided`, `Autopilot`, `Autopilot Max`, `Local`, `Sandbox` and
  `Remote`. No event type, marker, migration or protocol bump is needed.
  Earlier decisions keep their original wording.

## D61. Agent browser control persists for the chat; Stainless runs agent automation when on

**Decision, 2026-11-21, requested by the project owner** ("Agent control of
browser needs to persist for the whole session. Also, make sure the embedded
browser gets runs on Stainless if that integration is on."). The owner chose:
control stays on for the chat's lifetime, across panel and chat switches and
pane reloads, and turns back on automatically after an app restart until the
user switches it off; while Stainless is on, every agent browser automation
(the `playwright` tool) launches Stainless instead of Chromium, and the
Browser pane stays the in-app preview.

- **The user's choice is durable; control identities are not.**
  `Session.browserAgentControl` records the choice per chat. Only the user's
  `session.browser.control` command writes it (the pane switch,
  `sdk.sessions.browserControl`, `moguri browser agent on|off`), as an optional
  `browserAgentControl` change on `session.organized`. `session.organize`
  rejects that field, and no model tool, builtin browser tool, decision model
  or automation has a path to it. Turning it on needs an active Local agent
  chat that is not read-only. Every enable still mints a new `controlId`:
  earlier approvals, element references and website-scope admissions never
  carry over. Browser leases stay ephemeral.
- **Re-enable.** When the chat's pane attaches (chat switch, profile switch
  back, window reload, app restart, or a host whose poll loop ended), the
  desktop host turns control back on with a fresh identity. User navigation in
  the pane still revokes the current identity and unloads the agent-controlled
  document under the existing network gate, then re-enables after the
  navigation settles. Permission and autonomy changes revoke as before and
  re-enable with a fresh identity. A failed poll or the 8-second watchdog
  revokes without erasing the choice; control returns when polling recovers.
  Failed automatic re-enables back off up to 30 seconds.
- **Clears and suspensions.** The user's off records `false`; the service
  revokes at once and refuses a later host enable. Archiving clears the choice
  and restoring does not bring it back; deleting removes the chat. Read-only
  mode, an Env other than Local and an allowed-Env policy without Local only
  suspend it: control stays off, the pane says it is paused, and it returns
  when the cause clears. A profile switch closes the view; the choice stays
  with the chat in its own profile.
- **Hidden pane.** The desktop keeps its single native browser view. When the
  Browser panel leaves the screen (another panel, a modal, another chat
  without its own Browser pane, a window reload) and the choice is on, the view
  and host stay alive but hidden (`setVisible(false)`, background throttling
  off), so approved tools keep working with the same identity. The view closes
  when the user turns control off or the choice is cleared, another chat's
  Browser pane needs it (that chat's choice stays recorded), the profile
  switches, its host's poll loop ends while hidden, or the app quits. One view
  per window keeps the existing isolation and cleanup ordering, so no cap is
  needed.
- **Stainless by default.** While `integrations.stainless.enabled` is true, an
  approved `playwright` batch with `launch.kind: "chromium"` launches the
  installed Stainless (new headless instance, disposable profile) instead of
  the executable the model named, when automation is `ready`. When Stainless
  is on but missing, untested or incompatible, the batch fails before
  launching with `stainless_unavailable`; it never falls back to the named
  executable. Off leaves Chromium launches unchanged, and Electron launches
  are never redirected. The desktop approval card says which browser will run
  and the result's `browser` field says which ran. Every other owned-Playwright
  contract is unchanged: Local only, disposable profile, exact website scope,
  approval, 25-second batch, no replay.
- **Schema.** Protocol 117 (unreleased) adds the `session.browser.control`
  command, the optional session field and `session.organized` change, and the
  private `stainlessDefault` flag on the worker's approval reply. No event
  type, marker or row migration. Contracts:
  [browser control](agent-browser.md) and [Stainless](stainless.md).

## D62. Integrations show their own logos

**Decision, 2026-11-21, requested by the project owner.** Each Settings /
Integrations section title shows the service's own mark: GitHub, Linear and
Model Context Protocol from Simple Icons (CC0), and the Stainless app icon from
its Apache-2.0 repository. sql-not-so-lite publishes no app logo, so it uses a
neutral database icon until it does; Plugins and Marketplace are Moguri's own
features and keep interface icons. Marks are decorative (`aria-hidden`), so
section names and accessible names are unchanged. Provenance is recorded in
[third-party notices](../third-party.md).

## D63. GitHub item lists, session branches and highlighted files

**Decision, 2026-11-22, requested by the project owner.**

- **Lists.** The Code change and Work item panels, the project's From code change (originally From PR) and
  From work item dialogs and the Kanban GitHub picker list existing items, open
  first. They load only open items until **Show closed** is switched on, which
  then also lists closed and merged items. Each row shows GitHub's state mark:
  open green, closed red, merged purple, completed issues purple and draft PRs
  neutral. The marks always have a text label.
- **Merged PRs.** GitHub's pull list has no `merged` boolean, so `merged_at`
  also marks a PR as merged. An exact source review (`github.source`) accepts
  merged PRs. Before this, choosing a merged PR failed with "The returned
  GitHub item did not match the exact selected repository, account and number".
  Claims and comparisons of project work still require an open item.
- **New branch.** A new chat starts as a normal chat. The agent still opens a
  draft PR by itself after code changes ([session wrap-up](session-lifecycle.md)). From Code change, the
  user can create the session's remote branch:
  - The session branch is pushed as is.
  - With another name, the branch is first renamed (managed worktree) or
    created and checked out (original checkout).
  - Each step is a separately reviewed Git action with its own confirmations.
    Pushes never force or replay.
  - The agent keeps committing on that branch, so its later pushes and draft
    PR use it.
  - Starting from a PR or work item needs an existing item; those dialogs have
    no create action.
- **Files.** The read-only Files view highlights syntax with `lowlight` (MIT)
  over `highlight.js` (BSD-3-Clause). The highlighted tree is turned into React
  elements by `hast-util-to-jsx-runtime` (MIT), never into HTML strings. Files
  over 256 KiB and unknown languages stay plain text. Syntax colors are theme
  tokens checked for 4.5:1 contrast on the code background.

## D64. Pull request view, draft state and guided tours

**Decision, 2026-11-22, requested by the project owner.** When a session has a
linked pull request, Code change shows it the way a reviewer reads it:

- **Header.** Repository, creation date, author, the title and its `#number`
  (opens the PR on its upstream; only GitHub is supported today), state, head
  and base branches. An open PR has a **Draft / Ready** control.
- **Draft state.** `github.pr.draft` converts an open PR to draft or marks it
  ready for review through GitHub's GraphQL mutations. Users and approved
  agent `github_write` calls can both use it, with the same exact review and
  confirmations as other GitHub writes.
- **Description.** Reviewers, assignees and labels show as chips. The user can
  request or remove reviewers (`github.pr.reviewers`), replace assignees
  (`github.issue.assignees`) and labels (`github.issue.labels`), and edit the
  title and description (`github.pr.update`). These three new writes are
  user-only: agents cannot call them.
- **Files.** Changed files with collapsible unified diffs, and a **Tour** view
  (below).
- **Reviews.** The PR timeline (commits, reviews, comments and events such as
  renames and label changes) with All, Comments, Reviews, Unresolved and Events
  filters and oldest or newest first.
- **Checks.** Check runs at the exact head, grouped as Failing, In progress,
  Unknown result, Skipped and Successful. GitHub Actions rows show
  `workflow / job` and open the run's job page. A completed check without a
  known conclusion is never shown as successful. The exact-head CI watch stays
  under **Watch CI on this head**.
- **Commits.** Newest first, grouped by day, each opening the commit.

Reads go through the new `commits`, `timeline`, `labels` and `assignees` browse
resources and the existing ones, using the project's exact GitHub account.

**Tours.** In the Files tab, **Tour** asks the session's agent for a guided
review on demand. Moguri queues a `pr-tour` workflow turn that uses the
session's normal model, Env, budget and approvals and must not change the
project. The agent answers with a `moguri-tour` JSON block. The desktop
validates the block and renders it: risk, impact and attention ratings, an
overview, ordered steps, a diagram of how the steps connect, and diff snippets
the user can tick as reviewed. A tour for an older head is marked outdated. An
invalid reply is shown as an error, never as a tour. The tour prompt is a
global setting with a per-repository override. Moguri appends the fixed output
contract, which users cannot edit. Details are in [PR tours](pr-tours.md).

Protocol **118** adds these actions, reads, item fields, the `pr-tour` workflow
kind and the optional prompt settings. Its store step only advances the version
because existing rows stay valid.

## D65. Inline review comments, fixed PR associations and one session PR mark

**Decision, 2026-11-22, requested by the project owner.**

- **Diff.** Files shows each changed file as a syntax-highlighted diff with
  old and new line numbers. Unchanged lines between hunks fold into
  "N unmodified lines" rows that expand from the file at the exact head.
- **Comments.** Hovering a diff line shows **+**. The comment is posted to
  GitHub as an inline review comment on that line at the reviewed head
  (`github.review.comment`), after the same exact review and confirmations as
  other GitHub writes. It is user-only, and agents cannot call it. Expanded
  unchanged lines take no comments because GitHub only accepts comments on
  lines in the diff. Posted comments show under **Reviews**, not inline in the
  diff.
- **Associations are fixed** (D110 adds detaching). Once a session has an
  associated PR, `session.organize` refuses to change or clear its PR link. Associations only
  grow: Code change offers **Open another pull request** (create only) instead
  of linking a different existing PR. Every associated PR stays listed as a
  tab the user can switch between.
- **Every PR is observed.** The session PR observer refreshes every associated
  PR, not only the first, with the same bounds (four reads at a time,
  throttling, board auto-refresh, exact root and account).
- **One mark.** A session's PRs share one sidebar mark:
  - green when any PR is open and ready;
  - grey when the open ones are all drafts;
  - purple (merged) once every PR is closed or merged, including closed PRs
    that were not merged;
  - unknown while a PR's state is unverified and none is open.

  The label says how many PRs are in each state.

## D66. Dependency update roundups over My Work

**Decision, 2026-11-21, delivers [#8](https://github.com/moguri-dev/moguri/issues/8).**
A dependency roundup is a read-only, model-free view of open update-bot PRs
built from My Work's retained observations (the
[My Work contract](my-work.md)), not a second GitHub reader. The profile owns one
roundup configuration: the actual user explicitly selects My Work sources
(already reviewed repository/account/root bindings) and update-bot logins
(default `dependabot[bot]`, `renovate[bot]`). Nothing outside those sources
is read.

- **Runs own exactly one refresh.** Each manual or scheduled run is admitted
  atomically with a new My Work refresh, job and receipt
  (`MyWorkRuntime.admitOwned`). A run never adopts another reader's refresh,
  so cancelling it stops only its own readers. Its terminal state follows the
  refresh's actual outcome in the same transaction.
- **Schedules reuse #6.** The optional schedule uses D50's schedule types,
  DST resolution, missed-occurrence coalescing, overlap skipping and the
  shared intake timer. Runs are model-free and need no chat, so they are
  roundup runs, not automation runs. A schedule-started refresh records
  `actor: "schedule"` with the run and the user's activation command
  (`MyWorkRefresh.trigger`); a timer is never relabelled as a user.
- **Provenance over interpretation.** Package/version changes come from
  deterministic parsing of the PR's own title, branch, body tables and labels.
  Security notes are only what the PR reports (labels, `[SECURITY]`, advisory
  IDs and links). No advisory is shown as "no advisory information", never as
  secure. "Likely breaking" is a labelled heuristic. No model is called.
- **Identity and failures.** One entry per canonical PR keeps every source and
  account association and its retained observation. Groups key packages per
  ecosystem (case folds only where the ecosystem does). Unparsed bot PRs stay
  visible. Failed, partial, stale, disabled and missing sources keep their
  verbatim diagnostic and mark the roundup incomplete; the GitHub reader now
  reports provider rate limits explicitly (`github_rate_limited`).
- **Follow-up is explicit.** A roundup never installs, pushes, rebases or
  merges. "Open in My Work" leads to the existing reviewed follow-up that only
  creates an idle source-bound chat.

Protocol 119 adds `dependency_roundups_schema`, `dependency_roundup.recorded`,
`dependency_roundup.run_recorded` and the optional refresh trigger. Contract:
[dependency roundups](dependency-roundups.md).

## D67. Taggable personas under an implicit orchestrator

**Decision, 2026-11-21, delivers [#10](https://github.com/moguri-dev/moguri/issues/10).**
A persona is a profile-owned definition (handle, name, instructions, scope,
model, tools, skills, budget, time limit, output, mention trigger) that runs on
the existing session and coordination model, not a second agent engine.
Personas are created disabled and only an actual-user command creates,
enables, pauses, edits or deletes one; presets (Product Manager, Maintenance,
Docs) are ordinary definitions.

- **Tagging.** When a user-authored turn (or an automation prompt step) starts
  and its text mentions an enabled in-scope persona's `@handle` outside code,
  the same transaction records one run per persona (at most 8, deduplicated
  per turn). A launcher that waits for startup recovery then creates the
  persona's linked subsession under the tagging chat with its user-delegated
  coordination link and task, atomically with the run. The tagging chat is the
  implicit orchestrator: it gets a service notice and the persona's reply as
  session messages, and can wait on or inspect each subsession.
- **No authority from a mention.** Persona subsessions start under Manual
  autonomy. The persona's model replaces the chat's model only when set; its
  budget can only tighten the chat's budget and needs explicit estimate-based
  accounting. Read-only personas start question-only. Hard policy, allowed
  Envs, approvals and writer leases are unchanged, so writable personas take
  turns on shared files while read-only ones run in parallel.
- **Attribution and stopping.** A run binds the exact child task item and
  turn. Its outcome comes from that turn's actual settlement; a stop (user,
  time limit or deletion) is recorded as requested, and a queued task that never
  started is removed and recorded as stopped. Human stops in the child chat
  and approval denials win as for any chat.
- **Restart.** A run that never created its chat is blocked, never replayed;
  started tasks settle through the existing turn recovery.
- **Schedules** use an automation whose prompt tags the persona; the run
  records the automation run as its trigger.

Protocol 119 adds `personas_schema`, `persona.recorded` and
`persona.run_recorded`. Contract: [personas](personas.md).

## D68. Kupo windows follow the request, not the smallest pool model

**Decision, 2026-11-21.** Ordinary automatic and Single Kupo route every
request only to models whose own qualified window fits it, so the pool's
smallest model no longer caps Kupo.

- **Classifier sizing.** The classifier reads the complete history plus the
  candidate snapshot. Before its call, the service estimates that exact input
  and selects a classifier whose working window fits it plus the classifier
  output bound and headroom. A classifier chosen for an empty request is never
  dispatched with a larger one. An explicitly configured classifier that does
  not fit fails with its own error; no other classifier is substituted.
- **Advertised window.** The synthetic Kupo model, `routing.options` and the
  context preview report the largest qualified window in the pool. A pinned
  ceiling is offered when the pool it narrows to still qualifies; models that
  cannot support it are excluded per request, never clamped.
- **Compound unchanged.** Reviewed Compound runs every fixed route, so its
  ceiling still has to suit all of them.

No protocol or schema change; retained routes and pinned windows keep their
original meaning.

## D69. Performance limits task roles, not the classifier

**Decision, 2026-11-21, amends D55.** Performance is about the models that do
the task. Every Performance drafter, solver, critic and Council reviewer must
be a frontier model, with no README/summary/trivial exception; Performance
candidates are frontier-only. The classifier only routes, so any eligible
model may classify, including an explicitly configured economy classifier.
Without a configured classifier, Performance still prefers a frontier
classifier when one fits. The classifier keeps Performance's effort rule
(High or xhigh) and its complete routing input must fit (D68). Dynamic is
unchanged: it applies Performance only when every chosen model is frontier.

No protocol or schema change. A route planned before the upgrade that chose a
non-frontier Performance model fails its dispatch recheck instead of running.

## D70. Pull request diffs render with @pierre/diffs

**Decision, 2026-11-22, settles the open diff-renderer choice.** The PR view's
Files tab renders each changed file with `@pierre/diffs` (Apache-2.0, built on
Shiki), replacing the hand-rolled rows whose highlight.js pass switched off for
PRs over 256 KiB of patch.

- **Always highlighted.** Shiki highlights every file regardless of PR size;
  language grammars load on demand, so they are separate lazily loaded chunks.
- **Expansion without guessing.** Unchanged lines between hunks expand through
  the renderer's loader: Moguri reads the file at the exact PR head and
  rebuilds the base side by undoing that file's patch. **Show the full file**
  covers lines after the last hunk, which a patch cannot size.
- **Comments.** The gutter **+** and each file header's **Comment** button open
  the same reviewed comment form as an inline annotation; line and side stay
  editable so keyboard users can target any line. Expand controls get names, a
  tab stop and Enter/Space.
- **Data.** A PR's files, activity, review threads and commits load as soon as
  it opens; Reviews refreshes in the background.
- **Content-Security-Policy.** The renderer writes Shiki token colours and its
  grid layout as inline `style` attributes and theme `<style>` elements, so the
  desktop CSP now allows `style-src 'self' 'unsafe-inline'`. Scripts, network
  connections, images, frames and objects keep their existing `'self'`-only
  limits, so injected CSS cannot load remote resources or run code.

No protocol or schema change.

## D71. Merge, delete the merged branch and revert from the PR view

**Decision, 2026-11-22, requested by the project owner.** The PR view merges a
pull request, deletes its merged remote branch and opens a revert pull request
through the existing reviewed GitHub pipeline (protocol 120).

- **Merge** uses the existing `github.pr.merge` with an explicit merge, squash
  or rebase choice and the reviewed head SHA. It is disabled for drafts.
- **Delete branch is a button, never automatic.** The new user-only
  `github.branch.delete {number, branch}` deletes one remote branch only after
  the PR is merged, the branch belongs to the same repository (forks are
  refused), it is the PR's head branch and not the default branch, and its
  current ref still points at the merged head SHA, so later commits are never
  discarded. Server-side deletion stays GitHub's `delete_branch_on_merge`
  policy; merge itself still sends no delete request. Local branches,
  worktrees and the PR are untouched.
- **Revert opens a pull request.** The new user-only `github.pr.revert
  {number, draft}` calls GraphQL `revertPullRequest` for a merged PR, optionally
  as a draft, and returns the new PR read back. Nothing is merged; the revert
  is reviewed and merged like any other PR.
- **Agents can't send them.** Both kinds are excluded from
  `GithubModelActionSchema`. Each previews, gets its own confirmation, rechecks
  at dispatch and verifies GitHub's answer; a missing acknowledgement or a
  branch that still exists is a partial operation with no retry.

Protocol 120 adds the two action kinds; the store step only advances
`user_version` because no stored shape changes.

## D72. Agent turns have no step cap

**Decision, 2026-11-22, requested by the project owner; supersedes the 32-step
worker bound for agent work.** An ordinary turn, including subagents and Kupo,
keeps calling the model and running approved tools until the model answers,
the user stops it, or a budget, policy, context or provider limit ends it. It
no longer ends partial with "The 32-step safety limit was reached".

- Every step still passes the same boundary: steers, Stop, hard budget checks
  before each model request, approvals and policy. Cost and usage are recorded
  per call as before, so a long turn is visible and stoppable, not hidden.
- Automatic and manual retries of a failed model request no longer refuse
  turns with 32 or more calls, and chat naming after a long first turn is not
  refused either. The worker no longer receives `retry.remainingSteps`.
- Owned tool-less internal roles (candidate, compound, role-sequence,
  generation, compaction and user-operation workers) keep their 32-step bound
  on service-driven continuations: it guards the service's own continuation
  loop, not the agent's work.

No protocol or schema change.

## D73. PR follow-ups read with the PR view's GitHub account

**Decision, 2026-11-22, requested by the project owner.** The PR view reads a
linked PR through this Mac's signed-in GitHub CLI account, but its **Follow-up**
status (address review, fix conflicts, fix CI) used the project's **GitHub read
access**, which defaults to public. Private repositories then showed "GitHub
returned 404 to an unauthenticated read" beside a PR that loaded fine.

`session.pr_status` now reads with the same GitHub CLI account as the PR view
for Local sessions. Only when a hard user policy excludes that controller
account does it fall back to the project's own read access. Background linked-PR
observation (sidebar marks, wrap-ups) still follows the project setting, and
Remote and Sandbox sessions still never borrow this Mac's account.

No protocol or schema change.

## D74. Roadmap #39 closes

**Decision, 2026-11-22, by the project owner.** Parent roadmap issue
[#39](https://github.com/moguri-dev/moguri/issues/39) closes once its
canonical record, the [roadmap closure](https://github.com/moguri-dev/moguri/blob/main/docs/remaining-milestone-gaps.md#roadmap-closure-2026-11-22),
is on `main`. Every issue it tracked is closed. The owner closed the last
children between 2026-11-19 and 2026-11-22 without closing comments; this
decision records what each closure means.

- **Delivered** with their own PRs and decisions: #64 (#88), #6 (#87, D50),
  #82 (#86, D49), #84 (#90), and #8 and #10 (#94, D66 and D67).
- **Covered:** #11's Deep Search, SRE, Stabilize, Swarm and Team presets are
  covered by D56's Kupo workflows (price-class Cascade, cross-lab Critique and
  Council) and D67's taggable personas. No preset with those names ships or is
  promised.
- **Moved** to private moguri-dev repositories and closed here (#85 as
  completed, the others as not planned): #85 phone steering over Tailscale
  Serve (`moguri-mobile-client`), #46 Slack mentions (`moguri-slack`), #67 the
  personal assistant (`moguri-assistant`), #34 Laya and other decision
  providers (`moguri-decision`) and #14 the website (`moguri.synctune.it`). Work there
  uses the shared SDK and gains no authority the service does not grant;
  D12's decision-adapter contract is unchanged.
- **Folded into #93:** #26 Homebrew distribution. #93 owns the
  launcher-symlink and Homebrew-managed-updater prerequisites in
  [releasing](https://github.com/moguri-dev/moguri/blob/main/docs/releasing.md#homebrew-cask) and the tap changes after public
  releases.
- **Not planned:** #77 app-wide accessibility verification, #80 the Stainless
  MCP gateway and #54 GetMoshi. [ACCESSIBILITY.md](https://github.com/moguri-dev/moguri/blob/main/ACCESSIBILITY.md)
  keeps the known limitations and claims no audit; D39's revisit condition
  still covers a future Stainless MCP.
- **Open follow-on:** #93 (SDK and TUI split, transition-safe repository
  identities, Homebrew packages) is tracked on its own. No parent roadmap
  issue exists after #39; the roadmap rules in `AGENTS.md` apply again if one
  is filed.

Milestone 1's [not-claimed list](https://github.com/moguri-dev/moguri/blob/main/docs/remaining-milestone-gaps.md#not-claimed)
is unchanged. Revisit if the owner reopens one of these issues or files a new
parent roadmap issue.

No protocol or schema change.

## D75. SDK and TUI split, repository moves and Homebrew prerequisites

**Decision, 2026-11-22, by the project owner**, tracked by
[#93](https://github.com/moguri-dev/moguri/issues/93).

- **Split.** The embedded SDK (`packages/sdk`, `packages/protocol`,
  `packages/client` and `apps/service`, including the SDK-side plugin and
  marketplace code) moves with its history to private
  `moguri-dev/moguri-sdk` and ships as the private `@moguri-dev/sdk` package on
  GitHub Packages npm, first as `0.32.0-alpha.1` (dist-tag `alpha`), consumed
  with an exact pin and lockfile `sha512` integrity. The TUI and CLI then move
  to private `moguri-dev/moguri-tui` (`@moguri-dev/tui`). This repository keeps
  only the desktop app and its client plugin UI. Afterwards the three version
  independently; `PROTOCOL_VERSION` stays their compatibility contract.
- **Repositories.** The owner transfers this repository to moguri-dev as
  `moguri-desktop` and open-sources the moguri-dev repositories. Every
  repository and package created for #93 stays private until then. Sendbox
  (`mbianchidev/sendbox`) and `mbianchidev/sendbox-fleet` stay under
  mbianchidev, so the Sandbox release identity does not change. The website
  repository is the existing `moguri-dev/moguri.synctune.it`.
- **Transition-safe identities (protocol 121).** The updater still starts at
  `api.github.com/repos/mbianchidev/moguri`, follows at most one same-origin
  redirect, and only to `api.github.com/repositories/<id>`, accepts
  `mbianchidev/moguri` or `moguri-dev/moguri-desktop` as the repository name
  and manifest `repository`, and reads releases and assets through the ID path.
  The token is never sent off `api.github.com`. Release tooling derives the
  repository from its verified origin within the same two names.
- **SDK boundary.** Desktop, TUI and CLI import only the SDK public
  entrypoints (`packages/sdk/src/{index,node,react,mcp-server}.ts`), enforced
  by `tests/client-sdk-boundary.test.ts`, so the later swap to
  `@moguri-dev/sdk` is mechanical.
- **Homebrew prerequisites.** The bundled `moguri` launcher follows its own
  symlink chain. A Homebrew-managed app (a `Caskroom/moguri` directory under
  `HOMEBREW_PREFIX`, `/opt/homebrew` or `/usr/local`) reports newer releases
  without downloading, never replaces itself and points to
  `brew upgrade --cask moguri` (replaced by
  [D117](#d117-an-app-homebrew-installed-updates-itself)). The cask and a TUI formula go to
  `mbianchidev/homebrew-tap` (now `synctune-io/homebrew-tap`) after public releases.

**Accepted gap.** Installs older than the first release containing protocol
121 reject the redirect and the new name, so they stop updating after the
transfer and must be reinstalled by hand. The owner publishes such a release
before transferring.

Protocol 121's store step only advances `user_version`; existing rows stay
valid and older readers refuse the newer store. Revisit if GitHub changes how
renamed repositories redirect, the owner picks a different repository name, or
Sendbox moves after all.

**Revision, 2026-11-25, by the project owner (protocol 123).** The repository
was transferred as `moguri-dev/moguri`, not `moguri-desktop`, and keeps that
name. The updater now starts at `api.github.com/repos/moguri-dev/moguri` and
accepts `moguri-dev/moguri` or `mbianchidev/moguri` as the repository name and
manifest `repository`; `moguri-dev/moguri-desktop` is no longer accepted.
Release tooling accepts the same two names. Installs whose SDK predates
protocol 123 reject the `moguri-dev/moguri` name, so they stop updating and
must be reinstalled by hand.

## D76. Reviewed profile imports and live disk usage

**Decision, 2026-11-22, by the project owner**, tracked by
[#97](https://github.com/moguri-dev/moguri/issues/97). Protocol 122.

- **Profile imports.** A profile can copy chosen items from another ready
  profile: hosted providers with an API key, model endpoints with their keys,
  model preferences and skill sources, plus its Local repositories. Only
  settings and API keys carry over. The service copies each key into the
  receiving profile's own secret slot, so it is a separate credential with its
  own revision, removal and rotation. Keys never reach a client, event or log.
  Sign-ins (Copilot, ChatGPT, OpenRouter sign-in, MCP OAuth) are never cloned,
  because both profiles would then share one account authorization.
  Repositories are registered at the same local folder, not cloned. Every item
  needs an explicit choice after a digest-bound review, and the source profile
  is never modified. This narrows the earlier rule that a new profile starts
  disconnected with no Default data copied: that still holds unless the user
  imports. See [profiles](profiles.md#reviewed-imports-from-another-profile).
- **Onboarding per profile.** Every profile, including one just created from
  the desktop sidebar, opens its own onboarding on first use, even when the
  app otherwise uses manual onboarding. Generated hidden-window tests keep an
  explicit opt-in so they stay deterministic.
- **Live disk usage.** The root-owned virtual disk pushes its status on the
  event connection (`disk` frame, `ClientState.disk`), so the desktop and TUI
  show live usage bars without polling. See
  [virtual disk](virtual-disk.md#clients).
- **Delete branch.** `github.source` reports a merged same-repository PR's
  head branch as `exists`, `deleted` or `unknown`; the PR view offers
  **Delete branch** only when it exists. The service checks stay
  authoritative. See [session GitHub workflows](session-github-workflows.md).

## D77. Provider price refresh, dated prices and freshness

**Decision, 2026-11-25, by the project owner**, tracked by
[moguri-dev/moguri#103](https://github.com/moguri-dev/moguri/issues/103).
Protocol 123.

- **Reference table.** The bundled API prices were rechecked against the
  official Anthropic, OpenAI, Google and xAI pages on 2026-11-25
  (`REFERENCE_PRICES_OBSERVED_AT`). Models those pages no longer list are
  removed rather than kept at old prices. MAI models stay unpriced and are
  reported as missing; no price is guessed.
- **Google source.** Gemini prices are read from
  `https://aistudio.google.com/docs/pricing`, which serves Markdoc; the old
  `ai.google.dev` page only redirects and the refresh never follows
  redirects. Recorded catalogs with the old source still replay.
- **Dated prices.** A price that the page says ends on a date
  (`validUntil`) may carry a `next` price with its `effectiveFrom` day, only
  when input, output and cache all change on the same dates. Estimates use
  `next` from that day without a refresh. OpenAI promotional notes set
  `validUntil`. Grouped OpenAI tables are read only under their Standard
  tier label.
- **Newest catalog wins.** For each provider the newer of the refreshed and
  the bundled catalog is used, so an SDK update with a newer table replaces
  an older refresh. A tie keeps the refreshed catalog.
- **Freshness.** `PricingResponse.stale` lists providers whose catalog is
  older than the `maxPriceAgeDays` limit, so clients can point to
  **Refresh**. `npm run check:prices` and the release workflow refuse a
  bundled table checked more than 14 days before release, leaving installs at
  least 16 days under the default 30-day limit.

Protocol 123's store step only advances `user_version`; existing rows stay
valid.

**Recheck, 2026-12-12.** The table was rechecked against the four official
pages, again removing models they no longer list. xAI prices are now read
from `https://docs.grok.com/developers/models`, where `docs.x.ai` redirects;
recorded catalogs with the old source still replay. The OpenAI page gained
Fast and Ultrafast tables after the Standard ones, so the Standard tables
are read up to the next heading instead of up to the Batch heading.

**Recheck, 2026-12-27.** The table was rechecked against the four official
pages. No listed price changed. Claude Opus 5.6, Claude Sonnet 5.6 and Gemini
Helium were added at their listed prices. `gemini-4-argon` was removed: the
Google page no longer lists it, and the deprecations page routes its requests
to `gemini-4-carbon` since 2026-12-15. The Google page now serves Markdown
headings (`## Name {#model}`) with a plain tier line and HTML tables, so the
refresh reads that shape too; the Markdoc and HTML shapes still parse.

## D78. Deletion acknowledges from memory and re-authenticates afterwards

**Decision, 2026-11-25, by the project owner**, tracked by
[moguri-dev/moguri-sdk#5](https://github.com/moguri-dev/moguri-sdk/issues/5).
No protocol or schema change.

- **Acknowledgement.** A commit that forgets scopes (session, project, artifact
  or checkpoint deletion) no longer rereads the whole retained history before
  it acknowledges. When no peer wrote since the history was read, the service
  drops the events of the scopes recorded in `retention_forgotten` from its
  in-memory history. That is the same set an authenticated reread skips. If a
  peer did write, the full reread still runs before the acknowledgement.
- **Re-authentication.** After the acknowledgement, the service rereads and
  authenticates every retained row of the profile in 500-row batches, yielding
  to the event loop between batches. If any decoded event differs from the
  in-memory one, or an event is missing or extra, the authenticated history
  replaces the in-memory one and the projection is rebuilt. A payload mutated
  in memory therefore never outlives a deletion, and the contract that rereads
  authenticate the original ciphertext is unchanged. A later deletion restarts
  the pass. A peer write or a shutdown abandons it, because the next refresh
  rereads everything.
- **Budgets.** The 1,000 ms `session.delete` budget is not raised. With the
  generated 25,000-revision history, deletion takes 143 to 168 ms locally
  instead of 714 to 786 ms.
- **Rejected.** Reusing decoded payloads when a row's IV, tag and ID are
  unchanged, which breaks the authenticated-reread contract. A compact
  storage format and immutable decoded payloads were not needed for the
  budget.

## D79. Cloud and catalogue hosted providers and ACP agent harnesses

**Decision, 2026-11-25, by the project owner**, tracked by
[moguri-dev/moguri#96](https://github.com/moguri-dev/moguri/issues/96).
Protocol 124 adds the `hosted_cloud_acp_schema` marker.

- **Providers.** Google Gemini API (`gemini`), Vertex AI (`vertex`), Amazon
  Bedrock (`bedrock`), Azure OpenAI / Foundry (`azure`), xAI (`xai`), Mistral
  (`mistral`), Groq (`groq`) and DeepSeek (`deepseek`) join the hosted providers.
  Each uses pi-ai's existing provider and catalogue, the `hosted.<provider>`
  secret slot, the `models.hosted.*` commands and normal budget reservation and
  accounting. Other pi-ai providers stay reachable through generic
  OpenAI-compatible endpoints.
- **Vault only.** Credentials come only from the profile's secret backend: API
  keys and Bedrock API keys. Moguri never reads Application Default Credentials,
  service-account files, AWS profiles, SSO caches or the ambient credential
  chain. An explicit per-profile opt-in for those is deferred.
- **Connection options.** Bedrock's Region and Azure's endpoint and deployments
  are non-secret settings (`hostedProviderOptions`) written only with the key.
  A generic settings write cannot change them, because they decide where the
  key is sent. Bedrock lists in-Region, `global.` and same-geography inference
  profiles. Azure lists one model per deployment, which must name a model in
  pi-ai's Azure catalogue.
- **ACP harnesses.** Antigravity Agent (`agy acp`) and Gemini CLI Agent
  (`gemini --acp`) run the user's own install over one Moguri-owned ACP version 1
  client, with the limits of D25: Local only, Unlimited budget, no Kupo roles,
  one Moguri approval per permission request and recorded cancellation. Both are
  off by default and blocked under a default-deny policy. Antigravity CLI must be
  1.5.0 or newer.
- **Terms.** Following T3 Code, which already ships an Antigravity driver, Moguri
  only launches Google's unmodified CLI, which owns its sign-in. Moguri never
  calls `authenticate`, starts or relays a Google sign-in, reads or reuses
  Antigravity or Gemini CLI tokens, calls Antigravity or Cloud Code Assist
  endpoints, or presents itself as another client (Antigravity Additional Terms
  §6, checked 2026-11-25). Ambient Google credentials are dropped from the
  agent's environment.
- **Rejected.** `@agentclientprotocol/sdk` 2.x, whose builder API changed and
  which would add a bundled dependency for a few JSON-RPC methods. Selecting
  `allow_always` permission options, which would grant beyond one Moguri
  approval. A private `GEMINI_HOME` with a Moguri-relayed sign-in, as T3 Code
  does, which would make Moguri part of the Google sign-in flow.

## D80. SendBox's repository move

**Decision, 2026-11-26.** No protocol change; `@moguri-dev/sdk` 0.32.0-alpha.7.

- **Move.** SendBox moved from `mbianchidev/sendbox` to `sendbox-dev/sendbox`, so
  D75's "SendBox stays at mbianchidev/sendbox" no longer holds. GitHub now
  answers the old download path with a 301 to `github.com/sendbox-dev/sendbox`,
  and the old API path with a 301 to `api.github.com/repositories/<id>`.
- **Identity.** The pinned vendor identity stays `mbianchidev/sendbox`. It is
  a protocol literal in Sandbox receipts, so existing qualifications stay valid.
  The archive is still checked against its pinned SHA-256 and exact byte count.
- **Downloads.** Release packaging follows the move redirect only to the same
  release asset on `sendbox-dev/sendbox`. The in-app SendBox updater resolves
  the repository to its immutable `/repositories/<id>` alias, following one
  same-origin hop like the Moguri updater (D75). It accepts only
  `mbianchidev/sendbox` or `sendbox-dev/sendbox`, then reads releases and assets
  through the ID path. Any other destination or name is refused and nothing is
  downloaded.

## D81. Reading SendBox at its new name

**Decision, 2026-11-26.** No protocol change; `@moguri-dev/sdk` 0.32.0-alpha.8.

- **Direct reads.** D80 depended on GitHub's move redirects, which stop if a
  repository is created again at `mbianchidev/sendbox`. Packaging now downloads
  the pinned v0.2.7 archive from `github.com/sendbox-dev/sendbox`, and the
  in-app updater reads `api.github.com/repos/sendbox-dev/sendbox`. A further
  move still follows D80's single same-origin hop to `/repositories/<id>`,
  and both names stay accepted. The archive is still checked against its pinned
  SHA-256 and exact byte count. Builds from alpha.7 and earlier keep working
  through the redirects.
- **Attestation.** GitHub no longer returns v0.2.7's provenance through
  `--repo` for either name; the attestation is indexed under the original
  owner. Sandbox qualification therefore verifies with `--owner mbianchidev`
  and keeps the exact pins: signer workflow
  `mbianchidev/sendbox/.github/workflows/release.yaml`, tag `refs/tags/v0.2.7`,
  source commit `00ae8b85` and GitHub-hosted runners. Releases from
  `sendbox-dev/sendbox` (v0.2.8 onward) are signed by that repository's
  workflow; pinning one needs its own reviewed qualification.
- **Identity.** The pinned vendor identity stays `mbianchidev/sendbox`, as in D80.

## Still open

Earlier SendBox releases were qualified and superseded; their receipts are
not current evidence and do not change D10's production admission
requirements. No Local fallback or production readiness is enabled by them.

- Package manager and monorepo tooling.
- Protocol schema tool and code generation. `pi-ai` already uses TypeBox.
- SQLite driver: `better-sqlite3` or Node.js's built-in `node:sqlite` module.
- How the service and runtime are packaged for the CLI and the desktop app.
- Linux package formats.
- Default kupo classifier, evaluated candidate pools, quality gates, and per-pattern limits.
- Decision-provider thresholds and bounded delegation presets; a concrete model is chosen by the user or a valid saved default after discovery, not silently before setup.
- Remote worker lease, reconnect, and orphan-cleanup behavior under peer loss, to be settled in Phase 0.
- Attachment size/context limits and telemetry quality thresholds for enforceable token/USD budgets.

**Settled for the initial checkpoint:** npm with an exact-version lockfile;
TypeBox for command/IPC validation; Node's built-in `node:sqlite` with WAL,
`synchronous=FULL`, numbered transactional migrations and one service writer;
OpenTUI 0.6.6 on a bundled Node 26.12 runtime; Electron 44 with a same-origin
`moguri://app` HTTP proxy and authenticated loopback WebSocket; native OS keyring
credentials via `@napi-rs/keyring`. Packaging uses `@electron/packager`.
Development macOS artifacts are not notarized releases. Folder attachments,
images, external references and snapshotted default inheritance follow D19.
Estimated finite caps and immutable profiles follow D25/D26. Exact billing,
routed wind-down and decision-model qualification remain open.

The development app deliberately uses unpacked application files (`asar: false`):
the external pinned Node runtime must execute the service/worker and load their
native dependencies through ordinary filesystem paths. An ASAR containing those
entrypoints is not executable by a standalone Node process.

## Sources

- [B]: Moguri implementation specification.
- [I]: README.
- [A]: Contributor instructions.
- [L1]: OpenTUI core README: React and Solid renderers; Bun 1.3.14+ or Node.js 26.4+.
- [N1]: Node.js release schedule: 26.x scheduled for LTS on 2026-10-28.
- [P1]: `pi-ai` README: GitHub Copilot OAuth and OpenAI-compatible endpoints.
- [R1]: napi-rs (MIT).
- [R2]: `process-wrap` README: process groups, sessions and Job Objects (Apache-2.0 or MIT).
- [R3]: WezTerm `portable-pty` crate (MIT).
- [R4]: gitoxide crate status: status and diffs supported; push and checkout orchestration not yet.
- [R5]: ripgrep crates, including `ignore` and `grep`.
- [R6]: OpenAI Codex repository, primarily Rust.
- [X1]: Electron release timelines and support policy.
- [S1]: SendBox README: VM runtimes, custom agents, prerequisites, workspace and credential boundaries.
- [S2]: SendBox integration contract: CLI, YAML policy, custom guest executables, headless JSON events, and MCP brokers.
- [H1]: GitHub's public HydraFusion design: single, cascade, critique/revision, bounded execution, and complete accounting.
- [J1]: TypeSafe AI's official Jev introduction: System One models produce typed decisions, not chat.
- [J2]: Official Jev API: endpoint, state/questions/answers, question types, confidence fields, usage, and errors.
- [J3]: Official Jev model/version documentation: limits, aliases, and resolved versions.
- [LY1]: Laya README at the reviewed source commit: architecture, checkpoints, installation and documented limitations.
- [LY2]: Laya HTTP contract at the reviewed source commit: endpoint, routing, confidence, truncation, usage and strict-mode behavior.
- [LY3]: Laya sequence/head renderer at the reviewed source commit: state window and instruction/option caps.
- [LY4]: Laya inference implementation at the reviewed source commit: exact per-question row usage and zero generated output.
- [LY5]: Laya HTTP implementation at the reviewed source commit: inference executor, cancellation, health and request handling.
- [LY6]: Laya opt-in revision and artifact-digest verification at the reviewed source commit.
- [LY7]: Upstream macOS setup and measurements at the reviewed source commit, not Moguri qualification.
- [LY8]: Laya PyPI metadata, checked 2026-10-26; published release 0.4.15 versus reviewed source declaration 0.4.16.
- [LY9]: Laya Apache-2.0 source license at the reviewed source commit; model-card declarations are linked in the evaluation.

[B]: ../implementation.md
[I]: ../../README.md
[A]: ../../AGENTS.md
[L1]: https://github.com/anomalyco/opentui/blob/f8f608e2b9a41685d613a1156708ff06c826c3ce/packages/core/README.md
[N1]: https://github.com/nodejs/Release/blob/72fdab20216c5f04e0a0fe72a225c2504e9f2b42/README.md
[P1]: https://github.com/earendil-works/pi/blob/c268154ca1171c2f9eefe75d3d7372a68aada2d5/packages/ai/README.md
[R1]: https://github.com/napi-rs/napi-rs/tree/57a539a3d2daff8fcadad20565a5af31db8d949c
[R2]: https://github.com/watchexec/process-wrap/blob/ca45003a831ac125e6673b8759430e5ef33cc1db/README.md
[R3]: https://github.com/wezterm/wezterm/tree/e2a98e1b8af156988ad0ac778658ac27b60a55fb/pty
[R4]: https://github.com/GitoxideLabs/gitoxide/blob/ad0202e3ab396d752a56664001c134f48d834177/crate-status.md
[R5]: https://github.com/BurntSushi/ripgrep/tree/3fce3b5bb0236da2df6d99672afb8a719642eca7/crates
[R6]: https://github.com/openai/codex/tree/ce0323f2f2d3b25e82806cd555237da3db4e1897
[X1]: https://www.electronjs.org/docs/latest/tutorial/electron-timelines
[S1]: https://github.com/mbianchidev/sendbox/blob/5c6f352b0e3e9bf8568325789d5289ca81d606e0/README.md
[S2]: https://github.com/mbianchidev/sendbox/blob/5c6f352b0e3e9bf8568325789d5289ca81d606e0/docs/integrations.md
[H1]: https://github.blog/ai-and-ml/github-copilot/project-hydrafusion-frontier-quality-via-multi-model-orchestration/
[J1]: https://docs.typesafe.ai/introduction
[J2]: https://docs.typesafe.ai/api
[J3]: https://docs.typesafe.ai/models
[LY1]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/README.md
[LY2]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/docs/http-api.md
[LY3]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/laya/common.py#L157-L278
[LY4]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/laya/agent.py#L1524-L1574
[LY5]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/laya/serve.py#L1200-L1492
[LY6]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/laya/revisions.py
[LY7]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/LOCAL_SETUP.md
[LY8]: https://pypi.org/pypi/laya/json
[LY9]: https://github.com/NandhaKishorM/laya/blob/b9fe351ce81e2d974bca2bf219c1e4030c0a05ea/LICENSE

## D82. Agent branch renames and naming before work

**Decision, 2026-11-27.** No protocol change; `@moguri-dev/sdk` 0.32.0-alpha.9.

- **Renames.** A branch rename made inside a managed worktree, such as an
  agent's `git branch -m`, is adopted rather than blocking every later effect.
  Git's reflog must chain the rename from the recorded branch, the recorded
  branch must be gone, the new name must not be a protected main branch, and
  the root, repository and base ancestry must be unchanged. Reviewed Git
  operations that are running or partial and uninspected keep ownership. A
  switch to another branch still blocks. See
  [managed workspaces](managed-workspaces.md).
- **Naming.** First-topic naming runs before the first solver call, so a chat
  is named while the agent works, even when the first turn later fails. It
  falls back to after the first reply only when no naming model fits yet. See
  [chat titles](chat-titles.md).

## D83. Batched questions

**Decision, 2026-11-28.** Protocol 125; `@moguri-dev/sdk` 0.32.0-alpha.10.

- **Asking.** `ask_user` takes `questions`, so a model that needs several
  answers asks them in one call instead of one after another. The bound is 16
  related questions, a safety limit rather than a target. Models see only this
  form, which adds about 60 tokens to every request; the old single-question
  fields are still accepted. A one-question call behaves exactly as before.
  Each batched question keeps its own record, provenance, revision, answer
  artifact and Autopilot Max delegation; `batch` links them.
- **Answering.** Clients show a batch one question at a time with a final
  review, and `question.answer_batch` records every answer or skip in one
  commit. The model gets one result for the whole batch, so it never acts on a
  partial set. A single-question answer cannot settle part of a batch. An
  automated technical answer can settle one batched question; the user then
  sends the rest.
- **Unsent answers.** `question.draft` saves the user's unsent choice as a
  durable `question.draft_saved` event with its own `draftRevision`, so desktop
  and TUI share it across client reloads. A service restart still interrupts the
  turn and cancels its open questions (D23).
- **Migration.** Step 125 adds the `question_batches_schema` marker; batched
  questions or saved drafts cannot be relabelled as pre-125 history.

## D84. Session group overview and Stop group

**Decision, 2026-12-01.** Protocol 126; `@moguri-dev/sdk` 0.32.0-alpha.13.

- **One aggregate.** The service computes a group's overview from retained
  `session.organized`, `session.deleted`, turn and `budget.recorded` events and
  the canonical budget ledger, and exposes it through one query, so desktop,
  TUI and CLI show the same numbers. No usage or membership state is
  duplicated in new events.
- **Membership windows.** A call counts for the group its chat was in when the
  call was admitted, and running time is clipped to membership. A chat moved in
  counts from that moment; a chat moved out or deleted stops counting when it
  leaves and keeps its history on the chat. Group totals are the exact sum of
  per-chat totals; unknown and unpriced calls are counted, never zeroed.
- **Stop group.** One reviewed command binds the exact member set through a
  digest of the membership revision and member IDs. The service records the
  request, stops each member through the existing `session.stop` path and
  records each member's outcome separately. Outcomes derive from the member's
  own turn result, so partial cancellation is reported as failed, never as
  success. A restart mid-stop records the missing members as not stopped and
  replays nothing. Moving chats into or out of a group while its stop settles
  is refused.
- **Not included.** No orchestrator session, group budgets or caps,
  group-level persona tagging, or groups across projects.
- **Migration.** Step 126 adds the `session_group_stop_schema` marker; Stop
  group events cannot be relabelled as pre-126 history.

## D85. Every merge ships a stable release

**Decision, 2026-12-02.** No protocol change.

- **Stable from 0.32.0.** Moguri is usable software, so releases are no
  longer previews. This change itself releases `0.32.0`, published as
  `latest`; every later merge ships a patch.
- **Patch per merge.** Each merge to `main` that does not change the version
  gets a `release: X.Y.Z` patch bump PR that the Auto release workflow opens,
  squash-merges and tags; a merge that changed the version is tagged as it is.
  The workflow token cannot push to `main` (the ruleset requires a PR) and its
  tags never trigger workflows, so the bump goes through a PR and the tag
  dispatches `release.yml`.
- **Markdown only, 2026-12-25.** A merge that only changes `*.md` files runs no
  CI and ships no release. Its text reaches the package with the next release.
- **Other bumps.** Minor, major and exact versions are cut by hand with
  `scripts/release.mjs`, which runs the full checks and merges the release PR.
- **Build identity.** `SDK_BUILD` carries the exact version and full commit,
  and `/about` shows it with the protocol version.
- **npmjs, 2026-12-22.** The owner approved publishing the SDK to npmjs, so
  third-party apps install it without a token (#15). The first publish is by
  hand; then `release.yml` publishes the same tarball through npm trusted
  publishing, with no stored token. GitHub Packages stays for Moguri's own
  clients.

## D86. Phone gateway over Tailscale Serve

**Decision, 2026-12-03.** Protocol 127. Part of moguri-dev/moguri-mobile-client#3;
design in moguri-dev/moguri-mobile-client#1.

- **Separate listener.** The phone reaches a second HTTP/WebSocket listener on
  `127.0.0.1` (default port 47831), never the main service port or its
  full-authority token. It is off by default. Moguri never enables Tailscale
  Funnel or changes Tailscale configuration; it only shows the
  `tailscale serve` command for the user to run.
- **Root-owned, profile-bound.** Settings (on/off, port, allowed Tailscale
  logins) are root-owned like the virtual disk, because one machine has one
  listener. Each pairing code and device is bound to the profile that issued
  it, and a device only reads and acts in that profile.
- **Three checks per request.** An allowed `Tailscale-User-Login`, a live
  device token, and the same login and profile the device was paired with.
  Identity headers alone are refused, because any local process can forge them
  on loopback. Cross-site `Origin` headers are refused.
- **Secrets.** Pairing codes are 8 characters, single use, valid for five
  minutes and kept only in memory; ten wrong guesses burn every open code. The
  command receipt for `application.phone.pair` stores the expiry with a null
  code. The service keeps only the SHA-256 digest of each device token, so no
  secret-backend entry is needed and a leaked store cannot recreate a token.
- **Scope.** A phone may send `draft.save`, `message.send`, `queue.send-now`,
  `session.stop`, `approval.respond` (never with `remember`),
  `question.answer`, `question.answer_batch` and `attention.acknowledge`. The
  list lives in the protocol (`PHONE_COMMAND_TYPES`) and is checked before
  schema validation. Settings, permissions, policy, credentials, autonomy,
  Envs and terminals stay out of reach. Since D92 a phone may also start a
  chat (`session.create` with only a project, title and workspace mode).
- **Provenance.** Before a phone command runs, the gateway records
  `application.phone_command_admitted` with the device, profile, command ID,
  type and digest. A resent command ID returns its receipt and is not admitted
  or applied again.
- **Revocation.** Revoking a device (from the computer or the phone itself),
  removing its login from the allowlist or turning the gateway off closes its
  event sockets with code 1008 at once. Reconnects replay events, never
  commands.
- **Not included.** The end-to-end relay for users without Tailscale, Web Push
  and real-device Serve measurements; the desktop Settings page follows in the
  desktop repository.
- **Migration.** Step 127 adds the `phone_gateway_schema` marker; phone gateway
  events cannot be relabelled as pre-127 history.

## D87. Agent harness follow-through and first-turn names

**Decision, 2026-12-03.** Protocol 128.

- **Names from the running model.** Claude Agent chats are not named by
  Moguri's title role. The harness worker runs one tool-less, unsaved
  `claude -p` call with the session model on the first turn and reports
  `agent.title_reported`. The projection applies it only at the expected title
  revision, so a user rename always wins, and its usage joins the harness
  estimate.
- **Steer means interrupt.** Harness turns cannot take input mid-turn, so a
  steer stops the turn and sends the steer with a note to continue the earlier
  work. A repeated Claude Code init for the same native session is adopted once.
- **Follow-through.** Every harness and Moguri prompt asks the agent to finish
  what it starts, use native file tools instead of heredocs, and ask the user to
  import or create a project before working outside its root. A background
  command that finishes while the chat is idle starts a `command` lifecycle
  follow-up (at most three per round, one per job), so "I'll continue when the
  build finishes" is kept.
- **Guard.** The script-command guard skips heredoc bodies and redirect
  targets, so `mkdir -p x && cat > x/a.ts <<EOF` is not flagged as a script.
- **Unavailable defaults.** A saved default model that discovery no longer
  offers falls back to the most recent chat's offered model, effort and context
  window, recorded with source `last-used` so clients can offer to save it.
- **Projects.** Adding a path that is the same repository as an existing
  project (same Git common dir or origin) reuses that project instead of making
  a `-2` copy.
- **Migration.** Step 128 adds the `harness_titles_schema` marker; title reports
  and command follow-ups cannot be relabelled as pre-128 history.

## D88. GenAI-aware OTLP export and dashboard insights

**Decision, 2026-12-05.** Protocol 129 (moguri-sdk#42, moguri-sdk#43; from
moguri#136, agento11y integration).

- **No agento11y dependency.** Moguri stays a plain OTLP producer. Reviewed
  disclosure 3 adds opt-in OpenTelemetry GenAI attributes plus agento11y's
  `agento11y.record` marker on model spans, OTLP/HTTP protobuf, and collector
  path prefixes (`/otlp`), so agento11y, Grafana Cloud or any GenAI-aware
  backend ingests Moguri directly. GenAI attributes are added only for models
  in a provider's public catalogue; prompts, outputs and paths never leave.
- **Insights are service aggregates.** Per-session cost, workspace ranking,
  languages (extension only), skills and linked-PR outcomes come from
  `dashboard.overview` so desktop, TUI and CLI show the same numbers. Unknown
  stays unknown: PR-less sessions are not "unmerged", and direct pushes are
  not inferred.
- **Policy dry run.** `permissions.check` evaluates the real authorization path
  without recording or approving anything. It is advice, not a grant.
- **Migration.** Step 129 adds the `otlp_genai_schema` marker; disclosure-3
  export history cannot be relabelled as pre-129 lineage.

## D89. Tokenless updates, bounded install request, branch-change reconcile

**Decision, 2026-12-07.** Protocol 130 (moguri-sdk#50).

- **No update token.** Moguri releases are public, so the updater always reads
  them anonymously. The token APIs (`application.updates.setToken`,
  `credential()`, the `update-token` request, `UpdateStatus.credential` and
  `/updates token-help`) are removed. The service deletes a token saved by an
  earlier version from the keychain at startup; a keychain failure is logged
  and retried on the next start, never fatal.
- **Install request.** The install request now waits up to 10 minutes instead
  of the default 20 seconds, because the service copies and verifies the whole
  bundle before replying. If the client disconnects before the reply is
  written, the service disconnects the unarmed installer (which records a
  partial journal and exits without touching the app) and records the install
  as failed, so later update checks are not blocked by a pending install.
- **Branch changes in managed worktrees.** A branch change made inside the
  worktree (rename or switch) is adopted automatically while the recorded base
  commit stays in the branch's history, so a session that moves to a new
  branch keeps its PR attached. Reconcile is the manual path: it also works on
  partial worktrees and adopts a branch that left the base, recording the merge
  base. Detached HEAD, protected branches, another repository or a replaced
  directory still block. The inspection diagnostic names what changed.
- **Ask Moguri.** `session.create` with `reference: "moguri"` starts a
  project-free Local chat homed in a private copy of the docs and code the app
  bundles (`Contents/Resources/moguri-reference`, or `MOGURI_REFERENCE_DIR`
  in development), copied once per version under the state directory. It is
  an ordinary single-root chat, so every harness, Claude Agent included, can
  run it, and it never sees a project folder.
- **Sessions in other projects.** A Local session can start a linked session
  in another project (`session.project.spawn`, or the `start_project_session`
  tool). The tool always asks the user, even under automatic approvals or an
  allow rule (D111 allows it when the user's prompt names the project). The link is a user-origin parent/child coordination link, so
  the parent can message and wait for the child like any other child. When
  both projects share a group, the child is a group-level session over the
  group's folders. Since D91 agent harnesses get the same tool.
- **Run and cleanup scripts.** `repo.runScript` and `repo.cleanupScript` name
  existing project scripts. `project.runners` suggests start commands from
  root manifests (package.json dev/start/serve, Makefile targets, Python,
  Cargo, Go, Docker Compose) without running anything. Removing a Local
  session runs the cleanup script in its root first (5 minute limit) and keeps
  the session if it fails, unless the caller passes `skipCleanup`.
- **Migration.** Step 130 adds the `tokenless_updates_schema` marker. No stored
  row changes shape. Run/cleanup settings and cross-project links refuse a
  pre-130 lineage.

## D90. Autopilot runs commands without asking

**Decision, 2026-12-07.** Owner request. No protocol change.

- With automatic approvals (Autopilot and Autopilot Max), commands run without
  a prompt, including scripts, interpreters and shell expressions that the
  script-review guard sends to review in other modes. This applies to
  Moguri's own loop and to harness Bash calls (Claude Agent, Codex).
- A command still asks when it changes things beyond the project:
  administrator commands (`sudo`), Homebrew/MacPorts/App Store or system
  installs, global package and tool installs (`npm -g`, `cargo install`,
  `pipx`, `pip --user`, `go install`), creating or changing a GitHub
  repository, piping a download into a shell, and installing background jobs
  (`launchctl`, `crontab`). An exact allow rule for the command skips the
  prompt; deny rules, read-only mode and the default deny policy still win.

## D91. Agent harnesses start sessions in other projects

**Decision, 2026-12-08.** Owner request. Protocol 131.

- **Tool.** Claude Agent, Codex Agent and ACP agents get a per-turn MCP server,
  `moguri_session`, with `start_project_session`, `wait_session`,
  `session_context` and `session_control`. The harness worker serves it on a
  unix socket in a private (0700) temporary folder, reached through a
  dependency-free stdio bridge (`dist/harness-mcp.mjs`). The control plane
  runs each call; the harness never gets a service token.
- **Rule.** The shared harness work rule tells the agent to start a linked
  session in the other project and follow its result, never to edit another
  repository from the current one, and to ask the user to import a project
  only when the tool says it is not in Moguri.
- **Policy.** Each call goes through the harness's normal approval path with
  the same Moguri subject as Moguri's own loop. `start_project_session` always
  asks (D89, changed by D111), deny rules win, and a call Moguri did not approve with exactly
  those arguments runs nothing. Codex asks through an MCP elicitation; Moguri
  answers only its own server's questions. An ACP agent may ask twice in
  Manual: once through its own permission request and once through Moguri.
- **Running turns and drafts.** The tool works while the calling turn runs and
  never reads or changes the composer draft.
- **Group fallback.** When a group-level session cannot start
  (`workspace_group_unqualified`, `project_read_only`, or a harness model that
  cannot run groups), `session.project.spawn` starts a single-project session
  in the target project and reports `scope: "project"` with `groupFallback`
  naming the reason.
- **Workflows.** A harness turn started by a workflow (for example the
  continue workflow) now gets the same workflow guidance as Moguri's own loop,
  instead of bare text such as `/continue` that the harness would read as one
  of its own commands.

## D92. Continue after a harness usage limit, and phone chats

**Decision, 2026-12-08.** Owner request. Protocol 131.

- **Limit as an interruption.** When Claude Agent (`rate_limit_event` with
  status `rejected`) or Codex Agent (`usageLimitExceeded`, then
  `account/rateLimits/read`) ends a turn at its usage limit, the service
  records `session.interruption_recorded` with cause `limit` and a
  `limit: { harness, resetsAt, resumeAt }` record. Clients show it with the
  existing interrupted-chat Continue and Dismiss (D51), so no draft is touched.
- **Automatic continuation.** `resumeAt` is one minute after the reported
  reset. At that time the service runs Continue once per service run. It is on
  by default; `settings.interactions.continueAfterLimit: false` (`/interrupted
  limits ask`) turns it off. Dismiss, Stop or a new prompt cancel a pending
  continuation.
- **No loop.** There is no `resumeAt` when the harness gave no reset time, the
  time is already past or more than 32 days away, the limit needs money
  (Claude `overage` or `credits_required`, Codex spend controls or depleted
  credits) or a tool call in that turn has unconfirmed effects. The user then
  continues by hand. ACP agents report no structured limit.
- **Plan windows.** Claude Code's `rate_limit_event` also reports the 5-hour
  and weekly windows while allowed. The service keeps the latest of each in
  memory (`Snapshot.harnessPlanLimits`), and clients show them in place of an
  unlimited Budget (`sessionPlanLimits`). They are the harness's own report,
  not Moguri accounting, and never change a budget. The experimental
  `get_usage` control is not used.
- **Queued prompt edits.** Editing or removing a queued prompt failed with
  `revision_conflict` whenever another prompt left the queue while the editor
  was open, because clients send the whole-queue revision they opened with.
  The projection now keeps the revision at which each item last changed
  (`Session.queueItemRevisions`, derived, never stored), and those commands
  conflict only when that item changed. Reorder keeps the strict check.
- **New chat filter.** `sessionNavigationStatus` returns `new` for an
  unarchived chat with no messages, nothing queued or running and an empty
  draft.
- **Phone chats.** A paired phone may send `session.create` with only
  `projectId` (a project ID or null for a free chat), matching the mobile
  client's scope. The new chat uses the saved defaults; title, workspace mode,
  overrides, groups, folders and `reference` stay on the computer. The phone
  scope also gains `queue.add` (without `client`), `queue.edit` (text only),
  `queue.reorder` and `queue.remove`; see `phone-gateway.md`.
- **Migration.** Step 131 adds the `harness_limits_schema` marker. Limit
  interruptions and the setting refuse a pre-131 lineage.

## D93. Worker image on GitHub-hosted runners

**Decision, 2026-12-08.** Owner request. No protocol change.

- **Build.** `prepare-worker-image.mjs --build --builder docker --archive
  PATH --receipt PATH` builds the same Containerfile from the same
  digest-pinned Node base on a linux/arm64 runner with docker buildx
  (`--no-cache`, BuildKit in a digest-pinned container, no provenance or SBOM
  attestations) and exports an OCI archive. It rewrites the archive with the
  one-entry image index Apple Containerization identifies images by, then
  verifies it like a consumer would before writing the receipt.
- **Consume.** `prepareSandboxDistribution({ prebuiltImage: { archive,
  receipt, digest } })` (CLI: `--worker-archive --worker-receipt
  --worker-digest`) verifies the caller's expected digest, the receipt's
  status, protocol and exact SDK payload, the archive size and SHA-512, every
  OCI blob, linux/arm64, the launch configuration and each payload file inside
  the layers (links, whiteouts and replaced folders are refused). It then
  writes the combined worker plus pinned Apple init archive itself, so no
  Apple `container` CLI, service or VM is needed. Without `prebuiltImage` the
  local Apple container path is unchanged.
- **Hosted macOS.** A probe on GitHub-hosted `macos-15` and `macos-26`
  (`kern.hv_support: 0`) showed Apple `container` 1.7.1 does start with
  `--disable-kernel-install`, and `image load`, `list`, `inspect`, `save` and
  the init image pull and save all succeed without virtualization. Moguri
  still uses the CLI-free assembly there, which needs no install or
  administrator rights.
- **Proof.** `.github/workflows/sandbox-distribution.yml` builds on
  `ubuntu-24.04-arm`, then assembles and re-verifies on `macos-15` with Apple
  `container` absent. It has `contents: read` only, SHA-pinned actions, and
  publishes no image or package; the image passes between jobs as a one-day
  workflow artifact. Runtime VM qualification stays separate; no runner proves
  it. No SendBox change was needed.

## D94. PR observation that works for private and renamed repositories

**Decision, 2026-12-10.** Owner request. Protocol 131 (unreleased, so no new
version): additive `PullRequestLink.checks`/`movedTo`, `Session.prDetected` and
the `session.pr_detected` event; the 131 lineage check refuses those events in
older state.

- **Why it failed.** The background observer read with the project setting,
  whose factory default is `public`. Private repositories then answered 404,
  or 403 once the unauthenticated rate limit ran out (`remote_failed`). The PR
  view (`session.pr_status`) already used the controller's GitHub CLI account,
  so the two disagreed. The observer keeps the project setting first and uses
  the PR view's account only after that read fails; see `docs/sdk.md`. Candidate
  cleanup's own fresh merge reads are unchanged.
- **Renamed repositories.** GitHub answers 301 for a moved repository and the
  CLI follows it, so the returned `html_url` named the new owner and failed the
  exact-URL check. A response for the same PR number at GitHub's own new URL is
  accepted and recorded as `movedTo`; owner/name compare case-insensitively.
  Credential-free reads follow one same-origin redirect.
- **CI without a watch.** Each open-PR observation also reads the head's check
  runs and commit statuses and records counts.
- **Reviewed-source digests** cover the source, account, durable root binding
  (no boot-scoped device) and the item's identity, text, state, draft and
  branches. Live fields GitHub recomputes (merge state, readiness, CI
  conclusion, head SHA, counts, labels, update time) are excluded. Including
  them made "The reviewed PR or exact account changed" appear while CI ran.
- **Folder projects.** A PR or issue session in a read-only folder project is
  reviewed on the base checkout and then starts in a new default worktree. The
  projection now accepts that origin (`workspaceId` null with
  `workspaceOrigin: "default-worktree"`) instead of reporting a corrupt binding.
- **Automatic links.** See `session.pr_detected` in `docs/sdk.md`. Detection is
  read-only evidence and never authorizes a push, merge or review.
- **Process cleanup.** macOS answers EPERM when signalling a process group whose
  leader already exited; that is no longer logged as unconfirmed cleanup.


## D95. Batched streamed text, stream compaction and dated service.log lines

**Decision, 2026-12-10.** Owner request (slow service with an 800 MB
`state.sqlite`). No protocol or schema version change: event types and payloads
are unchanged, and the compaction watermark lives in `retention_metadata`.

- **Batching.** The service no longer commits one `assistant.delta` per model or
  harness chunk. Text for the same session and step is joined for up to 100 ms,
  and any pending text is committed before every other event and on shutdown,
  so order relative to `model.completed`, tool calls and cancellation is
  preserved. A crash can lose at most the last 100 ms of streamed preview text;
  the completed reply is still recorded by `model.completed`/`agent.message`.
- **Startup compaction.** Once at least 2,000 deltas follow the last watermark,
  startup deletes the redundant `assistant.delta` rows of steps whose final text
  is already recorded later in the log, keeping one fragment per step. Steps
  without a completion (stopped, failed, interrupted) keep every fragment
  because their partial text is the only record. The pass reads only event
  headers, re-creates the append-only trigger and vacuums, like the polling
  compaction in `docs/architecture/startup-responsiveness.md`.
- **Not compacted.** `operation.recorded` (accounting and cancellation
  evidence) and `draft.saved` (draft revisions and their checks) stay complete.
- **service.log** lines are prefixed with an ISO-8601 UTC timestamp, including
  continuation lines. Embedded runtimes keep the host's console untouched.

## D96. Claude Agent context filling and compaction

**Decision, 2026-12-10.** Owner request. Protocol 131 (unreleased): optional
`agent.usage.usage.contextTokens`/`contextWindow`, the `agent.compacted` event
and `Session.agentContext`; the 131 lineage check refuses them in older state.

- **Filling** is the usage of the turn's last main-agent API call (input, cache
  reads, cache writes and output), which is what the next call starts from.
  Subagent calls run in their own context and never count. The window is the
  `contextWindow` Claude Code reports for that model in the result's
  `modelUsage`; when it is missing the projection keeps the last known window.
- **Recorded once per turn.** Filling is not committed per API call so a long
  turn adds one value, not one event per call (see D95).
- **Compaction** (`system/compact_boundary`, automatic or `/compact`) is
  committed at once as `agent.compacted { trigger, preTokens }` so clients can
  show it during the turn. It clears the known filling until the next report.
- **Costs stay distinct.** Per-turn and per-session token totals and the
  harness's USD estimate remain on the estimate side of retained telemetry;
  nothing here is provider-reported or billed cost or a budget entry.

## D97. Group chats work across every repository in their own worktrees

**Decision, 2026-12-10.** Owner request, moguri-dev/moguri#146 (SDK part).
Protocol 131 (unreleased): `ManagedWorkspace.group`, `SessionRepository.workspaceId`
and `Session.groupRoot`; the 131 lineage check refuses them in older state.

- **Authorization.** A user's prompt in a group chat authorizes work in every
  repository the chat captured. A member's workspace mode (worktree or original
  checkout) never blocks a Local group chat: every Git member gets a managed
  worktree. Synced read-only Git members join the same way and their original
  folder stays read-only. Autonomy, approvals, deny rules, allowed Envs, budgets
  and push/merge rules still apply.
- **Layout.** `<state or virtual disk>/profiles/<id>/groups/<sessionId>/<folder>`,
  one folder per member, private and user-owned. Worktrees are created on a new
  branch from the member's main branch with hooks, filters and submodule fetches
  disabled, exactly like single-project worktrees.
- **Non-Git members** cannot have a worktree. A writable one keeps its original
  folder (Moguri's loop reaches it by `repository`, as before); a read-only one
  is refused. A group with a non-Git member does not get a harness, because the
  member is outside the group folder.
- **Failure.** Members are prepared in order; the first failure refuses the chat
  (`workspace_group_member`, naming the repository) before any session exists.
  Prepared and partial worktrees stay as ordinary managed workspaces to inspect,
  reconcile or remove; nothing is retried, and no original checkout is used.
- **Restart.** The session records each member's worktree ID, path and inode and
  the group folder's identity. A restart during preparation leaves `creating`
  worktrees `partial` (existing recovery) and no session.
- **Harnesses.** Claude Agent runs with the group folder as its working directory
  and gets the repository list, branches and the authorization in its system
  prompt; each path it uses is authorized as the member it falls in. Codex and
  ACP agents keep refusing group chats until qualified (superseded by D101).
- **Not yet.** A worktree group chat stays Local. Adding a repository to an
  existing group chat, a typed "can this group start" check, and per-repository
  PRs are follow-ups (done in D101 and D111); existing group chats keep their captured original roots.

## D98. Slow commands and network reads are waited for, not failed

**Problem.** Clients gave every command 20 seconds. Commands that create
worktrees, clone or start a group chat legitimately run for minutes, so their
reply was dropped and the user saw "did not acknowledge this request",
"Signal timed out" or "has no confirmed outcome" while the service went on to
commit the change. A dropped reply also left desktop create buttons disabled.
GitHub and Kanban reads shared the 30-second deadline of local reads although
they run several authenticated requests in sequence.

**Decision.**

- **Commands.** `COMMAND_TIMEOUT_MS` (10 minutes) is the client's reply wait
  for `/v1/commands`. Other requests wait 60 seconds. A reply that is still
  lost is settled from the command receipt: while the service reports the
  command `pending`, the client keeps reading the receipt for up to
  `COMMAND_RECEIPT_WAIT_MS` (2 minutes) and returns the original result once
  it commits. The command is never sent twice.
- **Reconnect.** `command()` waits up to 30 seconds for a dropped event
  connection to return before refusing with `disconnected`; nothing is sent
  while disconnected.
- **Reads.** `queryTimeoutMs(type)` gives `github.*`, `linear.*`, `kanban.*`
  and `marketplace.*` reads `NETWORK_QUERY_TIMEOUT_MS` (90 seconds). Local
  reads keep 30 seconds. Service and clients use the same function.
- **Errors.** A missed client deadline is `request_timeout` with a readable
  message; a caller's own abort stays an `AbortError` for the caller to
  discard.
- **CI reads never ask.** `github_read` and one literal read-only `gh`
  command (`gh pr checks|view|status|list|diff`, `gh run view|list|watch`,
  `gh workflow view|list`, `gh api` GET on Actions, check and pull request
  paths, optionally piped into text filters) are allowed at every autonomy
  level (`native:ci-read`). Claude Code's sandbox may reach `github.com` and
  `api.github.com` without a prompt. Deny rules and a deny default still win.
- **Skills on harnesses.** A prompt with a user-selected skill is admitted by
  agent harnesses; the skill's whole body travels in the prompt as
  `<user-selected-skill>`. Before, such a prompt stayed in the queue.
- **Extra worktrees.** A session may create a Git worktree of its own only at
  `$HOME/.moguri/worktrees/<repository>/wt-<topic>`. The service enforces it:
  every Local `git worktree add` (native command tool and agent harness
  shells alike) is parsed, and any other target, a relative path or a path
  that is not one literal value is denied by policy at every autonomy level.
  `MOGURI_WORKTREES_DIR` moves the folder; a setting follows with the next
  protocol version. The service records which session created which worktree
  and, when that session is archived or deleted, removes the ones with no
  uncommitted or untracked work; others stay and are logged. Agent harnesses and the
  round wrap-up are told the same; Moguri models learn the path from the
  denial, which keeps their system prompt short. Moguri's own managed session worktrees
  are unchanged.

## D99. Worktree modes, saved filters and video settings

**Decision, 2026-12-13.** Owner request. Protocol 132: optional
`settings.workspace`, `settings.savedFilters`, `settings.video` and
`ManagedWorkspace.placement`; step 132 adds the
`workspace_preferences_schema` marker and the lineage check refuses those
values in older state.

- **Modes.** `settings.workspace.mode` decides where a session works on a Git
  project. `home` (default) creates the session worktree at
  `<worktreesFolder>/<repository>/wt-<topic>`, `worktreesFolder` defaulting to
  `$HOME/.moguri/worktrees`. `repository` creates it at
  `<repository>/.moguri/worktrees/wt-<topic>`; `.moguri/` is added to the
  repository's `info/exclude` at once and to the worktree's `.gitignore`, so
  the first pull request carries the entry. `direct` works in the
  repository's own checkout on local branches. A project's own
  `repo.workspaceMode` still wins for that project, and projects from a
  workspace folder always get a worktree.
- **Placement.** A placed worktree records `placement { kind, parent }` and
  must stay at `<parent>/wt-…`; a restored worktree returns to its own path.
  Moguri's virtual disk, when on, still holds new worktrees. Group chat member
  worktrees stay in the state folder (D97). A service started with an
  explicit `MOGURI_STATE_DIR` and no `MOGURI_WORKTREES_DIR` keeps worktrees
  inside that state folder unless Settings names a folder.
- **Agent-made worktrees.** The D98 policy follows the setting: the allowed
  target is `<worktreesFolder>/<repository>/wt-<topic>`, plus
  `<repository>/.moguri/worktrees/wt-<topic>` in `repository` mode.
- **Stale cleanup.** A recorded agent-made worktree with no uncommitted or
  untracked work that nothing touched for `staleWorktreeDays` (default 14, 0
  off) is removed when any session is archived or deleted. Session worktrees
  keep their archive cleanup (D46).
- **Saved filters.** `settings.savedFilters` holds up to 100 named session
  searches (`id`, `name`, `query`) for clients to offer again.
- **Video.** `settings.video` holds the frame rate (default 5 FPS), frame cap
  (default 120) and audio transcription switch for video attachments.
- **Temporary folder.** Unless `settings.workspace.scratch` is false, each
  Local session may also use its own folder under the system temporary
  directory (`<tmp>/moguri/<session>`). File tools accept paths inside it,
  Claude Agent gets it as an additional directory, and it is removed when the
  session is archived or deleted.
- **Update progress and patching.** `UpdateStatus.progress` reports the live
  phase (`checking`, `downloading`, `patching`, `verifying`), bytes and
  percent; it is never stored. With an installed app, the updater reads the
  release archive's index by byte range, copies every file whose path, size
  and CRC-32 match the installed one, and fetches only changed files. The
  staged tree must match the release bundle digest exactly as before. When
  ranges are refused, a patch would take more than 300 requests or fetch 80% of
  the archive (D135), or anything fails, the whole archive is downloaded and
  verified.
  The index is read in at most two requests; until it is compared,
  `patching` reports no total. Nothing limits an update's total duration: a
  request fails only after 30 seconds without data. A byte range that drops,
  stalls or outlives GitHub's signed link continues from the last received
  byte with a fresh link, for up to five attempts without progress.
- **Agent configuration.** Moguri finds instruction, MCP, skill and command
  files in `.moguri`, `.agents`, `.github`, `.claude`, `.codex` and `.cursor`
  (repository, the folder holding it, and home) besides `AGENTS.md` and
  `mcp.json` (`project.config.discover`). Precedence: neutral files, then the
  running tool's own format, then `.moguri`, `.agents`, `.github`, then other
  tools' formats. Moguri models get the instruction files in that order after
  project instructions and AGENTS.md; a harness reads its own format itself
  and is pointed at the rest. Discovered MCP files are reported, never
  enabled by themselves.
- **Phone terminals and notifications.** The phone gateway gains two
  switches, both off by default: `terminals` (open the session's user
  terminal, type, read) and `notifications` (metadata-only needs-input,
  finished and failed signals over a live socket and Web Push). See
  [phone gateway](phone-gateway.md#terminals-and-notifications-protocol-132-d99).
- **Video attachments.** `attachment.file.add` with mode `video` (or `auto`
  on a video extension) samples the file locally with ffmpeg at
  `settings.video.fps` (default 5, lowered for long videos so at most
  `maxFrames`, default 120, and never more than 128 frames are taken), tiles
  the frames 4 by 4 into PNG contact sheets and attaches those as ordinary
  images, so every model and harness can read them. The audio track is
  extracted as 16 kHz PCM and transcribed by the local voice model into a
  separate text attachment; without a ready model the attachment says so.
  ffmpeg must be installed; nothing is uploaded for conversion.
- **Media in replies and pull requests.** `session.media` returns an image or
  video of the Local workspace (up to 24 MiB) so clients can show media a
  reply references by path. Workflow guidance tells models to reference such
  files with Markdown images, to attach before/after screenshots of UI
  changes to the pull request, and to fold them into `<details>` when there
  are more than three.

## D100. `@` mentions personas; `&` attaches project and GitHub files

**Decision, 2026-12-13.** Owner request (moguri-dev/moguri#156). `@` did two
jobs: the persona mention (D67) and the inline trigger for a project file or
folder, or a GitHub file. It now only mentions a persona.

- **Triggers.** `attachmentTriggers` gains `&` ("Project file or folder, or
  GitHub file") and `@` becomes "Persona". `parseAttachmentTrigger` returns
  `&` at a word start with a query that stops at whitespace, so `a&b` is not a
  trigger. It returns `@` only on the `personaMentions` boundary, now shared as
  `personaMentionBoundary` instead of a second regex, so `a@b`, `x/@y` and
  `foo.@bar` stay literal. A bare `@` opens persona autocomplete with an empty
  query. Session IDs (`:`), `owner/repo#N` (`#`) and the `!` shell line keep
  their precedence.
- **Autocomplete.** `matchingPersonas(personas, partial, projectId)` and
  `sdk.personas.matching` list enabled personas with mentions on that are
  scoped to every project or the chat's project, by case-insensitive handle
  prefix. They read the snapshot only; no durable state is added.
- **GitHub files.** `attachments.githubPreview` / `github` accept
  `&owner/repo/path`; the older `@owner/repo/path` input is still accepted so
  current clients keep working until they adopt `&`.
- **No protocol bump.** Trigger parsing and autocomplete are client-side SDK
  helpers. No event, snapshot field, command or query shape changes, and the
  service only widens one accepted string prefix, so `PROTOCOL_VERSION` stays
  132.

## D101. Every agent works in group chats, and group chats can grow

**Decision, 2026-12-18.** Owner request, moguri-dev/moguri#146 (follow-ups to
D97). Protocol 133.

- **Commands in group chats.** A harness subject without a path (a Bash or
  Codex command, a search with no path) is authorized as every member, each
  with its own rules; a deny in any member wins. Before, it reached the
  single-root check and was denied with "Select an explicit repository", so a
  Claude Agent group chat could edit files but never run Git or builds.
- **Codex and ACP agents.** Any harness runs a Local group chat whose members
  all have worktrees, with the group folder as its working directory and the
  same repository guidance. Codex's workspace-write sandbox also gets each
  member's common Git folder (at most 8) so commits work; a single-project
  worktree chat gets its own. Non-Git members still keep the chat on Moguri's
  own loop, and `session.create` now refuses a harness for such a group up
  front instead of failing the first turn.
- **Readiness check.** `projects.group_readiness` (read-only) evaluates the
  same rules as `session.create` without preparing anything: missing member
  folders, read-only non-Git members, harness plus non-Git member, Env, Sandbox
  setup and model availability. Clients show the blockers before the click.
- **Adding a repository.** `session.repository.add` adds one Git project to an
  idle, open Local group chat after an explicit user action. The new worktree
  goes in a free, unique folder of the chat's folder; earlier members are not
  touched, and running turns are never changed. `session.repositories_changed`
  carries the whole new set; the projection checks that every earlier member
  keeps its project, name and worktree.
- **Archive and restore.** Archive cleanup (D46) covers every member worktree:
  clean, pushed members are parked and the rest are kept with a reason.
  Restoring recreates each member at its own group path, and the chat adopts
  its new directory identity with `session.repositories_changed`
  (`restored`).
- **Not yet.** Per-repository PR linking stays a desktop concern; Sandbox and
  Remote group worktrees are unchanged.

## D102. Settings and main instructions live in `~/.moguri` and survive a reinstall

**Decision, 2026-12-19.** Owner request. Protocol 134.

The event store stays the source of truth. `~/.moguri` holds two plain files
next to it that a person can read, back up or copy to another computer.

- **`~/.moguri/settings.json`.** The service writes every profile's settings,
  its projects with their settings, the app preferences, the allowed
  environments and the global budget to this file shortly after each change and
  when it stops. Paths below the home folder are written as `~/`. The file is
  replaced in one step with mode 0600, and a link to a dotfiles folder is kept.
- **Restore.** A service that starts without any history applies an existing
  file before clients connect. Every part goes through its normal user command,
  so the same checks apply as for a change made by hand. Projects whose folder
  exists are added; the others wait as pending and get their settings when the
  folder is added. An existing installation never reads the file back on its
  own: it is imported after a preview, with the digest that was reviewed.
- **What is not in the file.** API keys, sign-ins, MCP credentials, phone
  pairings, the virtual disk, telemetry export and trust in workspace folders
  or skills. A restore lists what to connect again. It never turns on a
  provider, Sandbox, voice dictation or skill trust.
- **Edits by hand.** If the file on disk is not what Moguri last wrote, it is
  copied to `settings.previous.json` before it is replaced. The same happens to
  a file from another version, which never blocks a start.
- **Main instructions from Git.** The app preference `instructionsSource`
  (`repository`, optional `ref` and `path`, default `AGENTS.md`) makes
  `~/.moguri/AGENTS.md` follow that file. It is checked at start, every 30
  minutes and on request, with the user's own Git credentials and no prompts.
- **Offline.** The local copy is replaced only by a complete, valid file of at
  most 64 KiB. Any failure keeps it in use and shows a reason. Text the
  repository never supplied is first kept as `AGENTS.backup-<time>.md`.
- **Reach.** D99 already reads `~/.moguri/AGENTS.md` for every project. Local
  chats without a project now get it too.
- **Isolation.** An explicit `MOGURI_STATE_DIR` leaves `~/.moguri` alone.
  `MOGURI_AGENT_CONFIG_HOME` picks another home, and an empty value none.
- **Reuse.** Git, the existing commands, `runProgram` and the clone URL check.
  No new library. Migration to 134 adds a marker and changes no events.

## D103. A session can wait for CI, a release or a time, and reads the clock

**Decision, 2026-12-19.** Owner request. Protocol 134.
Contract: [waits, timers and the clock](session-waits.md).

- **A wait is a service record, not a shell.** Agents said "waiting on CI" and
  ended the turn, or left a watcher running and later read its exit code as a
  pass. `session_watch` registers a wait the service polls and that survives a
  restart.
- **The result is what GitHub said.** Every check or job by name, conclusion and
  link. Failed, cancelled, skipped, timed out, no checks and gave up are
  different verdicts, and an unreadable answer is none of them.
- **A one-off timer is the same record.** Scheduled prompts hold a user's exact
  draft and automations start new chats, so neither could resume a session with
  an agent's note. Timer scripts reuse the automation script path, with its
  trust, approval and no-replay rules. A trusted run names its timer in
  `watchId`.
- **Three causes of "you asked me to stop".** Moguri closed Claude Code's input
  at the first result, so a turn after a background watcher could not ask for
  permission and saw its tools refused. Claude Code stores every interruption as
  a refusal by the user, also when Moguri interrupted. And Moguri's own
  follow-up text told the model to stop. The input now stays open while
  background work is due, the next prompt says who ended the turn, and the
  follow-up text no longer says it.
- **The clock belongs to the prompt.** The local time goes into each user prompt
  and is kept with it. A time in the static prompt would break caching on every
  turn.
- **Stop ends waits.** A user who stops a chat does not expect it to start again.
- **Not listed as waits.** The two-minute check after a push and the PR
  follow-ups of [session lifecycle](session-lifecycle.md) are settings of the
  chat, not something it waits for. A wait on the same PR replaces its CI
  follow-up.

## D104. Plan usage comes from each agent's own supported report

**Decision, 2026-12-19.** Owner request and issue 31. Protocol 134.

Moguri shows how much is left of the subscriptions a user signed in to. The
numbers are the providers' own. They are kept in memory, never stored as
events, and never mixed with Moguri's cost estimates or budgets.

- **Claude.** The public `rate_limit_event` of a running turn: 5-hour, weekly,
  and weekly limits for Opus, Sonnet and Fable. Claude Code often leaves out the
  percentage while a limit is far away, and then it stays unknown. The plan name
  is `subscriptionType` from `claude auth status`. The experimental `get_usage`
  control and the internal `unifiedWindows` field are not used (D92).
- **Codex.** `account/rateLimits/read` of the user's own Codex CLI, read once
  when Codex Agent becomes ready and on request, plus the sparse
  `account/rateLimits/updated` notification during a turn. No model call.
- **Antigravity.** Antigravity CLI 1.5.31 and newer answer `/usage` over ACP
  without a model call. Moguri sends it on request only, and only when the agent
  advertises the command. The format is undocumented, so the text is shown as it
  is and no percentage is read from it.
- **Gemini CLI, GitHub Copilot, Sign in with ChatGPT.** They expose no plan
  limits through a supported route Moguri uses. They are listed as unknown with
  the reason.
- **Not done.** Moguri reads no other tool's credential store and calls no
  undocumented endpoint. An API key or cloud account has no plan and is not
  listed.
- **One number.** For each subscription, what is left is 100 minus its most used
  limit on the whole plan. The circle is the average over subscriptions, each
  with the same weight: all unused is 100%, and half of one of two is 75%. Plans
  differ in size, so an average of several is labelled an estimate.
- **Unknown.** A subscription without a known percentage is left out of the
  average, so it looks neither free nor used, and the label says how many plans
  are included. A limit whose reset time has passed is unknown until the next
  report. With nothing known there is no number.
- **Limits for one model** appear in the details and can warn, but do not move
  the circle, because the rest of the plan still works.
- **Warning.** `settings.interactions.planWarningPercent`, 80 unless set. The
  provider's own warning counts too.
- **Refresh.** `plan.usage.refresh` runs at most once a minute. Nothing polls.
- **Left open.** Several accounts for one agent, and offering another account or
  model at a limit.

## D105. Attachments are captured in the background and never block a message

**Decision, 2026-12-19.** Owner request. Protocol 134.

Two problems had the same shape: a message stayed queued forever because its
attachment could never be sent, and a second click on an attachment was
answered with a draft conflict.

- **Cause of the stuck queue.** Agent chats (Claude, Codex, ACP) accepted every
  attachment at send but refused all except pasted text when the turn started.
  The prompt then waited with nothing the user could do, and "Send now" hit the
  same refusal. They now receive every text kind through the renderer Moguri's
  own models use.
- **Refused at the click.** What the chosen model can never take (an image it
  can't read, a prompt that is too large) is refused when it is sent or sent
  from the queue, with the reason. The message stays in the composer.
- **Where attach time went.** With 30,000 events and 61 chats, reading a
  session took 5 ms. Each save took about 100 ms because it rebuilds the
  projection, and one click did up to two saves and two snapshot reads before
  anything changed on screen. The second click then carried an old revision.
- **Staged captures.** Capture commands accept `stage: "draft"`. The service
  keeps the content in memory, as it already does for queued prompt edits, and
  the draft stays as it is. `attachment.staged` with `captureId` returns what a
  capture made. The next `draft.save` that lists it keeps it. Only that save
  checks the draft revision, so an edit in another window is still a conflict
  and typing during a capture is not.
- **Clients.** `DraftEditor.attach` lists the attachment in
  `pendingAttachments` before it returns. Asking for the same source while it
  is pending joins it. A message sent meanwhile waits for its attachments and
  comes back with the reason if one fails. `AttachmentCaptures` does the same
  for a queued prompt's edit.
- **The same thing twice.** Content already in the message is left alone. A
  newer capture of the same source takes the old one's place. Commands without
  `stage` follow the same rule, so older flows also stop conflicting.
- **Replacing an image.** A marked-up image is a new capture saved in the place
  of the old one, through the normal image checks. A sent message has no draft
  entry to replace, so its image can't change.
- **Review stays.** Folders and GitHub references still need an approved
  preview, and the service still compares the digest. A session attached
  without a review is read again, up to three more times, if it changed in
  between.
- **Budgets.** 100 ms until the attachment is visible, 500 ms until it is
  attached and 1,500 ms for documents, which are read in a separate process.
  Network time, videos and the time a person spends on a review are not part of
  them. `tests/attachment-captures.test.ts` enforces them for every form.

## D106. Dictation records from the keypress, and chats switch without waiting

**Decision, 2026-12-19.** Owner request. Protocol 134, no new events or
commands.

**Dictation.** First and last words were lost although the model was fine. The
microphone opened only after the capture was admitted, the whole snapshot was
read again and an audio graph was ready. An early release threw the recording
away, and an empty or cancelled dictation stopped the loaded model.

- **Capture first.** The desktop opens the microphone with the keypress or
  click, beside `voice.startCapture`. Audio waits in order in the app until the
  capture is admitted, and in the service until the model is loaded. If the
  capture is refused, the audio is dropped and the microphone closes.
- **Direct audio.** The desktop reads the microphone track itself
  (`MediaStreamTrackProcessor`) and resamples to 16 kHz without gaps between
  frames. The AudioContext and worklet are gone. Echo cancellation, noise
  suppression and automatic gain are off, because they are made for calls.
- **The last word.** After the stop, audio is read until it covers 200 ms past
  the release, for at most 1.5 seconds. Only then is the capture finished.
- **Listening means listening.** The state appears with the first real audio
  frame, not when a job exists.
- **Warm model.** A cancelled capture or one without words keeps the recognizer
  loaded. It is unloaded when a real failure happens, the model changes, voice
  is turned off or the service stops. There is no idle unload, as before.
- **What remains.** The time the device needs to open cannot be recovered. Only
  a microphone that is already open would close that gap. That stays the
  separate opt-in for a focused composer and is off by default.

**Switching chats.** The budget is 200 ms from the click to the chat's newest
messages and its own draft being visible and usable, with a target of 100 ms.

- **No waiting for the service.** The switch used to wait until the previous
  chat's draft was saved. Every chat keeps its own draft editor, which saves in
  the background and tries again after a reconnect.
- **Newest messages first.** A transcript first shows its newest 12 readable
  messages, then adds the rest of the newest 150 in small steps that can be
  interrupted.
- **Parse once.** Message Markdown is parsed again only when its text changes,
  not with every app update.
- **Isolation.** The snapshot already in the app is the cached view, read by
  chat id. Nothing is copied between chats, so a message, draft or approval
  cannot appear under another chat.

## D107. Dashboard parts load on their own, and status filters cover every state

**Decision, 2026-12-19.** Owner request. Protocol 134; no new events, commands,
queries or fields.

**What went wrong.** The banner "The user aborted a request." was Moguri's own
deadline: Chromium uses that text when a deadline passes while a reply is being
read. The dashboard cleared its data and started a new query on every session
change without stopping the old one, and each query scanned the whole history on
the service's only thread. Busy sessions could therefore keep the page empty and
slow down the state refresh.

- **Aborts.** A read stopped by its caller rejects with the caller's reason. It
  is never reported as a failure, even if the service cannot confirm the stop.
- **State refresh.** One failed refresh on an open connection is retried
  quietly, with a growing pause. After three in a row the client says that it
  cannot update and from when the shown state is.
- **`LiveQuery`.** One shared helper, with a React hook, for a read that follows
  a changing source: one request at a time, one follow-up for many changes, a
  rest between reads, the last answer kept with its time, its own error and
  retry. Each part of a page uses its own.
- **Dashboard history.** The service keeps only the events `dashboard.overview`
  needs and extends that list as history grows. It is rebuilt when history
  shrinks, for example after a session is deleted. Nothing new is stored.
  Results are unchanged. A test holds a 30-day read over 300,000 generated
  events and 30,000 model calls to 250 ms.
- **Status filters.** `stopped`, `queued`, `idle` and `draft` join the shared
  list. `matchesSessionStatuses` is the one matcher for every client. `queued`
  and `draft` describe what waits in a session, so they can match next to its
  status: a finished chat with unsent text matches both Finished and Draft.
- **Drafts.** The filter reads the draft that `draft.saved` already keeps in the
  session. Draft text is not copied anywhere else.
- **Rejected.** A result cache by revision: streaming changes the revision all
  the time, so it would rarely help. A worker thread: the query is short once it
  stops scanning everything.

## D108. Ask Moguri can look at Moguri, and agents push over SSH by default

**Decision, 2026-12-19.** Owner request. Protocol 134. Extends D89.

**What Ask Moguri reads.**

- **Bundled reference.** The docs and the code of the exact installed version
  ship with the app. The SDK package now carries its own source in
  `dist/source`: about 8 MB unpacked and 2 MB compressed, next to a service
  bundle that already holds the same code. Reading pinned files from public
  GitHub was the other option. It would fail offline, send a request to GitHub
  for each question, and miss local builds. All of it is Moguri's own MIT code,
  so shipping it adds no licence duty. The chat reads and searches it with the
  ordinary read and search tools of its model or harness.
- **Diagnostics.** `moguri_diagnostics` returns versions, service, store,
  failures of the last seven days, session and queue states, providers and
  harnesses, and setup. It reads the projection, the event log and the last 256
  KiB of `service.log`, stays under 16 KiB and changes nothing. There is no SQL
  and no free query.
- **Redacted at the source.** A result holds only numbers, switches, versions
  and identifiers. An error code, job kind or log code is reported only when
  Moguri's own code defines that exact text; anything else counts as `other`.
  Error text becomes one of twelve fixed reasons (`rate_limit`, `sign_in`,
  `network`, ...). Model endpoints the user named become `local-1`, `remote-1`.
  Sessions appear by the first eight characters of their random ID.
- **Only there.** The two tools exist only in Ask Moguri chats, in Moguri's own
  loop and in every harness, so no other chat's prompt grows. They run without
  an approval because they cannot change or send anything. New Ask Moguri
  chats start in read-only mode.

**Bug reports.** `moguri_report` drafts an issue for `moguri`, `moguri-sdk` or
`moguri-tui`. The service writes the facts (versions, OS, error codes, counts).
The model writes what happened, what should happen and the steps. The service
then replaces secrets, links, email addresses, paths, IP addresses and every
name it knows (projects, repositories, accounts, hosts, session titles). A
private word that only the user typed cannot be recognised, which is why the
user reads and edits the exact text. Moguri never creates the issue: the client
opens GitHub's new-issue page with the text filled in after a click, and the
user submits it there. `moguriIssueUrl` returns null when the text is too long
for a link; the client then offers to copy it.

**Suggestions page.** The desktop page is gone. Its parts live in Ask Moguri
(setup gaps, reading past prompts after a review), Capabilities (proposed
skills, scripts, hooks and memory, repeated tasks) and settings chats
(configuration reviews). `suggestions.preview`, `suggestions.generate`, the
`/suggestions` command and all stored events stay, because the TUI and the CLI
use them and old logs must replay.

**How agents push.** `git.pushMethod` in the global settings is `ssh` (the
default), `https` or `gh`. `repo.pushMethod` in a project's settings overrides
it. Both are in `~/.moguri/settings.json`.

- **Where it applies.** Reviewed pushes and publication, branch and tag pushes,
  default-file publication, `run_command` and background commands, and all
  harness processes, on Local and Remote hosts. Worktree set-up, checkpoints
  and wind-down commits never push. Cloning uses the address the user chose.
  Sandbox has no Git credentials and still cannot push.
- **No change to the repository.** The method is applied per command through
  Git's own `pushInsteadOf` and `insteadOf` rules in the environment. Remotes
  in `.git/config` are not rewritten, and fetches keep their address. One
  exception: for a remote with an explicit `pushurl` equal to its fetch
  address Git offers no push-only rule, so it also fetches with the method.
- **No fallback.** A failed push names the method and what is missing: no SSH
  key, an unknown host key, no HTTPS credential helper, or `gh` missing or
  signed out. Moguri never tries another method.
- **Credentials** stay with the SSH agent, Git's credential helper or `gh`.
  Agent shells and harnesses now get `SSH_AUTH_SOCK`, which they need for SSH.
- **Existing installations.** The update to 134 notes which projects existed.
  On the first start, each of those whose push address is HTTPS gets
  `repo.pushMethod: https`, so a setup that works today keeps working. All
  other projects, new projects and new installations use SSH. A project whose
  folder cannot be read at that moment is checked again on the next start. The
  value is visible in the project's settings and can be cleared there. Chats
  without a project have no project setting, so they use the global method.

## D109. Phones get every final state and the session panes, and can pair with several computers

**Decision, 2026-12-19.** Owner request. Protocol 134, no new event types.

- **Which states notify.** Stopped turns, CI watches and automation runs without
  a chat are told too, next to questions, approvals, finished and failed turns.
  A stopped turn creates no Inbox entry, because there is nothing to answer, so
  the gateway reads it from `turn.finished`. The phone that stopped a session is
  not told that it stopped.
- **Nothing is lost while away.** The notification socket ignored its `after`
  cursor, so anything raised while a phone slept or had no signal was gone. It
  now catches up with what still applies and withdraws what does not. Web Push
  messages are urgent and kept for a day instead of an hour.
- **Content is opt-in.** This replaces D99's "metadata only". The session name
  and the start of the response are sent only while the existing
  `notifications.previewContent` setting is on. A second switch for phones was
  rejected: it is the same choice. Push services never see the text, and the
  lock screen shows a version without it.
- **Panes by allowlist.** Code change, Files, Plan, Work item and Side chat use
  the same queries, commands, previews and confirmations as the desktop.
  Everything is listed in `phone-panes.ts`; a new read or change is refused until
  someone adds it. GitHub is limited to the session project's own repository.
  Merging from a phone is allowed because it needs the same exact review. Local
  Git is limited to what the New branch button needs, without force.
- **Still refused.** Other local Git writes, releases, repository settings,
  settings and their file, permissions and credentials.
- **Browser pane: not built.** The page exists only in the desktop's window, and
  no picture or input stream leaves it. Adding one would expose signed-in pages
  outside the computer and needs its own decision.
- **Several computers.** Each Moguri has its own address on the tailnet, so each
  is its own web origin with its own pairing, storage and service worker. The
  Android app keeps a list of them with one notification connection each. The
  gateway needed no change, and no computer learns about another.
- **Reuse.** Attention entries, the Web Push sender, the GitHub workflow service
  and the existing query path. No new library.

## D110. A pull request can be detached from its chat, by hand or once it merges

**Decision, 2026-12-19.** Owner request. Protocol 134. Changes D65, where a
linked pull request could never leave its chat.

- **One explicit command.** `session.pr.detach { sessionId, url,
  expectedRevision }` takes one linked PR off the chat. Only Moguri's link
  goes: GitHub, Git, the branch and the worktree stay as they are.
  `session.organize` still refuses to replace or clear a link while there are
  associations, so no other change drops one by accident.
- **It stays off.** The chat remembers detached PRs in `prDetached` (the last
  100). Branch detection, the chat's card and its change set would otherwise
  link the same PR again at once. Linking it again by hand works as before and
  forgets that it was detached. A new PR from the same branch links normally.
- **After a merge, if you want.** `interactions.detachMergedPrs` is off by
  default. When on, the commit that records a linked PR as merged also detaches
  it. A PR that had already merged when it was linked, or when the setting was
  turned on, stays: otherwise linking a merged PR on purpose would not work,
  and one switch would change many old chats.
- **The merge is not forgotten.** `mergedAt` keeps when Moguri saw it, so
  archiving merged chats and the dashboard's merged count work as before.
- **Nothing keeps working on a detached PR.** Its follow-ups stop, and a waiting
  automatic CI rerun ends as superseded. A rerun GitHub already started
  continues.
- **Not on phones yet.** The phone gateway refuses the command. Phones show the
  result.

## D111. A group chat opens a draft pull request per repository, and one chat can orchestrate the group

**Decision, 2026-12-19.** Owner request. Protocol 135. Changes D89 and D91,
where starting a session in another project always asked.

- **One command for all pull requests.** `session.group_prs.open` pushes the
  branch of every changed repository of a Local group chat and opens one draft
  pull request for each. Repositories without commits get none. Agents get the
  same as the `open_pull_requests` tool, so they don't have to run `gh` once per
  repository.
- **Nothing is pushed half-ready.** If a changed repository still has
  uncommitted work, the request is refused before the first push and names it.
- **Safe to run again.** A repository that already has an open pull request gets
  the new commits, never a second pull request. One repository can fail without
  stopping the others; the result says which and why, and a retry does the rest.
- **Linked to each other.** Each body ends with a "Related pull requests" list
  between two HTML comments. Only that part is ever rewritten. GitHub then shows
  the cross-references by itself. Merging them together stays with the user:
  GitHub has no atomic merge across repositories.
- **Same rules as a single repository.** Each push and pull request goes through
  the GitHub workflow service as that member, so its deny rules, approvals and
  records apply. A refused repository is reported as failed.
- **Links belong to a repository.** `session.pr.associate` takes `repository`,
  branch detection looks at each member worktree, and a chat counts as merged
  only when none of its pull requests is still open.
- **One orchestrator per project group.** `session.orchestrator` is a user
  command. That chat sees the group's other chats, reads their state and
  transcripts, and sends them work, queued or steered into the running turn. It
  can't stop, hold or resume them, or answer their questions and approvals.
  Membership is read live: moving a project out of the group ends it.
- **Why a role and not more coordination links.** Links are per pair and need a
  review each time, which does not work for chats the user starts later. The
  role is one visible switch, and it ends when it is turned off.
- **Naming a project is permission to start there.** `start_project_session`
  skips the question when the prompt the user typed for this turn names exactly
  that project. Names that are also ordinary words need a marker, such as quotes
  or "the docs repo". Text from issues, automations, other chats and tools never
  counts. A deny rule or an explicit ask rule still wins.
- **Not yet.** Phones can't use the new commands. Pull request follow-ups stay
  off for group chats.
- **Reuse.** The GitHub workflow service, coordination messages, the queue and
  the Git worktrees of D97. No new library.

## D112. A group chat prepares a worktree only when a prompt needs it

**Decision, 2026-12-20.** Owner request. Protocol 136. Changes D97 for chats
created with `lazyRepositories`.

- **Why.** Preparing every member up front made a new group chat wait minutes
  for worktrees it might never use, and the waiting showed in the sidebar.
- **Folder first.** The chat starts with its own empty folder and its Git
  members in `Session.pendingRepositories`. Nothing is checked out yet.
- **Prepared before the turn.** Before a queued prompt starts, Moguri prepares
  the pending members the user's prompt names, with the D111 naming rules, or
  every pending member when none is named and none is prepared yet. Text from
  automations, other chats and tools never names one. The turn starts only after
  `session.repositories_changed` (`prepared`), so a running turn's repositories
  never change.
- **Later members.** A later prompt that names a pending member prepares it
  before its turn; `session.repository.add` takes one too. The agent sees the
  pending members and asks the user to name one it needs.
- **Failure.** Members already prepared are recorded. The chat is blocked with a
  message naming the repository and the prompt stays queued; sending again or
  resuming retries. Partial worktrees stay visible as before.
- **Shown in the chat.** Clients show preparation in the chat itself, not in
  navigation.
- **Not yet.** Sandbox and Remote group chats and the TUI keep preparing every
  member up front.
- **Reuse.** The D97/D101 group worktrees and the D111 project naming. No new
  library.

## D113. A paired phone chooses session options, starts Ask Moguri and attaches content

**Decision, 2026-12-21.** Owner request (#85). Protocol 137. Widens the D86
phone scope; D99 and D109 are unchanged.

- **Why.** The mobile client could start a session only with the defaults set
  on the computer, could not change a running one, could not open Ask Moguri and
  could not attach anything.
- **Session options.** `session.create` takes `overrides` and
  `session.configure` is in scope, both limited to model, effort, context
  window, Kupo mode, Env and budget. The service checks them as it does for the
  computer: the allowed-Env policy, the budget rules and the models on offer. A
  disabled or missing model is refused and never replaced.
- **Checked before creation.** A new session's choices are validated before the
  session exists. The computer's `session.create` is unchanged.
- **Autonomy stays on the computer.** Autonomous and Autopilot approve tools
  without asking. A phone cannot change `autonomy`, `automaticApprovals` or
  `verbosity`, `session.autonomy` and `session.yolo` stay refused, and so does
  prompt text that is `/yolo` or `/autonomy`, which would do the same. Typed
  `/approve` is refused too: it could remember an approval or allow what D114
  leaves to the computer.
- **No remembered model.** `rememberModelSelection` is refused. It changes the
  model new chats on the computer start with.
- **Model choices.** `snapshot.provider.models` is the source for fixed models.
  `routing.options` and `routing.modes` are readable for a session that selected
  Kupo, whose efforts and windows come from its pool.
- **Ask Moguri.** `session.create` with `projectId: null` and
  `reference: "moguri"`, the one command the desktop uses. The
  `moguri.diagnostics` and `moguri.report` reads stay refused.
- **Attachments by content.** `attachment.image.add`, `attachment.paste.add`,
  `attachment.document.cancel` and the new `attachment.upload.add`, which takes
  bytes and a plain file name, then routes by extension to the existing image
  normalization, document parser or text rules. `queue.edit` may list
  attachments and `attachment.staged` is readable. Paths, folders, GitHub
  references and other sessions stay refused, and so does `attachment.read`.
- **Body size.** Only the two commands that carry bytes may exceed 1 MiB, up to
  12 MiB plus 64 KiB, after the device is authenticated.
- **Versions.** The snapshot a phone reads carries `hostVersions`: the SDK
  version and the installed app's version or null. Version strings only, and the
  computer's own snapshot is unchanged.
- **First connection.** `MoguriClient.connect({ retry: true })` keeps trying
  when the first snapshot read misses its deadline, through the event stream's
  existing reconnect loop. Without it `connect()` rejects as before, and the
  `request_timeout` message no longer promises a retry that only an open event
  stream makes.
- **Open.** The phone snapshot stays unfiltered; trimming it is a separate
  decision. Other slash commands a phone sends as text still run as they do on
  the computer (D86); limiting them to the phone scope is a separate decision.
- **Migration.** Protocol 137 adds the `phone_session_schema` marker. No stored
  row changes. A phone's `session.configure` or attachment command cannot be
  relabelled as older history.
- **Reuse.** The D86 gateway, `ContextInputs` image normalization and document
  parsers, the D105 staging and the D89 Ask Moguri chat. No new library.

## D114. A chat that creates a repository becomes a chat of that project

**Decision, 2026-12-22.** Owner request. Protocol 137. Extends chat repository
binding (protocol 105, `chat-repository-binding.md`, where a Home chat moves
under a repository it wrote into) to new repositories and to chats that are
already under a project.

- **Why.** The owner wants Moguri to bootstrap projects: a chat that creates a
  repository because the user asked should end up under that project.
- **One reviewed tool.** `create_repository { owner, name, visibility, folder?,
  description? }`, in Moguri's own loop and in the `moguri_session` MCP server.
  The service creates the repository itself. Nothing is read from model text or
  command output, so a clone, a fork or `git init` in a scratch folder never
  moves a chat. `gh repo create` through `run_command` still asks (D90) but does
  not move the chat.
- **It always asks.** No autonomy level, allow rule, automatic approval or
  remembered approval skips the question, and it cannot be remembered. Owner,
  name and visibility are required arguments, so the approval always states
  them. Deny rules still win.
- **Private by default.** `public` is denied by policy unless the user's own
  text for the running turn says "public" (the D111 rule for whose words
  count).
- **What happens.** GitHub repository, then `git init` and `origin` in the
  local folder, then the project (the `project.add` checks), then the move at
  the next queue pump. Nothing is committed or pushed.
- **What moves.** The same chat with its history, attachments, queue, draft and
  usage. The running turn finishes first. A chat under project X leaves X; X,
  its branch and its worktree are not touched. Ordinary Local children in the
  same project move along.
- **Said in the chat.** `session.project_bound` with `creationId` adds the
  notice "Moved to project NAME." to the transcript, so every client shows it.
- **Failure.** `Session.repositoryCreation` records each step, so a failure says
  exactly what exists. `session.repository.creation` retries the missing steps
  or dismisses the request. A create request without an answer is only looked
  up, never sent again, also after a restart. Nothing is deleted automatically.
- **Phone.** A paired phone can deny the approval but cannot allow it, and
  cannot retry or dismiss a request.
- **Not included.** Group chats, child chats, Sandbox and Remote chats, a group
  orchestrator, board task runs and chats linked to a pull request or a task
  are refused. Publishing a folder that already is a project stays with
  `gh repo create --source`. Project X cannot be removed while a chat that moved
  out of it still exists.
- **Reuse.** The GitHub CLI's credentials through `runProgram`, the protocol
  105 move, the `project.add` checks and the D111 reading of the user's own
  text. No new library.

## D115. Kupo decides through moguri-decision, with a decision model the user can choose

**Decision, 2026-12-22.** Owner request. Protocol 137.

- **One package.** Kupo's model classes, routing policy, prompts, router
  contract and typed decision contracts moved to
  [`@moguri-dev/decision`](https://github.com/moguri-dev/moguri-decision). The
  SDK re-exports them under the same names, so clients change nothing.
- **Same call, new owner.** The router call goes through the package's
  `decideRoute`. The owned worker still sends the request, so the budget
  reservation, ledger, credentials, endpoint checks, retry and Stop stay in the
  service. The service checks each answer against its own durable snapshot too.
- **Chosen decision model.** `kupo.decisionModelId` names the model that picks
  the workflow and models for each request. It can be any ready model of the
  profile, hosted or local, inside or outside the approved pool, because it only
  routes. Absent or null keeps Kupo's own choice.
- **Small question, small effort.** A chosen decision model runs at the lowest
  thinking effort that fits its 512-token answer and at its own full window. The
  chat's window setting and the Kupo mode apply to the models that answer.
- **No replacement.** A decision model that is missing, needs hosted-data
  consent, cannot read the chat's images or is too small stops the turn with
  `routing_decision_model` and the reason. With one eligible model there is
  nothing to decide and no call.
- **Slow warning.** Each decision records its model, location, measured latency
  and warnings on the routing turn. A local decision model always carries the
  package's slow-model warning, and clients can show it before saving.
- **Phones.** No new power. A paired phone sees the setting and each warning in
  the snapshot it already gets. It cannot change the setting, also not with
  `/kupo` text, or run the new query.
- **Worker image.** The image installs public packages without a token, so its
  bundles contain the decision package and its manifests leave it out.
- **Installing the SDK.** The SDK package lists the decision package in
  `bundleDependencies` and carries it. GitHub Packages needs a token even for
  public packages, and a third party installs the release tarball without one
  (#15). It also means npm never looks for the name on npmjs, where the scope
  is not ours. Only developing the SDK itself needs the token.
- **Unchanged.** Explicit Single and Compound policies keep their own
  `classifierModelId`.

## D116. Linux updates: an AppImage replaces itself, everything else gets a command

**Decision, 2026-12-23.** Owner request. Protocol 137. The rules are in
[platform support](../platform-support.md#app-updates-on-linux).

- **One updater.** Linux uses the macOS service, setting, schedule, records,
  journal and shutdown. Only the package, the proof of origin and the
  replacement differ.
- **Who installs.** Moguri replaces only an AppImage whose file and folder the
  user can write. For the rest it gives the exact command, because asking for
  root from an app that runs agents is a power it should not have. A `.deb` is
  downloaded and verified first, so apt installs bytes that Moguri checked.
- **Found by its runtime, not by a variable.** The service looks at where its
  own Node runs from. `APPIMAGE` counts only when `APPDIR` contains that
  runtime, because a terminal inside another AppImage passes its own value on.
- **Keyless signature.** The release workflow already made GitHub artifact
  attestations. The updater now requires one. It pins the workflow and also the
  source repository's numeric ID, because any repository can call a public
  reusable workflow and would sign under that workflow's name. The bundle is a
  release asset, so the check needs no GitHub API beyond the release itself.
- **The app names its own display.** The installer opens the new version after
  the old one quit. Chromium overwrites the environment block that
  `/proc/<pid>/environ` shows, so the desktop sends an allowlisted set of session
  variables with the install request. Other variables may hold secrets and are
  refused.
- **Reused.** `@sigstore/verify`, `@sigstore/bundle` and `@sigstore/tuf`
  (Apache-2.0), the libraries npm uses for provenance. `sigstore` itself was
  left out because it also signs. Tests sign with `@sigstore/mock`.
- **Rollback.** The helper starts the new version and waits for its service to
  write `started` to the journal. A rollback needs a failed exit. A slow start
  or a normal quit is not proof of failure and keeps both files.
- **Manual updates never block.** A verified package that only the user can
  install does not stop automatic checks, so a newer version still shows.
- **Late packages.** Linux packages are attached after the release is
  published. The updater takes the newest release that has its architecture's
  manifest, which the workflow uploads last.
- **Old versions are unaffected.** The new assets have new names, and the macOS
  manifest and `SHA256SUMS` do not change.

**Not done.** macOS updates have no attestation check, there is no apt
repository, and Linux updates are whole files, not patches.

## D117. An app Homebrew installed updates itself

**Decision, 2026-12-24.** Owner request. Replaces the Homebrew rule of
[D75](#d75-sdk-and-tui-split-repository-moves-and-homebrew-prerequisites).

- **Why.** The app announced a release and told the user to run `brew upgrade`,
  but the tap gets a release up to an hour later and Homebrew's own copy of the
  tap can be a day old. The command then answered that the old version was the
  latest one.
- **One rule.** The updater no longer looks for a `Caskroom/moguri` directory. An
  app from the cask checks, downloads, verifies and installs like one from the
  DMG, and an AppImage from the cask like any AppImage in a folder the user can
  write. `UpdateStatus.manager`, the `homebrew` method of `ManualUpdate` and
  `HOMEBREW_UPGRADE_COMMAND` are gone. No client read `manager`, so the protocol
  stays at 137.
- **Homebrew stays consistent.** The cask leaves links in the Caskroom that point
  to the installed app or AppImage. An update replaces what they point to, so the
  `moguri` command and `brew uninstall` keep working. The cask declares
  `auto_updates true`: `brew upgrade` compares the installed Mac app's own
  version with the tap and skips it unless it is older. On Linux Homebrew cannot
  read an AppImage's version, so it leaves the updates to Moguri.
- **Order.** The cask may declare `auto_updates true` only once it installs a
  version with this change.

## D118. A dead terminal broker does not block quitting

**Decision, 2026-12-24.** Found after a `brew upgrade` with Moguri open.

- **Problem.** An ordinary stop needs every retained terminal owner to confirm
  that it stopped. An owner whose broker had died could never do that, so Quit
  failed on every try. The failed stop had already closed the profiles, so the
  app could not reconnect either (close 1008). An in-app update restarts with
  `preserveTerminals`, which skips the check, so the dead owner stayed hidden
  until the first real quit.
- **Now.** A Local owner that can't be attached and whose broker process has
  exited no longer holds up the stop. Its record stays `unconfirmed`, because its
  shells may have outlived it, and the user can still inspect and acknowledge it.
- **Unchanged.** A broker that still runs but can't be authenticated, a Remote
  owner and an unfinished private cleanup still block the stop and keep the writer
  lock.

## D119. Retained operation records are checked once

**Decision, 2026-12-24.** Found on a profile with 62,500 events that took 8 to 26
seconds to open.

- **Problem.** Every commit projected the whole history twice, and each time every
  `operation.recorded` event went through the full schema check again. With 11,000
  of them one commit took over a second. A start makes several commits, so the
  service was not ready for many seconds, and every later change was slow too.
- **Now.** An operation record that still equals its private checked copy passes
  without another schema walk, the rule budget plans already had (`checkedOnce`).
  A changed record gets the full check. Only the latest revision of each operation
  is copied into the view.
- **One projection per ordinary commit.** When a commit derives no further events
  and forgets nothing, the projection made inside its transaction becomes the new
  state.
- **Unchanged.** Every record is still checked when it is first read, and a
  corrupt or foreign one still stops the profile from opening.

## D120. Worktrees are cleaned up after a review

**Decision, 2026-12-24.** Found on a profile with 105 leftover worktrees and three
chats.

- **Problem.** Deleting a chat keeps its worktree, and removing one took a
  separate choice per worktree in its project's settings. Removal also deleted
  ignored files such as `.env` without a word.
- **Now.** `workspaces.reviewCleanup(projectId?)` inspects the managed worktrees
  of one project or of all, and sorts each into `ready` (nothing is lost),
  `review` (it names the ignored files that would go) or `kept` (uncommitted
  changes, a chat, or something to inspect first). It changes nothing.
  `workspaces.cleanUp(entry)` inspects again, then removes one. It first adopts a
  branch switched inside the worktree and clears the record of a missing folder.
- **Never forced.** Uncommitted changes and worktrees with a chat stay, and every
  branch is kept.
- **Kanban.** A Kanban chat has no worktree. A task started from a card gets one
  for its own chat, as before.
- **Protocol.** `workspace.inspect` may add `switched` and `ignored`. Both are
  optional, so the protocol stays at 137.

## D121. Retained events keep their sealed payload once

**Decision, 2026-12-24.** Owner request, first written on 2026-12-14.

- **Problem.** Every `events` row stored its sealed payload twice: inside `data`,
  the only copy a read decrypts, and in a `payload` column that only storage
  accounting read. That doubled the file and what a cold start reads.
- **Now.** The upgrade drops the column in one transaction with the
  `single_event_payload_schema` marker, then compacts the file once. Sequences,
  ids and `data` bytes don't change, and the append-only triggers stay. If the
  disk is too full to compact, the profile still opens and the reason is logged.
- **Protocol 138.** No SDK method, event or snapshot changes, but a durable schema
  change bumps the protocol. The TUI and phone apps need a release with the same
  protocol, and an older Moguri refuses the upgraded store and asks for an upgrade.
- **Fail closed.** A protocol-138 store without the marker, or still holding the
  column, doesn't open and isn't changed.

## D122. Inbox is the place to triage sessions

**Decision, 2026-12-25.** Owner request: skim sessions quickly, answer the agents
that need guidance, and put the rest aside.

- **Snooze and unread are shared state.** They are user events in the profile's
  history, so the desktop, TUI and CLI show the same Inbox. A snooze holds a time
  or null. No timer or event ends it: every client compares the time, and an
  overdue entry is unread again, also after a restart.
- **New work is never hidden.** A snooze belongs to one entry, not to a session.
  The next question, failure or finished turn is a new entry.
- **Ready pull requests.** The existing PR observation raises `pr-ready` when
  GitHub reports an open, non-draft PR as mergeable and clean. One entry per head
  commit; it is cleared when the PR changes, merges, closes or is detached, and
  when its session is archived. A failed read or a merge state GitHub is still
  computing changes nothing. Merging stays the user's own reviewed action.
- **Possible questions.** The wording check also finds an ask followed by a
  remark ("Want me to merge? CI is green.") or without a question mark ("Let me
  know which one you prefer."), and skips courtesy closings. It stays a local
  hint marked `heuristic`; only `ask_user` records a question.
- **Phones.** Snoozing dismisses the phone's notification. A paired phone can't
  snooze, and it isn't told about ready pull requests.
- **Protocol 139.** Three events, one optional entry field and the
  `inbox_triage_schema` marker. No stored row changes. The TUI and phone apps need
  a release with the same protocol.

## D123. The profile catalog reads only its own events

**Decision, 2026-12-25.** Found on a profile that took 13 seconds to open, both
after a restart and on every later start.

- **Problem.** Each snapshot asks for the global budget, which reads the profile
  catalog. That read decrypted the whole global history, which also keeps one
  record per phone command and several per update check, and it was never reused.
  A start takes thousands of snapshots, so 1,060 such records added about 23
  seconds to a generated 63,000-event start, and every new record made it worse.
- **Now.** The catalog reads its own four event types through the type index and
  reuses the result until the store revision changes. A write by any connection
  changes that revision. An open transaction bypasses the cache, because a
  rollback can reuse its sequence numbers. Readers get a copy.
- **Exited terminal brokers.** Automatic reconcile stops when a Local owner's
  broker process has exited, since nothing can answer for it, and a result equal
  to the saved one isn't saved again. An explicit reconcile still looks.
- **Unchanged.** The complete global history is still authenticated when the
  service starts. No protocol or stored data change.

## D124. A phone can archive, restore, delete and continue a session

**Decision, 2026-12-26.** Asked for the 0.37.0 phone app: cleaning up the session
list and resuming interrupted work should not need the computer.

- **Before.** The phone scope refused `session.archive`, `session.restore`,
  `session.delete` and `session.continue`. Deletion was refused on purpose, so a
  lost or misused phone could not destroy work.
- **Now.** Protocol 140 puts the four commands in the phone scope
  (`PHONE_LIFECYCLE_COMMAND_TYPES`), with only the fields the computer's own
  dialogs send. `session.delete` needs `confirm: true` and the session's exact
  revision, as on the computer, so a phone client must ask first. `skipCleanup`
  is refused: a phone never skips the project's cleanup script. Child sessions
  and running turns keep the same reviewed choices (`children`,
  `confirmRunning`).
- **What limits the risk.** Only an allowed Tailscale login with a paired,
  unrevoked device reaches the gateway. Every admitted command is recorded with
  its device (`application.phone_command_admitted`). An archived session stays
  in the phone's snapshot and can be restored. A deleted one is gone, as on the
  computer.
- **Still refused.** `session.resume`, bulk session changes, project removal,
  settings, permissions and autonomy.
- **Stored data.** Only the `phone_session_lifecycle_schema` marker. A store
  where a phone sent one of these commands cannot be relabelled as older. The
  TUI, phone client and desktop app need a release on protocol 140.

## D125. Continue at reset per chat, starred models and Ultracode

**Decision, 2026-12-26.** Three requests for the 0.37.0 clients share one
protocol bump (141), so clients need one release, not three.

### A chat's own choice to continue when its limit resets

- **Before.** `settings.interactions.continueAfterLimit` was the only switch
  (D92): every chat a usage limit stopped continued at `resumeAt`, or none did.
  A failed turn could not offer the choice for that chat alone.
- **Now.** `HarnessLimit.automatic` is the chat's own choice; absent follows the
  setting. `session.limit.continue_at_reset { sessionId, automatic }` records the
  same interruption again with only that field changed. It is refused when the
  chat has no limit interruption, and when turning it on for a limit without
  `resumeAt`; the message says why. SDK: `sessions.setContinueAtReset` and
  `sessions.continueAllAtReset`.
- **New work at reset.** `limitResetFor(snapshot, session)` gives the latest
  reset still ahead that blocks the chat's harness. Clients pass it to the
  existing `prompt.schedule` `at` timing. A second scheduler would duplicate
  the scheduled-prompt list, its restart recovery and its cancellation.
- **Not done.** Limit detection for other harnesses. ACP agents send no
  `agent.limit`, and GitHub Copilot and ChatGPT failures carry no reset time.
- **Phone.** `session.interruption.dismiss` and
  `session.limit.continue_at_reset` join `session.continue` (D124) in the phone
  scope. They start no work that Continue could not start and change no
  permission.

### Starred models

- **Before.** The model picker had no favourites. `modelPreferences` holds
  what a profile may use, so a change there bumps `permissionRevision` and
  invalidates approvals.
- **Now.** `settings.favoriteModels` holds up to 256 unique `ModelInfo.id`
  values beside `savedFilters`, outside `modelPreferences`. `models.favorite.set
  { modelId, favorite, expectedRevision }` reuses `settings.updated`. Starring
  needs an ID the profile offers now; unstarring a stale ID always works. No
  approval is invalidated and `permissionRevision` stays.
- **Provider division.** A star is one `ModelInfo.id`, which is one provider's
  offering. `starredModelGroups(models, favorites, providerName?)` returns the
  starred models and every model under its provider; a starred model is in
  both.
- **One model from two providers.** Before, two enabled providers offering the
  same `apiModelId` formed one entry that was unselectable until
  `models.source.select` picked one source, and only that source was
  selectable. Now every usable offering is its own model in
  `snapshot.provider.models`, with its own `ModelInfo.id` and `providerId`.
  Usable means: the upstream model is enabled, the offering is not in
  `modelPreferences.disabledOfferings`, its provider is enabled and it is
  advertised now.
- **Preferred source.** `models.source.select` and `modelPreferences.sources`
  stay, with a new meaning: the provider used when something names the upstream
  model without a provider. `ModelCatalogueEntry.sourceModelId` is the stored
  choice while that offering is usable, else the first usable offering in
  catalogue order, else null. The stored choice is kept while its offering is
  unusable and applies again when it returns. Offerings of one upstream model
  are adjacent in `snapshot.provider.models`, the preferred one first. An
  offering's own ID always means exactly that offering:
  `preferredModelSource(catalogue, models, id)` resolves an ID that way, and
  `/model` and saved defaults use it. `session.create` and `session.configure`
  stay exact and accept offering IDs only.
- **Disabling.** `models.provider.set` removes that provider's offerings,
  `models.model.set { apiModelId }` the upstream model from every provider, and
  `models.model.set { apiModelId, modelId }` (new) one offering, stored in
  `modelPreferences.disabledOfferings`. The other offerings stay selectable. A
  chat on a removed offering loses its model as before; it is never moved to
  another provider. Choosing a disabled offering is refused as before.
- **Kupo.** Kupo settings name offerings by `ModelInfo.id`
  (`approvedModelIds`, `classifierModelId`, `decisionModelId`, the Compound
  route roles, and the per-model keys of profiles, classes and efforts), so the
  user chooses model and provider together. A named offering is what Kupo runs
  on. If it is disabled or gone, the existing refusals apply (`routing_pool`,
  `routing_classifier`, `routing_decision_model`, `compound_route`) and Kupo
  shows as unavailable with that diagnostic; the same model from another
  provider is never used instead. An upstream model the policy does not name
  (an Automatic policy with an empty `approvedModelIds`) counts once, as its
  preferred source. Two offerings of one model are both in a pool only when the
  policy names both; only then can Critique, Cascade or Council pair them.
  `oneSourcePerModel(models, named)` implements this in the service's pool
  wrappers. `modelProviderChoices(catalogue)` lists each model that two or more
  enabled providers offer, with every offering's ID, provider ID and name.
- **Stored state.** No migration. IDs saved before protocol 141 are offering
  IDs and keep naming the same offering; a Copilot offering's ID equals its
  upstream ID. A stored `sources` choice becomes the preference. Only
  `disabledOfferings` is new, and a store holding it refuses a pre-141 label.
- **Permissions.** Every `modelPreferences` change still bumps
  `permissionRevision` and invalidates approvals, the preferred source
  included, because it changes which endpoint an unnamed Kupo model sends
  chat data to.
- **Phone.** `models.favorite.set` is in the phone scope. It is the only
  settings write a phone may send, because it changes no permission.

### Ultracode for Claude Agent chats

- **Before.** Moguri passed Claude Code no settings and no effort. A user could
  turn Ultracode on only in their own Claude settings, for every session.
- **Now.** `controls.ultracode` is a per-chat control beside `modelOptions`, and
  `ModelInfo.ultracode` marks the models that accept it (every Claude Agent
  alias). The start frame carries it and both transports send Claude Code one
  settings object: `--settings {"ultracode":true}`, or the Agent SDK's
  `settings` option. `/ultracode on|off`, the queueable `ultracode` control and
  the phone control key reach it.
- **Why a setting.** Anthropic documents Ultracode as a Claude Code setting,
  not an effort level. The prompt keyword does not fire for input that is not
  typed by a human, and `--effort ultracode` also forces `xhigh`. T3 Code sends
  the setting too.
- **Why a control and not a model option.** `ModelOptionsSchema` comes from
  `@moguri-dev/decision` and harness chats clear their model options. A control
  is carried by defaults, queued commands and the phone scope already.
- **Refusals.** `true` on a model without the flag is refused, and choosing
  another model drops the control. Claude Code below 2.1.284 fails the turn
  with an update notice; the setting is never dropped silently.
- **Not done.** Effort stays provider defined for Claude Agent models. Making
  it selectable means giving them `thinkingLevels`, which Kupo's pools, effort
  validation and the remembered model selection all read, and passing
  `--effort` and the SDK's `effort` option.
- **Cost.** Ultracode runs many subagents per request, so it reaches a plan
  limit sooner. The help text says so. Moguri cannot cap it: Claude Code owns
  its model calls (D25).

### Stored data

Only the `limit_reset_stars_ultracode_schema` marker. A store that holds a
continue-at-reset choice, a starred model, an Ultracode control or default, or
one of the new phone commands, cannot be relabelled as older. The TUI, phone client and desktop app need a release on
protocol 141.

## D126. Review notes and the independent review agent

**Decision, 2026-12-26.** Moguri keeps review notes on the lines of a
session's change and can run a reviewer that never sees the session. Design:
[review-agent.md](review-agent.md). Protocol 142.

### Review notes

- A `ReviewNote` belongs to one session and one target (the local diff from
  the merge base to the working tree, or the linked pull request at a head).
  It is anchored to a file, a line range and the text of those lines.
- A note whose lines moved follows them (`review.note_moved`). A note whose
  lines are gone is kept and marked `outdated`, never dropped.
- Notes reach the agent only through `review.notes.send`: one prompt through
  the session's normal send and queue path. Nothing sends a note by itself.
- `review.notes.from_pr` builds notes from the failed checks and the
  unresolved review threads of the linked pull request. It only reads GitHub.
  Their text is marked as not written by the user when sent.

### The review agent

- A review is one direct model request without tools, built by the pure
  function `buildReviewRequest(ReviewInput)`. `ReviewInput` holds the diff
  (512 KiB), the changed files (256 KiB), the work item with member comments
  (64 KiB) and the repository's rules (32 KiB). The function takes nothing
  else, so no chat, tool output, plan, note, memory or other session can
  reach the reviewer. The system prompt is fixed and holds no platform prompt,
  persona, instruction or skill.
- Over a bound the input is cut by rule and the cut is recorded on the run: a
  diff over its bound is refused so the user picks files; files stay whole and
  the ones that do not fit are named, after a first request lets the reviewer
  pick which it needs; a work item or rules over their bound are cut at it.
- The `review.model` setting names the reviewer. It has no default, and an
  agent harness or Kupo is refused. A missing or unavailable model is an
  error; no other model is used.
- No review starts by itself. `review.run.start` needs `confirmCost: true` and
  the `expectedDigest` of a `review.run.preview`, so the user sees the size
  and the estimated cost of exactly what is sent.
- The answer must be one JSON object that passes the `ReviewResult` schema. A
  malformed answer fails the run with the reason and nothing is stored as
  findings. A finding whose path, lines or quote do not match the diff is
  dropped and counted. The rest become notes; they are advice, never an
  approval.
- A run is counted against the session's budget (role `review`) and is refused
  before any model call when the budget does not cover it. It records its
  model, token use and the digest of its retained input. It can be stopped.
  After a restart a running review is recorded as `interrupted` with its
  reservation held; it is never resumed or replayed.

### Phone

A paired phone reads notes, runs and the diff, adds, resolves and sends notes,
and starts or stops a review. Editing or removing a note, notes from a pull
request and `review.model` stay on the computer.

### Stored data

Only the `review_notes_schema` marker. A store that holds a review note, a
review run, a review model or one of the new phone commands cannot be
relabelled as older. The TUI, phone client and desktop app need a release on
protocol 142.

## D127. Claude Code sessions started outside Moguri are watched and steered, never owned

**Decision, 2026-12-26.** Protocol 143. Contract and status:
[external sessions](external-sessions.md). D36 keeps covering only the harness
processes Moguri starts; this decision adds a second, weaker relation to an
agent process.

- **Observed, not owned.** `snapshot.external` lists Claude Code sessions that
  Moguri did not start. No budget, queue, worktree, Kupo, Autopilot or Moguri
  approval rule applies to them, and Moguri never records one of their tool
  calls as approved, completed or stopped unless it decided it or saw the
  confirmation.
- **Off by default.** `settings.externalSessions.enabled` turns on a watcher
  that runs `claude agents --json --all`. Off means no process is started and
  nothing listens.
- **The hook is the user's file.** Live activity, approvals and notes need an
  `http` hook in the user's Claude Code settings. Moguri shows the exact diff,
  binds consent to a digest of the file as it is and as it would be written,
  refuses a file that changed since, and removes only what it wrote. This is
  the one place the service writes a user file outside its own state.
- **A listener that can approve nothing by itself.** One fixed loopback port,
  its own token, no CORS, no route that answers an approval. An answer comes
  only through the authenticated service API and is written to the one hook
  call that asked.
- **The user decides.** Scripts, plugins, policy, Autopilot and Kupo never
  answer an external permission request. A request nobody answers within the
  wait (25 seconds by default) gets no decision, so Claude Code asks in its
  own terminal.
- **Moguri's own runs are marked.** The Claude Agent harness sets
  `MANAGED_BY_MOGURI=1`, which the hook sends as a header, and the listener
  also drops every session id Moguri bound. The variable does not start with
  `MOGURI_`: the harness environment is rebuilt from an allowlist and carries
  no `MOGURI_*` variable, and that stays true.
- **Take over makes a copy.** `external.adopt` starts a Claude Agent chat with
  `--resume <id> --fork-session`. The external session's history is untouched.
- **Phone.** A phone may answer one request, queue or withdraw a note, send a
  prompt to a background session and stop one. It may not install the hook,
  read the hook preview (it holds the token) or take a session over.
- **Stored data.** Only the `external_sessions_schema` marker. A store that
  holds an external event, the setting, or one of the phone's external
  commands cannot be relabelled older than protocol 143. A store at 141
  upgrades directly; the marker of protocol 142 is not required.

## D128. Several accounts per agent harness, usage per account

Protocol 144 ([contract](harness-accounts.md)).

- **Before.** A profile used whatever account each harness was signed in to.
  Using a second account meant signing out, and plan usage showed one account.
- **Now.** A profile keeps named accounts per harness. Each is an empty,
  private folder in the profile's own state that the harness signs in to by
  itself, reached through the harness's documented variable:
  `CLAUDE_CONFIG_DIR` for Claude Code and `CODEX_HOME` for Codex. The usual
  location is the `default` account and is never touched.
- **Why a folder and a variable.** It is the only way both vendors document.
  Moguri reads no credential file and copies none, so switching cannot leak a
  credential into another profile, and removing an account deletes only
  Moguri's own folder.
- **Single-account harnesses.** Antigravity CLI and Gemini CLI document no way
  to keep a second sign-in apart, and Moguri's own GitHub Copilot sign-in has
  one secret-backend entry per profile. They are marked single-account with the
  reason instead of an invented mechanism. Codex with keyring credential
  storage is not documented as kept apart per `CODEX_HOME`.
- **No sign-in from Moguri.** Moguri still starts no sign-in and keeps no
  account address (as before this change). `harness.account.add` creates the
  folder and the snapshot gives the exact command and variable to run.
- **Selection.** One selected account per profile and harness, explicit and
  revisioned. It applies to new turns; a running turn keeps its account, and
  `agent.session_bound` records the account of every turn. There is no
  per-chat account.
- **Taken-over chats.** A chat taken over from an external Claude Code session
  (D127) runs on the default account, whose folder holds that session and the
  copy its first turn makes, even while a managed account is selected. It moves
  only when the user selects an account after the takeover; nothing moves it
  by itself. Its turns record the default account like any other turn.
- **Usage.** `planUsageAccounts` holds usage per harness and account with
  `checkedAt` and `readBy`. Other accounts are read on refresh and every 30
  minutes, without a model call. `planUsage` keeps its shape for old clients.
- **At a limit.** `limitAlternatives` lists other accounts and models with a
  reason for each one not offered, and `session.limit.switch` continues on the
  one the user picks. Nothing is selected automatically, including by continue
  at reset and continue all.
- **Phone.** It reads accounts and usage and may send `session.limit.switch`.
  It may not add, rename, remove, select or refresh an account.
- **Stored data.** The `harness.accounts_changed` event and the
  `harness_accounts_schema` marker. The migration only adds the marker and runs
  from 141, 142 or 143. A store holding an account, a turn bound to one or a
  phone's `session.limit.switch` cannot be relabelled as older.
- **Not done.** Starting the sign-in from Moguri, a second GitHub Copilot
  sign-in, Gemini CLI accounts, and reading a Claude account's limits without
  a turn (Claude Code offers no such read).

## D129. A deleted chat's artifacts are deleted with it

Until now an artifact saved from a chat outlived the chat: the note stayed in
the list with no chat to open. The user decided that a chat owns what it saved.

- **Rule.** Deleting a chat permanently deletes every artifact it saved, with
  all revisions and stored text: manual and promoted notes, plan saves and
  retained question answers. The deletion events and the forgotten encryption
  grants are part of the same commit as the chat's deletion.
- **Every path.** Single delete, bulk delete and archived retention
  (`retention.deleteArchived`) behave the same. Automatic expiry therefore
  deletes notes without a prompt; the setting's description says so.
- **Kept.** Artifacts made without a chat, artifacts of other chats, and
  artifacts the user chose to retain when removing a project.
- **Records of owned work.** Candidate generations, role sequences, compound
  workflows, wind-down checkpoints, decision reports, native runs and
  publications share their ID with an artifact and are accounting evidence.
  They are not deleted here and stay readable by ID. The snapshot a client
  receives no longer lists one in `artifacts` once its chat is gone.
- **Past deletions.** At start the service deletes artifacts left behind by
  chats deleted earlier. This is permanent and happens on the first start
  after the upgrade. A failed removal is logged and retried at the next start.
- **Stored data.** No new event, schema or migration, and no protocol change.
  Existing `artifact.deleted` events and grant removal are reused.
- **Rejected.** Keeping the notes and labelling them "chat removed": the user
  asked for one rule, that a deleted chat leaves nothing of its own behind.

## D130. Claude Code's own model list, and keeping Claude Code up to date

Protocol 145 ([contract](agent-harnesses.md#model-list-protocol-145-d130)).
Until now Claude Agent offered four fixed aliases without a version.

- **Source.** The list is the `models` of the installed Claude Code's
  `initialize` answer. The service reads it itself, once for both transports, so
  it needs no Agent SDK and no second path.
- **Identity.** Alias IDs do not change. An exact version is
  `claude-agent.<name>`, so stored choices need no migration and the name reaches
  Claude Code unchanged.
- **Grouping.** `ModelInfo.family` and `ModelInfo.older`, set for Claude Agent and
  the Anthropic API. `splitOlderModels` gives clients the main list and "More
  models". Only names that parse as a Claude version are grouped.
- **Never by itself.** A new chat uses an older version only when the user saved
  or remembered it. The fallback for a missing default skips older versions.
  Kupo leaves an older version out unless its policy names it or no newer one of
  that family is available from the same provider.
- **Never a substitute.** A pinned version that is gone fails before the turn.
  Fallbacks are turned off, and a reported mismatch ends the turn. The check needs
  Claude Code's first answer, so a call on the wrong model may already have begun
  when the turn stops.
- **Updates.** The install's own updater only. Installs that need administrator
  rights show the command. Off by default, refused while a session runs.
- **Bundled packages.** `.github/dependabot.yml` opens update PRs for
  `@anthropic-ai/claude-agent-sdk` and `@earendil-works/pi-ai` only. A person
  reviews and merges them.
- **Phone.** It reads the list and installation and chooses a model. It may not
  send `harness.update` or change the automatic setting.
- **Stored data.** The `claude_model_list_schema` marker; no new event. A store
  that holds an exact version or `autoUpdate` cannot be relabelled as older.
- **Rejected.** Keeping a version table in Moguri: it would be wrong whenever
  Claude Code or the account changes.

## D131. The review agent on a pull request without a chat

**Decision, 2026-12-27.** Protocol 146
([contract](review-agent.md#reviews-of-a-pull-request-without-a-chat-protocol-146)).
D126 reviewed only what belongs to a chat.

- **Owner.** A run or note belongs to a chat or to a pull request of a project
  (`sessionId: null`, `projectId`, a pull request target), never both. The same
  commands, events and collections carry both.
- **One path.** The same gathering, `buildReviewRequest`, digest confirmation,
  accounting, stop and recovery. No chat's data is a source, also when a chat is
  linked to the pull request.
- **Untrusted author.** The pull request's own text is not sent; it only names
  the issues it closes, of the same owner. The repository's rules come from the
  base branch.
- **Head.** A start names the previewed head and is refused when it moved.
  Notes of another head are outdated, not moved to new lines.
- **Sending.** Only to a chat that owns the branch or is linked, through the
  normal queue. Otherwise the answer gives the reason.
- **Budget.** The profile's and the global cap. No chat pays for it.
- **GitHub.** Reads only.
- **Phone.** Read, start, stop, resolve and send, as for a chat. Removing a note
  stays on the computer.
- **Stored data.** The `pull_request_reviews_schema` marker. A store that holds
  a review event without a session cannot be relabelled as older. Clients need a
  release on protocol 146.
- **Rejected.** A hidden chat per review: it would put a session, its settings
  and its transcript next to an input that must hold none of them.

## D132. Ended reviews in the Inbox

**Decision, 2026-12-28.** Protocol 147
([contract](session-inbox.md#triage-protocol-139-d122)). A review runs for a while
and, without a chat, nothing told the user that it had ended.

- **One reason, `review-run`,** for a pull request without a chat and for a chat's
  own change or pull request. It carries the run ID, outcome, pull request and
  number of notes, so it outlives the run's place in the snapshot.
- **Triage.** With notes it is a review, without any it is an update, and a failed
  or interrupted run is a failure.
- **One entry per change.** Starting the next review clears the last one. A run the
  user stopped raises none. A chat's next turn does not clear it.
- **Only news.** Reading or deleting it sends no note, starts no run and writes
  nothing to GitHub.
- **Phone.** It is in the phone's Inbox data, but sends no phone notification.
- **Stored data.** The `review_inbox_schema` marker. Reviews that ended before the
  update raise nothing. Clients need a release on protocol 147.

## D133. SendBox 0.2.10

**Decision, 2026-12-28.** No protocol change.

- **Pin.** Moguri bundles SendBox 0.2.10. Its identities are in
  [Managed Sandbox](managed-sandbox.md#reviewed-0210-distribution-2026-12-28).
  The constant is now `PINNED_SENDBOX`, without a version in its name.
- **Minimum.** 0.2.10 is also the oldest supported release, as for 0.2.7. A saved
  0.2.7 selection is blocked until the user enables the bundled setup, which asks
  for administrator approval once. Keeping 0.2.7 would leave its review pointing at
  a release the app no longer carries.
- **Provenance.** Releases since v0.2.8 are signed in `sendbox-dev/sendbox`, so
  qualification verifies that repository and workflow instead of D81's original
  owner. The vendor identity in receipts stays `mbianchidev/sendbox` (D80).
- **Governance** is not used. SendBox's governed sessions and credential relay are
  opt-in, and Moguri configures neither.
- **Open.** Qualification on a real guest needs the user to approve the installer.

## D134. Updates go straight to the latest release

**Decision, 2026-12-29, requested by the project owner.** No protocol change.

A verified download that waited for its restart blocked every automatic check, so
a user who installed it was then offered the next version, one restart at a time.

- **Automatic checks go on** while a download waits. A newer release replaces it,
  and the replaced files are deleted at once.
- **Same release, same offer.** When nothing newer is out, the waiting download
  keeps its ID and path. Its bytes are checked against the manifest again; if they
  changed, it is downloaded again.
- **`UpdateStatus.operation`** stays on the waiting download during an automatic
  check and after one that replaced nothing. A failed check is named in its
  diagnostic. Checks the user starts are shown as they run.
- **An interrupted download** no longer stops later automatic checks. An
  unconfirmed installation still does.

## D135. Updates download only what changed

**Decision, 2026-12-29, requested by the project owner.** No protocol change.

Every update downloaded over 500 MB. The worker image was one 480 MB archive
whose bytes differed in every release, although between 0.36.3 and 0.37.0 the
system packages were identical and 19 MB of the npm layer had changed.

- **Same contents, same layer.** The release build dates no file later than a
  fixed time, and the image keeps no logs, build caches or npm's hidden lockfile,
  which names the SDK version. `sandbox-distribution.yml` builds the image twice
  and fails when a layer differs.
- **No npm cache in the image.** It held a second, packed copy of every
  dependency, about half of the npm layer.
- **One file per layer.** The distribution carries the image as an OCI layout
  folder, `worker.oci`, so the updater's per-file reuse covers unchanged layers.
  The descriptor's size and SHA-512 describe the one archive those files stand
  for; it is written to a private temporary folder, and checked again, only to
  import the image. Distributions prepared earlier as one archive still work.
- **Grouped requests.** Changed files at most 64 KB apart are fetched in one
  request of up to 8 MB. The limit is 300 requests instead of 300 files, and 80%
  of the archive instead of 60%. 0.36.3 to 0.37.0 changed 7,501 files.
- **Limits.** A release that changes a dependency still downloads the whole npm
  layer, and the SendBox installer (18 MB) is rebuilt in every release. An app
  older than this change patches with its own rules, so its next update is large
  once more.

## D136. An external session reads as a chat

**Decision, 2026-12-29, requested by the project owner.** Protocol 148.

A client could only show an external session's transcript as plain text with
`[tool: Bash]` in place of every tool call, which looked nothing like a chat.

- **Structured pages.** `external.chat` reads Claude Code's own file backwards and
  returns chat turns. A page is never cut between a tool call and its result.
  Transcripts reach 100 MB, mostly records that are not part of the chat, so those
  are skipped unparsed and one read looks through at most 48 MB.
- **Live without copies.** A client asks again with the version it shows and gets
  null while the file is unchanged. Nothing is stored, as in D127.
- **No hook needed.** The session id and folder name the transcript file, so the
  chat works before the hook is installed.
- **The folder.** `external.git`, `external.files` and `external.file` read the
  session's folder with the rules of a chat's workspace. They write nothing.
- **Phone.** A paired phone may use the new reads, as it may read a chat and its
  folder.
- **Limits.** Messages are cut at 64 K characters, tool arguments and results at
  8 K. Usage and tasks cover the pages that were read, not the whole session.

## D137. A chat moves to the project its prompt links to

**Decision, 2026-12-29, requested by the project owner.** Protocol 148.

A project-free chat asked about an issue of a repository that already is a
project stayed in Home. It then worked without the project's settings, folder
and worktree until it happened to write code there.

- **Before the turn.** When the next prompt of a project-free chat links to the
  repository of exactly one project, the service moves the chat there and only
  then runs the prompt. It gets a worktree or the project's folder, whichever a
  new chat of that project would get.
- **What counts as a link.** A web address of the repository or anything in it,
  or `owner/repository#12`. It is compared with the remotes in the project's own
  Git configuration, `origin` first. No name is guessed, nothing is sent to
  GitHub, and only the user's own prompt counts, not model text or tool output.
- **When in doubt, Home.** Two matching projects or an unknown repository leave
  the chat where it is. So does a failed move, which is logged once.

## D138. A message wakes an idle external session

**Decision, 2026-12-30, requested by the project owner.** Extends D127. No
protocol change.

A note to a Claude Code session in a terminal was read only when that session
next stopped or got a prompt. A finished, idle session does neither, so the note
was never read.

- **One message, whatever the state.** An idle session wakes and takes it as its
  next prompt. A working one reads it with its next tool result, or when it
  stops. An ended one continues in the background with `external.prompt.send`.
- **Documented ways only.** Waking uses a background hook with `asyncRewake`.
  The per-session inbox socket was rejected while the format of its messages is
  not documented.
- **Same consent.** The waiting hook is part of the reviewed settings change. An
  earlier install keeps working as before and is offered the change again; it is
  never extended silently.
- **Still observed.** Moguri owns no process of the session, and a message can
  approve nothing.

Details and limits: [external sessions](external-sessions.md#waking-and-steering-d138).

## D139. Open Claude Code sessions do not block its update

**Decision, 2026-12-31, requested by the project owner.** Changes the update
rules of D130. No protocol change: `ClaudeInstallation.update.waiting` is an
optional addition and `confirmNoSessions` keeps its name.

Every session `claude agents --json` listed blocked an update, sessions outside
Moguri included. Someone who always has a few open never got one, and chats were
then refused with a message that blamed the account.

- **Native installer: sessions outside Moguri never matter.** It adds a version
  beside the others and moves a link. Claude Code's own documentation says such
  updates install while it runs and apply at the next start.
- **npm, Homebrew, WinGet: a warning.** They replace files and nothing documents
  what an open session then does. The user may update anyway; an automatic update
  waits instead.
- **Moguri's own chats: wait.** The update runs when they finish.
- **The account is blamed last.** Only when Claude Code is known to be up to date.
  One function, `claudeModelRefusal`, words it for the service and every client.
- **Looking at a file, not running a program.** That is how an update made outside
  Moguri is noticed, so it costs nothing to do often.
- **Rejected.** Renaming `confirmNoSessions`: it needs a protocol bump for a word.

Not verified by running: a real update with real sessions open. On the owner's Mac
the versions from before an update made with sessions open were still in place.

## D140. Say "wakes" only when something is waiting to be woken

**Decision, 2026-12-31, requested by the project owner.** Extends D138. No
protocol change: `ExternalSession.source.wakes` is an optional addition.

Claude Code starts the waiting hook when a session starts or stops. A session
that was already idle when the hook was installed has none, and nothing can wake
it from outside. Moguri still promised to, and the message sat there.

- **The connection is the proof.** `source.wakes` is set only while the
  session's waiting hook is on the line, or about to call again.
- **One wording for all clients.** `externalMessageEffect` and
  `externalMessageHint`, so the app, the terminal and the phone agree.
- **Claude quotes the message.** Its chat does not show what a hook hands over,
  which looked as if nothing had arrived.
- **Bigger payloads.** Tool results over 256 KiB were refused with 413, and with
  them the message that call would have delivered. The limit is now 16 MiB.

## D141. A dead terminal broker does not block new consoles

Date: 2026-12-31. Status: accepted (owner report: Run on a command in a chat
opened no terminal). Extends D118.

A Local owner whose broker had exited stayed `unconfirmed` until the user
acknowledged each console, and every new console in the profile was refused with
`terminal_owner_unconfirmed`. Now the service closes that record by itself when
both are proven:

- **The broker is gone**, by the check of D118.
- **Every console it ran is gone**: no process is left in the console's process
  group (on Windows, its process ID is free), or the computer restarted since the
  owner was created.

The consoles become `closed`, the owner `stopped`, and its key and private folder
are removed. If that removal fails, the owner becomes `acknowledged` so leftover
files do not block new consoles. The check runs after a failed automatic reconcile
and again when a console is opened. While a console may still run, or its process ID
was never recorded, nothing changes and the user still inspects it. As with an
ordinary close, a process that detached from its console is not proven stopped.
Remote owners are unchanged. No protocol or schema change.

Tests: `tests/terminal-recovery.test.ts`, `tests/terminal-channel-resilience.test.ts`.

## D142. A busy console is left alone

**Decision, 2026-12-31, requested by the project owner.** Protocol 149.

`!command` typed into whatever console was running. If a dev server or a prompt
held it, the line went to that program instead of a shell.

- **Ask the system, not the screen.** `terminal.foreground` compares the
  console's foreground process group with its shell. Nothing is read from the
  output, and no command text is looked at.
- **Newest idle console first, then a new one.** `sdk.terminal.idle` picks for
  every client, so the app and the terminal behave the same.
- **Unknown counts as free.** Windows and Remote hosts can't be asked this way.
  They keep reusing the running console, as before.

There is a short gap between asking and typing. A command started by hand in that
moment still gets the line.

## D143. Say why a saved model can't be used

**Decision, 2026-12-31, requested by the project owner.** No protocol change.

"Saved model … is unavailable" had five causes and one sentence. The user had to
try each of them.

- **One function, `savedModelProblem`.** It reads the provider state clients
  already have. The service refuses with its words and clients show them.
- **Five reasons.** The model or this one offering is turned off, its provider is
  turned off, the provider is not connected (with its own reason when it gave
  one), Moguri is still checking, or the provider no longer offers it.
- **A link only when there is something to press.** `setting` is null while
  checking and when the model is gone.

## D144. Choose "continue at reset" before the limit hits

**Decision, 2026-12-31, requested by the project owner.** Protocol 149. Extends
D92 and D125.

The choice existed only once a limit had already stopped a chat, which is often
when nobody is looking.

- **Same command, earlier.** `session.limit.continue_at_reset` without a limit
  records `session.limit_choice_recorded`. The next limit copies it.
- **It stays.** `Session.continueAtReset` holds for every later limit of that
  chat until it is turned off. The profile setting covers all other chats.
- **`limitApproaching` says when to offer it.** It uses the user's own warning
  percentage (80 by default) and only limits this chat counts against, on the
  account it runs on.
- **No promise it can't keep.** A limit with no reset time, or one that needs
  more credit, still waits for the user.

## D145. One look at a pull request or issue, by address

**Decision, 2026-12-31, requested by the project owner.** Protocol 149.

The PR view needs a project with a Git repository. A free chat can open a pull
request too, and an external chat works in a folder Moguri may not know.

- **`github.card` takes an address and nothing else.** State, title, CI, size and
  a cut description. It links nothing and writes nothing.
- **This computer's GitHub account reads it**, unless a hard policy excludes that
  account; then the read is public.
- **Not for a phone.** A paired phone stays inside its session's repository. This
  read would reach everything the account can see.
- **`createdPullRequests` finds a chat's own PRs.** It trusts only the successful
  output of `gh pr create`, never an address somebody mentioned. It is worked out
  from the transcript, so nothing new is stored.
- **30 seconds of reuse**, so moving the pointer over a list does not flood GitHub.

## D146. Ideas are notes no model reads

**Decision, 2026-12-31, requested by the project owner.** Protocol 149.

- **Stored by the service, not a client**, so every client shows the same list.
- **The service matches the project** from `@owner/repository`, `@name` or a
  link. It asks no model, because an idea must stay unread until work starts.
- **An ambiguous mention matches nothing.** The user picks.
- **Starting is an ordinary chat** with the idea as its first prompt; it adds no
  permission and no new way to run a turn. See [ideas](ideas.md).

## D147. Automations that start from events

**Decision, 2026-12-31, requested by the project owner** (issue 28). Protocol 149.

- **An event is another kind of schedule**, so runs, history, controls, Stop and
  Inbox entries work as they do for a timed automation.
- **Polling first.** It needs no public address and no GitHub App. GitHub webhooks
  can arrive later through the local webhook and a forwarder.
- **Text from outside never joins the instructions**, because anybody can write a
  pull request title. It follows the prompt as data and cannot tag an agent.
- **The client makes the webhook secret** and sends its digest, so the service
  never writes the secret to its history or a receipt.
- **Events wait instead of being skipped.** A timed run that overlaps is worthless
  later; a failed check is not.

## D148. Handing a task to another agent

**Decision, 2026-12-31, requested by the project owner** (issue 29). Protocol 149.

- **The new chat is a linked child**, so its spending stays inside the first chat's
  budget. A separate chat would have started with a fresh one.
- **It gets a note, not the conversation.** The other provider sees only what the
  user can read before sending.
- **The note is assembled, not generated.** It costs nothing, works at a usage limit,
  and cannot invent a state.
- **Autonomy carries over**, unlike for a spawned child, because the user hands over
  this very task. Approvals for one chat do not.
- **Only an advisor reports back.** Calling the old chat again would start the work
  twice.

## D149. Jev and Laya as decision providers

**Decision, 2026-12-31, requested by the project owner** (issue 95). Protocol 149.
Replaces the "no output bound" refusal of Jev and implements the Laya evaluation.

- **A hold replaces the missing output limit.** The full input limit plus 1,024
  output tokens is reserved. The output part is marked `outputEstimated`: usage
  above it is charged and is not a broken limit. This is safe for money only
  because Jev's output price must be exactly zero, so any other price is refused.
- **The price is the user's own dated estimate.** No price means no call.
- **A missing or late result keeps the whole hold.** Nothing is retried, and a
  stopped request is recorded as unconfirmed, since the server may still finish it.
- **The service sends the request itself**, with the messages of the decision
  worker, so there is one path for budgets, evidence and stopping. There is no
  model code to isolate. Remote and Sandbox chats are refused, because the call
  would leave from another computer than the chat's.
- **Laya has its own settings and thresholds.** Its confidence is another measure
  than Jev's. Switching keeps both.
- **Laya shortens long options without reporting it**, so descriptions travel in the
  instructions and anything that may not fit is refused first (moguri-decision 0.1.2).
- **The chosen revision is read from Laya's health page after the answer.** That shows
  what is loaded, not which weights answered. It is the best evidence the server gives.
- **Keys live in the profile's secret storage.** A Laya key belongs to one address.
- **Both stay "not checked on real work"** until recorded live runs exist. Advice still
  only applies inside what the user already allowed.

## D150. Moguri on another computer

**Decision, 2026-12-31, requested by the project owner** (issue 30). Protocol 149.
Design and threat model: [host-access.md](host-access.md).

- **A second listener with its own credentials**, like the phone gateway (D86), but
  speaking the service's own `/v1` protocol. Every client works with a host
  without a second implementation.
- **The local service relays.** Clients on a computer connect only to their own
  service, which adds the host's token. The token stays in one keyring, and the
  desktop window needs no right to reach other addresses.
- **What a paired computer may do is a list of groups, minus what belongs to the
  host.** A new group of commands is refused until someone adds it.
- **A paired computer can run code on the host**, because agents and terminals do.
  The limits protect credentials, trust and the host's settings, not the files the
  user can already reach. The documents say so instead of suggesting a sandbox.
- **Loopback and Tailscale or SSH, never plain HTTP to another computer.** No relay
  server of our own: it would be a paid service and another party to trust.
- **The container needs a keyring password file.** There is still no plain-text
  store for the data key.
- **A handoff to a host needs a pushed branch.** The host has its own copy, so
  anything uncommitted would be lost without a word.

## D151. One chat that hands work to the right project

**Decision, 2026-12-31, requested by the project owner** (moguri issue 188).
Protocol 150. Experimental and off by default.

- **A router, not an orchestrator.** The feed chat has one tool, `route_work`. It
  sees the user's message, project names with one line each, and the titles and
  states of recent tasks. It sees no file and no transcript, and it never retells a
  result. The user reads each agent's own last reply.
- **A task is an ordinary session in its own worktree**, not a child of the chat.
  Stopping the chat stops no task, and turning the mode off leaves normal chats.
- **Session, first prompt and record are one commit**, so there is never a task
  without a card. One refused route stops no other.
- **A project's chat is a view of its tasks.** Nothing extra shows in standard
  mode. A new task gets how the last five ended, so the context carries over.
- **Turning it on is permission to start work in any imported project.** Deny and
  ask rules still win, and approvals inside a task do not change. Clients have to
  say this at the switch.
- **Kupo with Dynamic workflow, without a choice.**
- **`settings.experiments` is a service setting**, because the service has to know.
- **Assumed until the owner decides:** four tasks at once, a check for shared files
  every 30 seconds, and the task that started later adapts. A task without its own
  worktree is not compared, since only one of those writes at a time.
- **`github.feed` names the lists it could not read**, so an empty feed is never
  mistaken for "nothing open". Security alerts need the GitHub CLI account.
- **A task notifies when its turn ends.** If CI fails later, that is a second entry.

## D152. Files and commands in the one chat

**Decision, 2027-01-01, requested by the project owner** (moguri issue 188). It
changes no stored data and no message format, so the protocol stays 150.

- **The chat is an ordinary chat, so its box is an ordinary draft.** Files, images,
  long pastes and skills use the same attachment commands. A new task and a
  continued task both get them, also an attachment the task's chat never had before.
- **The router sees names, never content.** It only chooses a project.
- **A short list of commands, the same in every client.** `/review`, `/fix-ci` and
  the other work commands travel with the message and become the workflow of each
  task. `/stop` stops the routing and no task. A reply goes to the task's own chat
  and also takes `/continue`.
- **Every other command is refused before it is sent**, with the list of those that
  work. They open a panel or a picker the mode does not show, and a mistyped
  command must not reach a model as text.
- **Every message gets its own routing turn.** Sending while one is being routed
  queues it and never steers.
- **A phone may open the chat and read its inbox.** It may not turn the mode on,
  because that is permission to start work without asking.

## D153. Moguri starts Claude Code's sign-in

**Decision, 2027-01-01, requested by the project owner.** Protocol 151, because a
running older service does not know the command.

- **Moguri runs the command, the user signs in.** `claude auth login` opens
  Anthropic's page in the browser. No password, code or token passes through Moguri,
  and the command's output is not kept.
- **Anthropic's rules** (checked 2027-01-01) forbid a third party to offer Claude.ai
  login of its own or to handle its credentials, and allow a user to sign in to the
  unmodified Claude Code. So the button names Claude Code, and nothing else is offered.
- **Only after a click.** A sign-in never starts by itself.
- **Two reasons to offer it.** Claude Code says nobody is signed in, or its own error
  says the sign-in no longer works: `claude auth status` still reports an expired one
  as signed in, so only the failed chat or model list shows it.
- **No code field.** When no browser can open, the user runs the command in a
  terminal, as before. Passing a one-time code through Moguri is not worth it.

## D154. Latency budgets hold on GitHub too

**Decision, 2027-01-01, requested by the project owner.** No protocol or stored data
change. GitHub's shared Mac is about five times slower than a developer Mac, and it
missed budgets in most runs while every local run passed. Those misses were real
work that grows with the history, so the work was cut and no budget changed.

- **A card revision skips the checks that cannot match it.** Revisions are most of a
  long history, and each one walked past every other event type on every commit.
- **A commit that only keeps a receipt does not rebuild the state.** Half of the
  commits around an attachment were of this kind.
- **The check after a deletion (D78) runs in slices of 100 events and rests three
  times as long as each slice took.** Commands sent right after a deletion used to
  queue behind it. It still authenticates every retained event. A field that is
  `undefined` in memory and absent in the stored JSON is no difference, so an
  unchanged history is no longer replaced and rebuilt after every deletion.
- **A view checks only the event headers its parent store has not checked.** A start
  opens eight views, and each one checked the whole history again.
- **A start reads the history once.** The clean-up of polling history already decrypts
  every card revision. The next read takes those, unless any connection wrote since.
  The ciphertext is also no longer parsed as JSON text before it is decrypted.
- **CI fails on a miss.** The macOS job still records every sample first, so one run
  shows all misses. The release workflow only reports, because its tree passed.
- **Rejected:** higher budgets, a factor for slow runners, and repeated samples. Each
  would hide the next regression. Memory-mapped reads saved about 4% and can end the
  process on a disk error.

## D155. Ask Moguri can search its code and read Moguri on GitHub

**Decision, 2027-01-02, requested by the project owner.** No protocol or stored data
change. Ask Moguri answered "Moguri blocked both" when asked a question, because its
own folder and every search were refused.

- **Same folder, other spelling.** Claude Code reports its working directory as the
  disk spells it (`moguri`), while the chat can hold another letter case (`Moguri`).
  The path check compared text and refused every absolute path. `pathInRoot` now
  accepts a prefix that differs only in letter case when both names are the same
  directory on disk (device and inode). Symbolic links and other aliases are still
  refused. This helps every chat and every harness, not only Ask Moguri.
- **Read-only commands.** Claude Code may have no search tool of its own and then
  searches with `grep`. An Ask Moguri chat accepts commands that
  `moguri-read-command.ts` recognizes: an allowlist of programs and flags, on paths
  inside the folder, without variables, substitutions, redirections or scripts.
  Everything else is refused with a reason that says what works. Other read-only
  chats keep refusing commands: their folders are the user's projects.
- **`moguri_github`** reads only Moguri's public repositories, without an account or
  token, so it works for a user who has not set up `gh`. Search qualifiers are
  dropped, so a search can't be pointed at another repository.
- **Loading a tool's description** (`ToolSearch`) is not an action and needs no review.
- **Settings are unchanged (desktop app D94):** the agent proposes, and only the user's click on
  the card changes a setting.
- **Rejected:** letting `gh api` through, because it uses the user's account, and a
  general read-only shell, because a list of forbidden commands always misses one.

## D156. Follow an external session, and answer its questions

**Decision, 2027-01-02, requested by the project owner.** Protocol 152. Extends D127.

- **Phones are told only about followed sessions.** Before, every external permission
  request notified. Following is off by default, per session or for all sessions of an
  agent, and the choice for one session wins.
- **The end of a turn notifies too**, with the reply when previews are on. That needs the
  state before a change, so `external.session_observed` now carries it.
- **Questions use the hook that is already installed.** Claude Code's documentation lets
  a `PermissionRequest` reply hand back the question tool's input with answers.
- **Allow is refused for a question.** It would run the tool with no answer.
- **A followed session may wait for a phone.** Its requests are held for up to 120
  seconds with nobody connected, but only while a phone gets notifications.

Tests: `tests/external-follow.test.ts`.

## D157. Skill folders are open to every Local session

**Decision, 2027-01-02, requested by the project owner.** No protocol or stored data
change. An agent loaded a skill and then could not read the files the skill names,
because every path outside the project was refused.

- **Reading is always allowed**, whatever the kind of session, mode or default decision.
  The user chose these folders, and Moguri already loads instructions from them.
- **Changing a skill always asks.** A skill instructs every later session, so Autopilot
  and remembered approvals do not cover it.
- **A catalog in Git gets a draft pull request**, offered by the agent and opened only
  after the user agrees. Its worktrees count as skill folders, or the change could not
  be made there.
- **Links are followed to where they end**, because skills are usually installed as
  links into a catalog. Secrets and links that leave the folder stay closed.
- **Rejected:** a setting to turn this on, and opening whole repositories.

Details: [skill folders in a session](skills-tools-artifacts.md#skill-folders-in-a-session).
Tests: `tests/skill-folders.test.ts`.

## D158. Start a Claude Code session from Moguri

**Decision, 2027-01-02, requested by the project owner.** Extends D127. No protocol
number or stored data change: one command, `external.start`, and no new event.

- **Claude Code only, and only in a project's folder.** `claude --bg` is documented to
  start a session and return. Codex documents nothing like it, so Codex, Antigravity
  and Gemini CLI start as Moguri chats on their own agent.
- **The prompt is not stored.** It is in Claude Code's own transcript.
- **No intent event.** An action event belongs to a session, and there is none yet. A
  start with an unknown outcome is reported as such and never repeated.
- **Not from a phone.** It runs an agent in a repository without Moguri's approvals.

Details: [starting a session](external-sessions.md#starting-a-session-d158).
Tests: `tests/external-start.test.ts`.

## D159. Documents open faster

**Decision, 2027-01-02.** Opening the first document took up to 2 s on a slow Mac, over
its 1.5 s budget. The budget stays. No protocol or limit change.

- **The watchdog thread has its own small source.** It used to load the whole worker,
  parser included, before the worker loaded the same files again.
- **The parser loads while the watchdog starts.** A document is still read only once the
  watchdog runs.
- **The worker's packages are in one file**, like the SSH bridge's. PDF.js stays in
  `node_modules` and loads only for a PDF.

On an Apple silicon Mac a small DOCX went from 240 ms to 74 ms (median of 20).
Tests: `tests/documents.test.ts`, `tests/attachment-captures.test.ts`.
