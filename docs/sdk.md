# Moguri SDK

Moguri is one importable SDK, with terminal and desktop clients on top. The
service is the only durable writer; the SDK exposes its typed commands,
queries, sequenced events, optimistic revisions and cancellation. Electron does
not own a second agent loop, settings store or provider connection.

This is `@moguri-dev/sdk`. Clients reach it only through its entrypoints: the
browser-safe root (`@moguri-dev/sdk`), `@moguri-dev/sdk/node`,
`@moguri-dev/sdk/react` and `@moguri-dev/sdk/mcp`, plus `./remote-bridge`,
`./sandbox-distribution` and the unstable `./testing` entry listed in the
[development guide](development.md#package-entrypoints). Per
[D75](architecture/decisions.md#d75-sdk-and-tui-split-repository-moves-and-homebrew-prerequisites)
this repository is the SDK's source of truth, extracted with history from the
Moguri desktop repository. The `moguri` CLI commands mentioned below ship with
the CLI in the client repositories, which drive the same SDK calls. SendBox
moved to `sendbox-dev/sendbox`: packaging and the Sandbox updater read it there,
and qualification verifies the pinned release's provenance there
([D80](architecture/decisions.md#d80-sendboxs-repository-move),
[D81](architecture/decisions.md#d81-reading-sendbox-at-its-new-name),
[D133](architecture/decisions.md#d133-sendbox-0210)). Managed
worktrees adopt an agent's in-worktree branch rename, and chats are named before
the first solver call
([D82](architecture/decisions.md#d82-agent-branch-renames-and-naming-before-work)). Protocol
**128** adds `agent.title_reported` (Claude Agent chats are named on their first
turn by the running model), `command` lifecycle follow-ups after background
commands, harness steers as interrupt-and-continue, and falls back from a
retired default model to the latest chat's model with source `last-used`
([D87](architecture/decisions.md#d87-agent-harness-follow-through-and-first-turn-names)). Protocol
**124** adds the Gemini API, Vertex AI, Amazon Bedrock, Azure OpenAI, xAI,
Mistral, Groq and DeepSeek hosted providers with `settings.hostedProviderOptions`
(Bedrock Region, Azure endpoint and deployments, passed as the fourth argument of
`sdk.models.hosted.setKey`), and the Antigravity Agent and Gemini CLI Agent ACP
harnesses (`settings.antigravityAgent`, `settings.geminiAgent`,
[D79](architecture/decisions.md#d79-cloud-and-catalogue-hosted-providers-and-acp-agent-harnesses)).
Protocol **123** makes `moguri-dev/moguri` the release repository (still accepting
`mbianchidev/moguri`), adds dated `next` provider prices, the
`PricingResponse.stale` provider list and the `aistudio.google.com` Gemini
price source ([D77](architecture/decisions.md#d77-provider-price-refresh-dated-prices-and-freshness)).
Protocol **122** adds the merged PR `headBranch` state, the live `disk` event frame
(`ClientState.disk`, `sdk.application.disk.current()`) and reviewed profile
imports (`sdk.profiles.imports`, [D76](architecture/decisions.md#d76-reviewed-profile-imports-and-live-disk-usage)).
Protocol **121** accepts update manifests from either release
repository. It also added `UpdateStatus.manager` for Homebrew, which
[D117](architecture/decisions.md#d117-an-app-homebrew-installed-updates-itself)
removed.

Current source uses protocol **103** for
[owned reviewed-script Sandbox execution](architecture/content-review.md#reviewed-sandbox-script-change-contract),
preserving protocol102's exact native candidate/private-root identities and
protocol **101** for
[reviewed repository trust, isolated task defaults and recoverable output](architecture/repository-workflow-defaults.md).
It preserves protocol100 script Inbox approval and protocol99
[session Inbox and explicit skill-load evidence](architecture/session-inbox.md),
on top of genuine98 [Local source admission and full-Env per-turn rewind](architecture/skills-and-rewind.md).
The additive upgrade preserves the actual95/96/97/98 lineage, ciphertext, owners,
receipts and all-role accounting. Root/React entrypoints remain browser-safe;
service startup and execution stay in the explicit lazy Node entrypoint.
Protocol **95** introduced the
[unified My Work inbox](architecture/my-work.md). Its source/refresh/job/attention
state is profile-owned and retained by the existing event authority.
Genuine94 adds the inbox marker atomically; older healthy services require
reviewed upgrade rather than silently omitting this API. Root/React imports
remain browser-safe and Node GitHub execution stays explicit.

## Repository trust and workflow defaults

```ts
const { preview } = await sdk.repositoryTrust.preview(projectId);
// Actual user reviews the exact Local root, existing source digests and exclusions.
await sdk.repositoryTrust.trust(preview);
const trust = sdk.repositoryTrust.get(projectId);
if (trust?.status === "trusted") await sdk.repositoryTrust.revoke(projectId, trust.revision);

const task = await sdk.sessions.create(projectId, "Isolated task");
const session = sdk.sessions.get(task.id!);
if (session?.workspaceId) await sdk.workspaces.wait(session.workspaceId);
// Explicit user opt-out for this new task only; never moves an existing session.
await sdk.sessions.create(projectId, "Attached checkout", undefined, undefined, "checkout");
```

Trust is actual-user authority over exact existing tracked script entrypoints,
not model advice or execution permission. Its project-owned encrypted baseline
survives session deletion. `repository.trust_recorded` stores monotonic
approval/revocation; `repository.script_reserved` atomically retains each
original source-bound model attempt before effects. New/changed/generated/
downloaded/package scripts and changed dependency inputs cannot inherit trust.
Live validation binds the exact Local root/worktree, original Git common
identity, profile/project, source bytes, dependency inputs and current policy.
`run_script({path, interpreter, args?})` is the trusted variant; callers cannot
provide trust authority. The ordinary reviewed variant retains its original
`reviewId`, digest/revision and one-attempt semantics. Both use the existing
private-pipe source executor and normal approvals. Unsupported transports fail
without fallback; entrypoint authority is not transitive-code confinement.

For new single-project Local Git tasks, worktree/change-set/job/session intent
commits atomically. `workspaceOrigin: "default-worktree"` identifies that actual
choice; explicit bindings/checkout opt-outs have their distinct origins.
Never dispatch files, tools or consoles until the retained workspace is ready.
Legacy sessions are not moved or relabelled; non-Git folders have no invented
managed-worktree origin. Automatic multi-repository worktrees are not qualified:
new Local Git groups refuse an implicit base-root fallback.
Project preferences `repo.workspaceMode` and `repo.pullRequests` default to
`"worktree"`/`"draft"` when absent. CLI `session create --workspace-mode checkout`
opts out explicitly. First-party draft-PR guidance enters capture/sizing before
admission; it does not grant GitHub writes, authentication or merge.

Since protocol 132 (D99) `settings.workspace.mode` chooses where those
worktrees live: `home` (default, `<worktreesFolder>/<repository>/wt-<topic>`
with `worktreesFolder` defaulting to `$HOME/.moguri/worktrees`), `repository`
(`<repository>/.moguri/worktrees/wt-<topic>`, with `.moguri/` ignored in Git)
or `direct` (the repository's own checkout, local branches). A project's
`repo.workspaceMode` wins when set. `ManagedWorkspace.placement` records the
folder. A session may run `git worktree add` only to those same locations;
any other target is denied. `settings.workspace.staleWorktreeDays` (default
14) removes clean agent-made worktrees nothing touched for that long.
`settings.savedFilters` stores named session searches.
`settings.favoriteModels` stores starred model IDs (protocol 141, see
`models.setFavorite`).

`workspaces.reviewCleanup(projectId?)` lists the managed worktrees of one project
or of all with a `state`: `ready`, `review` (its `reason` names ignored files that
would be deleted) or `kept`. Pass one entry to `workspaces.cleanUp(entry)` to
remove it. The branch stays, and uncommitted changes are never discarded (D120).

`turn.recovery_entered` binds one original unconfirmed partial result to its
actual turn/step/call. The service restricts subsequent model tools and dispatch
to read-only inspection; uncertainty and root quarantine remain retained.
Only actual started Local command/script process ownership can carry
`tool.completed.cleanupConfirmed: true`. Opaque MCP output cannot provide that
proof. Confirmed recoverable command failures can continue without replay;
actual Stop and unknown accounting still prevent continuation.

## Source admission and checkpoints

`sdk.skills.find` and `sdk.skills.read` are discovery/diagnostic previews.
`inspect(sessionId, skillId, expectedDigest)` returns complete supported source,
dependency/provenance inventory and an exact review digest. Only an actual-user
`admit` command can retain scoped, expiring publisher evidence and restrictions:

```ts
const { inspection } = await sdk.skills.inspect(sessionId, skill.id, skill.digest);
const grant = await sdk.skills.admit({
  sessionId, skillId: skill.id, expectedDigest: skill.digest,
  expectedInspectionDigest: inspection.digest,
  publisher: { kind: "unverified-local", acknowledge: "publisher-not-verified" },
  access: "read-only", paths: ["."], validHours: 24,
});
const source = await sdk.skills.consume(sessionId, skill.id, skill.digest);
// source.body is complete untrusted guidance, not permission.
await sdk.skills.revoke(sessionId, grant.id!, 0, "Reviewed source revocation");
```

`sdk.capabilities.delete(capabilityId, expectedRevision, true)` removes one
standalone imported skill from its project's registry after an exact revision
check. Plugin-owned skills (`capability_plugin_owned`) and other capability kinds
(`capability_delete_kind`) are refused. Admissions of a deleted skill fail closed
on their next check; earlier versions remain in the encrypted event history.

Use the unverified option only after reviewing a Local/registry publisher
acknowledgement. Archives require `publisher.kind: "pinned-ed25519"`, an explicit
identity label, public key and signature of `skillSignaturePayload(origin)`.
The signature covers exact version/artifact/file hashes, not an external PKI or
automatic trust in the identity label. Protocol 112 adds
`sdk.skills.savePublisher(identity, publicKeyPem)` (returns the SPKI SHA-256
fingerprint as `id`) and `publisher: { kind: "saved-ed25519", fingerprint,
signature }`, plus `sdk.skills.block("key" | "artifact", sha256, reason)` for
permanent per-profile blocks; the snapshot exposes `skillPublishers` and
`skillTrustBlocks`. `inspection.scan` carries the deterministic
`SourceIndicatorReport` (also exported as `scanSourceIndicators` for previews),
and `scriptReviews.read` returns `indicators`. Findings are advice, never grants. `audit(sessionId)` returns original
admissions and monotonic revocations. `use` inserts the complete selected source
into an exact current draft; it fails rather than truncating an oversized draft.
`consume` records model delivery and is also used by the outward MCP gateway.
Every later model/tool admission rechecks source authority. Inherited context
retains its original source owner and can only narrow the consumer's current
permissions at the same actual Local root.

`sdk.checkpoints.list(sessionId)` returns real checkpoints, abandoned/current
capture metadata, retained rewinds and an honest count of uncaptured historical
turns. `read` exposes the before/terminal manifests and informational state.
`settle` explicitly stops owned work. `preview` requires one exact target and
`"conversation"` or `"workspace"`; it reports exclusions, blockers, conflicts
and preserved state. After actual-user review:

```ts
const { preview } = await sdk.checkpoints.preview(sessionId, checkpointId, "workspace");
await sdk.checkpoints.apply(sessionId, checkpointId, "workspace", preview.digest, [
  { root: preview.files[0]!.root, path: preview.files[0]!.path, choice: "keep-current" },
]);
```

Supply a decision for every conflict, never infer user confirmation from a
model verdict. Fresh root/profile/store/peer, policy, context, bytes and revision
checks run at effect time. Local, pinned Remote and private Sandbox share this
API, but retain their distinct execution/backup/publication boundaries.
`inspect`, `stop` and `acknowledge` bind the original operation and exact
inspection digest; partial work never becomes completed through acknowledgement.
`prune` and `pruneCapture` revoke only reviewed snapshot compartments, preserving
history witnesses, actual filesystem backups, artifacts and costs.
Restart never fabricates old captures or replays tools/model calls.
See [CLI/TUI/desktop usage](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#local-skill-admission-and-per-turn-rewind).

Protocol **94** added authenticated exact-project GitHub
search/read tools and native single-Enter input. The metadata-only upgrade
preserves encrypted events, grants, receipts and saved provider source; fresh
tool-ID normalization happens before the first new completion, not on replay.
The [follow-up contract](architecture/session-github-workflows.md#protocol94-github-and-input-follow-up)
retains original protocol93 qualification and its separate native gates.
It preserves protocol93 PR-bound CI watches and protocol92 integrated
model/control/candidate paths. Protocol **91** added
[reviewed URL-list imports and actual-user shared-config remote changes](architecture/repository-management.md),
preserving protocol90 naming/live input and protocol89
[indexed event reads, responsive startup/lifecycle and counted session navigation](architecture/startup-responsiveness.md).
The atomic read-index migration preserves genuine 88 ciphertext, keys, grants,
receipts, budget holds and saved input. Its root-owned global capacity reuse
never caches speculative transactions or treats unknown usage as free.
It retains protocol **85**
[owned SSH/native decisions, metadata finishing and model-free scheduled preparation](architecture/owned-model-transports.md).
It preserves protocol84
[retained model recovery, scheduled input and evidence-qualified Kupo modes](architecture/recovery-scheduling-kupo.md),
preserving protocol83 content/script safeguards and protocol82
[shared workflow commands, ranked methods and direct MCP schemas](architecture/command-tool-preferences.md).
It retains protocol81
[exact session request recovery](architecture/session-reliability.md#explicit-selection-and-retained-request-follow-up)
and [built-in reviewed Git](architecture/github-workflows.md#git-operations).
It preserves the genuinely combined80 model-continuity, theme, queued-command,
project-folder and grouped-Sandbox lineages and their original encrypted history.
Its distinct workflow-command and tool-preference migration markers are appended
atomically alongside the preserved81 markers; earlier native/package
receipts qualify only their original bytes. Existing features include
[direct effort and exact context-window shortcuts](architecture/model-controls.md#direct-tuning-slash-commands),
[cascading model controls and complete slash discovery](architecture/model-controls.md#cascading-menus-and-complete-slash-discovery),
[per-question refreshed side context](architecture/session-reliability.md#per-question-side-context),
[saved turn, cache and live usage telemetry](architecture/chat-activity.md#retained-telemetry-follow-up-contract),
[session reliability, streaming dictation and shared controls](architecture/session-reliability.md),
[automatic Kupo and its shared capability inventory](architecture/automatic-kupo.md),
[project Kanban continuation and provider-equivalent prices](architecture/project-kanban.md),
[remembered approvals and repository-aware GitHub workflows](architecture/session-github-workflows.md),
[skill gateway and graphic workspace dashboards](architecture/workspace-experience.md),
[lean tools and coordinated sessions](architecture/lean-tooling.md),
[session-owned candidate cleanup](architecture/candidate-cleanup.md),
shared-global/last-selected model defaults and
[ephemeral browser control](architecture/agent-browser.md).
Schema 57 rekeys only exactly recorded generation output and retains required
accounting; the earlier schema-55 model-default upgrade is metadata-only.
Schema 58 strictly converges the candidate-retention and earlier development
lean-tooling lineages using their actual markers, preserving both guarantees.
Older running services require reviewed restart.
`ToolPreferencesSchema`, `toolMethods`, `defaultToolPreferences` and
`effectiveToolPreferences` are browser-safe exports. Set the complete four-ID
`settings.values.toolPreferences.order` with an exact settings revision, or
reset the `toolPreferences` section. Ranking is model advice, not permission.
`sdk.workflows.start(sessionId, kind, prompt?, expectedDraftRevision?)` shares
the new presets; `sdk.sessions.spawnPrompt(sessionId, prompt, expectedDraftRevision?)`
atomically assigns an actual Manual child. `/continue` takes no prompt.
Direct MCP aliases are model-facing discoveries, not user-supplied permission
metadata or a new credential API.

## Unified My Work

`sdk.myWork` owns one explicit cross-repository attention workflow. Sources start
empty; discovery/configuration selects one actual Local project/workspace root,
upstream and numeric controller `gh` account. It never scans other repositories,
switches credentials, inherits an SSH account or starts a scheduler/model.

```ts
const { preview } = await sdk.myWork.previewSource({
  env: "Local", projectId: "explicit-project",
});
// Display the exact account/root/upstream review and get actual user consent.
const source = await sdk.myWork.configure(preview, true);
const admitted = await sdk.myWork.refresh([source.id!]);
const { refresh } = await sdk.myWork.wait(admitted.id!);
const inbox = await sdk.myWork.query({ category: "pending-review", state: "open" });
// refresh.status describes the read, never CI success or merge clearance.
```

`query(filters,{offset?,limit?,signal?})` reads retained observations only.
Filters include exact `itemId`, category (`open-pr`, `pending-review`, `failed-ci`,
`unresolved-thread`), repository, numeric account ID, project/source ID, PR state,
freshness and text. Canonical item IDs are stable across category/head/state
changes. Each `MyWorkEntry` retains separate account/root associations, exact
related session IDs, original/current-head CI watches and prior complete
evidence. Incompatible heads are not combined; missing/failed sources remain
visible even when no item matches the selected filter.

`status()` returns original sources/refresh ownership. `read(id,{sourceId?,
metadataOnly?,signal?})` inspects immutable original observations without resolving
a replacement root. `wait` uses metadata-only reads and never retries dispatch.
Responses are bounded to 8 MiB; select an original source or refine page size/
filters instead of accepting a truncated response. A refresh covers at most
100 configured sources, 1,000 tracked PRs per source, 1,000 requests/threads per
PR and the existing count-checked CI bounds. Complete within five minutes means
an observed collection, not atomic provider state or continuously watched CI.

`refresh(sourceIds?,{timeoutMs?,commandId?})` admits one retained read job.
Identical concurrent requests reuse its original identity; competing sets fail.
`cancel(id)` stops only that inbox reader, never a retained CI watch or GitHub
job. Stopped/failed/partial reports preserve earlier observations.
Unconfirmed cleanup blocks overlapping reads until
`inspect(id,revision,originalInputDigest,true)` records actual user inspection.
The original remains partial/unconfirmed; inspection is not cleanup proof,
permission or replay. Missing receipts cannot authorize another reader.
`toggle(sourceId,revision,enabled)` changes only explicit source configuration.
Changed root/upstream/policy/account needs a new review.

`navigate(itemId,sourceId)` returns exact retained session associations, without
provider reads or writes. `previewFollowup(itemId,sourceId)` separately rereads
that exact source, and `start(preview,sourceId,true)` reuses `session.from-work` to
create one idle session with an unsent draft and ordinary project controls.
It does not check out a branch, send a prompt or approve tools. `markRead(itemId)`
only acknowledges existing attention. User/team/bot/mannequin/enterprise-team
review requests and unresolved/outdated threads come from actual provider state;
team membership and model answers are never inferred.

CLI: `moguri my-work query --filters JSON`, `source PROJECT_ID`, `configure
PROJECT_ID --digest SHA --confirm-review`, `status`, `refresh [SOURCE_IDS]`,
`read REFRESH [SOURCE]`, `wait REFRESH`, `stop REFRESH`, `navigate ITEM SOURCE`,
`followup ITEM SOURCE`, `start ITEM SOURCE --digest SHA --confirm-review`, and
`inspect REFRESH --revision N --digest INPUT_SHA --confirm-review`.
TUI's **My Work** tab and `/my-work` share these APIs; slash commands stay
ordered user commands, not model prompts. Desktop's Dashboard / My work keeps
the active-session dashboard and adds the inbox, filters, original reports,
read acknowledgement and explicit scoped follow-up.

## Repository import and remote relocation

`projects.imports.preview({text,parent})` accepts up to 100 URL/bullet lines and
returns a `RepositoryImportPreview` with every normalized source, canonical
destination and clone/register/duplicate/conflict decision. Preview does not
clone or authenticate. Submit the unchanged review with
`projects.imports.start(preview,true,commandId?)`; retain that canonical command
ID if its acknowledgement is lost. The result ID names a profile-owned batch,
not a completed import.

`projects.imports.list()` reads the shared snapshot;
`read(batchId)` returns the original encrypted review and live per-item results.
`wait(batchId,{signal?,timeoutMs?})` waits for the existing job, never retries it;
`cancel(batchId)` cancels only that original owner. Earlier successes and partial
directories survive. A partial batch is not whole-batch success. Unknown effects
retain their writer boundary even when a destination is missing. Only after
actual inspection may
`acknowledge(batchId,line,expectedRevision,true,commandId?)` release that exact
terminal partial item's hold. It neither asserts cleanup nor starts another clone.

```ts
const { preview } = await sdk.projects.imports.preview({
  text: "- https://github.com/generated-owner/one\n- git@github.com:generated-org/two.git",
  parent: "/absolute/existing/parent",
});
// Present all entries and obtain actual user review before this call.
const started = await sdk.projects.imports.start(preview, true);
const { batch } = await sdk.projects.imports.wait(started.id!);
if (batch.status !== "completed") {
  console.error(batch.status, batch.items);
}
```

`projects.remotePreview(projectId,remote,url,workspaceId?)` explicitly reviews a
Local checkout and every linked worktree sharing its common config.
`projects.setRemote(preview,exactConfirmations,true,commandId?)` reuses the
independently retained Git operation API; read/wait/cancel/acknowledge through
`sdk.github`. It atomically changes only the reviewed remote URL fields without
fetch/push/authentication or changes to branches, index and working bytes.
The review includes Git's actual expanded fetch/push URLs for each worktree;
safe same-repository HTTPS-to-SSH rewrites do not become an undocumented fallback.
Current metadata/reviews and scoped remembered Local Git/command approvals are
invalidated; immutable PR/candidate sources and accounting remain unchanged.

`git.remote.set` is an actual-user action in `GithubActionSchema`, deliberately
excluded from model-facing `GitActionSchema`/`git_write`. Remote/Sandbox sessions
cannot borrow a Local scope. Browser and React exports contain these typed APIs,
not Node filesystem/process code. Protocol91's paired import/remote markers
preserve original 88/89/90 ciphertext, receipts, grants and unknown holds.

## Retained event storage (protocol 138)

Protocol 138 (D121) keeps each event's sealed payload once, inside `data`.
Opening an older store drops the duplicate `events.payload` column and compacts
the file once. No SDK method, event or snapshot changes; clients only need the
matching protocol. Tools that read `state.sqlite` directly should use
`json_extract(data,'$.payload')`.

## Recovery, scheduled input and Kupo

These methods use the same authenticated immutable-profile SDK and existing
`/v1/commands`, snapshot and event authority. A command result identifies retained
intent/admission, not successful model work. Preserve an uncertain command ID
and inspect its original receipt rather than sending a replacement.

| Surface | Contract |
|---|---|
| `sessions.retry(sessionId, failureId?, revision?)` | Retry the original last eligible model failure; preserve draft/context/queue and earlier effects. Read `Snapshot.modelFailures` and `modelRecoveryCycle` for actual state. |
| `scheduledPrompts.create(sessionId, timing, draftRevision?)` | Capture and consume only the exact saved draft/attachments/controls into a durable unsent record. |
| `scheduledPrompts.list(sessionId?)` | Read this profile's original scheduled records. `scheduled`/`blocked` stay outside model history; `queued` is claimed but not a sent prompt until `admitted`. |
| `scheduledPrompts.sendNow(id, revision?)` / `cancel(id, revision?)` | Share one-at-most timer ownership; cancel only undispatched original input, not an unrelated turn. |
| `routing.modes(sessionId)` | Read mode readiness and genuine unmet gates. Each available mode also lists `workflows` (D56): Single, Cascade, Critique and Council with availability, a reason, eligible `[draft, escalation or critic]` `pairs` and eligible Council `modelIds`, ignoring a particular request's size. No classification or model call. |
| `routing.options(sessionId, proposedOptions?)` | Review exact shared working-window/thinking eligibility for automatic, explicit Single or reviewed Compound Kupo in the owning Env. Compound includes its classifier and every eligible route role's real output bound. Returns eligible model IDs, genuine common presets/efforts and an explicit unavailable reason, without changing controls or calling a model. |
| `sessions.kupoMode(sessionId, mode, revision?)` | Explicitly select `balanced`, `savings`, `performance` or `dynamic` for automatic Kupo without changing autonomy/Env. Dynamic records the concrete mode it applied as `plan.mode` on each routing turn. |
| `routing.profileDraft(input)` | Prepare an unpersisted source-review assertion; explicitly save its exact profile in the full Kupo policy after reviewing it. |
| `tools.history(sessionId, input?)` | Page retained original public prompt/model/tool/answer sources, including after compaction; no private roles, console data, hidden thinking, drafts or queued input. |

### Interrupted chats (protocol 115)

| Surface | Contract |
|---|---|
| `sessions.interrupted()` | Chats with a recorded `Session.interruption` (`cause`, `turnId`, `queuedItemIds`, `at`) that are not archived. |
| `sessions.continueInterrupted(sessionId)` | Release the recorded waiting prompts and, when a turn was running, queue the continue workflow ahead of them. Rechecks policy, Env and model. |
| `sessions.continueAllInterrupted()` | Continue each interrupted chat; returns `{ sessionId, error }` per chat so one failure doesn't stop the rest. |
| `sessions.dismissInterruption(sessionId)` | Forget the record without continuing; held prompts stay held. |
| `sessions.setContinueAtReset(sessionId, on)` | Protocol 141. The chat's own choice to continue when its usage limit resets (`session.limit.continue_at_reset`). It overrides `interactions.continueAfterLimit` both ways. Before a limit (protocol 149) it is kept as `Session.continueAtReset` and copied to the next one. Refused when turning it on for a limit with no `resumeAt` (`limit_not_resumable`, with the reason). |
| `sessions.continueAllAtReset()` | Protocol 141. Turns the choice on for every limited chat that has a `resumeAt`. Returns `{ changed: string[], skipped: { sessionId, reason }[] }`; a chat already on is in neither list. |
| `limitApproaching(snapshot, session, now, threshold)`, `describeLimitApproach(approach, automatic)` | Protocol 149. The plan limit this chat is close to (`label`, `used`, `resetsAt`, `window`) or null, and one sentence about it. Pure. |
| `savedModelProblem(providerState, modelId)` | Protocol 149. Why a saved model cannot run (`reason`, `message`), which setting fixes it (`setting`) and for which provider, or null. Pure. |
| `integrations.githubCard(url)`, `createdPullRequests(session)` | Protocol 149. One pull request or issue at a glance by address, without a project; and the pull requests a chat opened with `gh pr create`, latest last. |
| `ideas.list()`, `get`, `create(text, projectId?)`, `update`, `start(id, { sessionId? })`, `reopen`, `delete` | Protocol 149. Notes for later that no model reads until `start` sends one to a chat ([ideas](architecture/ideas.md)). |
| `handoff.note(id, { kind?, note? })`, `start(id, target, { note?, full? })`, `advise(...)`, `useAdvice(adviceId)` | Protocol 149. Let another agent, model or custom agent continue a chat's task, or give a read-only second opinion. See [handoff](architecture/handoff.md). |

`settings.interactions.continueInterrupted` (`ask` or `always`) controls
whether the service continues interrupted chats automatically after a restart.
`settings.interactions.autoSendQueue` (protocol 117, absent means `true`) starts
the top prompt the user held after each completed turn
([D53](architecture/decisions.md#d53-queued-prompts-you-held-start-after-each-completed-turn)).
Protocol 117 also adds optional `settings.user.name`, which the service adds to
every chat's system prompt as an escaped `<user-name>` block, and
`settings.onboarding.completedAt`, which clients use to show first-run setup once
([D54](architecture/decisions.md#d54-getting-started-an-optional-name-and-a-quieter-desktop-look)).
`executeInterruptedCommand` is the shared `/interrupted` helper. See the
[contract](architecture/interrupted-sessions.md).

Protocol 131 adds cause `limit` with `interruption.limit` (`harness`,
`resetsAt`, `resumeAt`) when Claude Agent or Codex Agent stops at its usage
limit. The service continues the chat at `resumeAt` unless
`settings.interactions.continueAfterLimit` is `false` (`/interrupted limits
ask`); `continueAllInterrupted` skips chats whose limit has not reset yet.
`describeInterruption(interruption, automatic)` and `describeHarnessLimit`
give the shared wording. `Snapshot.harnessPlanLimits` holds the subscription
windows a harness last reported (Claude Agent's 5-hour and weekly limits:
`window`, `status`, `utilization` percent, `resetsAt`, `observedAt`). It lives
in the service's memory and refreshes with each report.
`sessionPlanLimits(session, snapshot.harnessPlanLimits)` returns a Budget label
such as `5h 42% · week 18%` for a harness chat with an unlimited budget, or null
to show the budget as before; `describePlanLimits` formats one harness
([D92](architecture/decisions.md#d92-continue-after-a-harness-usage-limit-and-phone-chats)).

Protocol 141 adds `interruption.limit.automatic`, the chat's own choice (absent
follows the setting). `limitContinuesAtReset(limit, profileDefault)` says
whether a limit continues by itself and `limitResumeRefusal(limit)` why it
cannot. `limitResetFor(snapshot, session, now?)` returns the latest reset still
ahead that blocks the chat's harness (ISO time or null), from the chat's own
limit and the rejected `snapshot.planUsage` windows. Pass it to
`scheduledPrompts.create` as an `at` timing to start new work when the limit
resets. `/interrupted at-reset ID [off]` and `/interrupted at-reset all` are the
slash forms
([D125](architecture/decisions.md#d125-continue-at-reset-per-chat-starred-models-and-ultracode)).

### Plan usage (D104, protocol 134)

`Snapshot.planUsage` lists every signed-in subscription (Claude, Codex,
Antigravity, Gemini CLI, GitHub Copilot, ChatGPT) with its `plan` name,
`windows`, `source`, `refreshable` and the last read `error`. A window has its
`model` (null for the whole plan), `minutes`, `status`, `usedPercent`,
`resetsAt` and `observedAt`. Null means the provider did not report it: show it
as unknown, never as unused. Antigravity has a text `report` instead of windows.
The field is absent without a subscription and on an older service.

```ts
await sdk.models.refreshPlanUsage(); // no model call, at most one read a minute
const plans = sdk.getState().snapshot?.planUsage ?? [];
const summary = planUsageSummary(plans, Date.now(), settings.interactions.planWarningPercent);
describePlanSummary(summary); // "About 75% left (estimate), 2 of 3 plans reported"
```

`planWindowLabel`, `describePlanWindow` and `planWarnings` give the shared
wording for details. `planWarningPercent` (1 to 100, default 80) is the warning
threshold. `/usage` refreshes and prints the report in the TUI and desktop;
`/usage warn PERCENT` sets the threshold
([D104](architecture/decisions.md#d104-plan-usage-comes-from-each-agents-own-supported-report)).

### Claude Code models and updates (D130, protocol 145)

Claude Agent's models come from the installed Claude Code
([contract](architecture/agent-harnesses.md#model-list-protocol-145-d130)).

| Surface | Contract |
| --- | --- |
| `ModelInfo.family`, `.older`, `.resolvedModel` | The model family, whether a newer version of it is offered, and the exact model an alias runs now. The Anthropic API provider sets the first two. |
| `splitOlderModels(models)` | `{ latest, older }` for a picker: show `latest`, and `older` under "More models". Works on the whole list, one provider group or a search result, and keeps the order. |
| `claudeAgentPinnedModel(modelId)` | The exact version an ID pins, or null for an alias. `claudeAgentModelName` returns the name for both. |
| `models.claudeInstallation()` | `ClaudeInstallation` or null: `version`, `latest`, `channel`, `outdated`, `models` (`reported` or `aliases`) with `modelsDiagnostic`, and `update` (`command`, `available`, `reason`, `running`, `waiting`, `last`). Also `installation` on the `claude-agent` entry of `catalogue().providers`. |
| `claudeUpdateNotice(installation)` | One line to show, or null. |
| `models.updateClaude({ confirmNoSessions? })` | Starts the update, or keeps it until Moguri's own Claude Agent chats have finished (`update.waiting`), and returns. `claudeInstallation().update.running` and `.last` (`updated`, `current` or `failed` with `error`) then follow. |
| `models.setClaudeAutoUpdate(enabled)` | Saves `settings.claudeAgent.autoUpdate`. Off by default. |
| `models.signInClaude()` | Protocol 151 (D153). Starts `claude auth login` for the selected account and returns. It opens the browser on the computer Moguri runs on, and the user signs in there. `claudeInstallation().signIn` (`signedOut`, `available`, `reason`, `running`, `last`) then follows, and the models are read again. |
| `models.cancelClaudeSignIn()` | Ends a sign-in that still waits for the user. |
| `claudeSignInNotice(installation, failure?)` | Why the user has to sign in again, in one line, or null. `failure` is the error of a Claude Agent chat's last turn and when it happened. |

Choose a model as before, with its `id`. Errors to show as they are:
`claude_agent_model` (the exact version is not offered; `claudeModelRefusal`
gives the same words before sending), `claude_update_running` and
`claude_update_unavailable`, `claude_sign_in_running` and
`claude_sign_in_unavailable`. After `claude_update_sessions` or
`claude_update_unlisted`, show the message as a warning and offer to update
anyway with `confirmNoSessions: true`. `claudeFixedVersion(executablePath)` tells
whether a saved path stays on one version.

### Harness accounts (D128, protocol 144)

Several accounts of one agent in a profile, each with its own usage
([contract](architecture/harness-accounts.md)). Claude Agent and Codex Agent
support it; the other harnesses have one account and say why in
`HARNESS_ACCOUNT_SUPPORT[harness].reason`.

| Surface | Contract |
|---|---|
| `snapshot.harnessAccounts` / `sdk.accounts.view()` | `{ revision, harnesses[] }`; each harness has `multiple`, `reason`, `activeAccountId` and `accounts[]` (`id`, `label`, `kind`, `signedIn`, `identity`, `active`, `checkedAt`, `diagnostic`, `signIn?`). |
| `sdk.accounts.add(harness, label)` | Creates an empty Moguri-owned folder and returns the account `id`. Moguri never signs in: show the account's `signIn { command, variable, directory }` for the user to run. |
| `sdk.accounts.rename(harness, accountId, label)` | Also names the default account. |
| `sdk.accounts.select(harness, accountId)` | The account new turns use. A running turn keeps its account. |
| `sdk.accounts.remove(harness, accountId, confirmAccountId)` | Deletes that account's folder only. Refused for the default, the selected account and an account a running turn uses. |
| `sdk.accounts.refresh(harness?)` | Reads sign-in states again; no model call. |
| `sdk.accounts.usageRows(now?)` / `accountUsageRows(snapshot, now?, threshold?)` | One row per account: `label`, `usage`, `summary`, `warnings`, `source`, `checkedAt`. |
| `snapshot.planUsageAccounts` / `accountPlanUsage(snapshot, harness, accountId)` | Usage per harness and account with `accountId`, `accountLabel`, `checkedAt` and `readBy`. `snapshot.planUsage` stays the selected account's entry. |
| `sdk.sessions.limitAlternatives(sessionId)` / `limitAlternatives(snapshot, session, now?)` | For a chat stopped at a usage limit: `accounts[]` and `models[]`, each with `offered` and a `reason` when not. Null otherwise. Nothing is selected. |
| `sdk.sessions.switchLimit(sessionId, { kind: "account", accountId } \| { kind: "model", modelId })` | Continues the chat on an offered alternative. An account alternative selects that account for the harness. |

Other helpers: `harnessAccountLabel`, `supportsSeveralAccounts`,
`limitAlternativeFor`, `planBlockingWindows`, `accountsText` and
`limitAlternativesText`. Slash forms: `/usage accounts`,
`/usage account add|rename|use|remove|refresh`, `/interrupted alternatives ID`
and `/interrupted switch ID account|model VALUE`. With several accounts,
`/usage` prints one block per account with its name and last read time.

### Automations (protocol 115)

| Surface | Contract |
|---|---|
| `automations.list(projectId?)` / `runs(automationId?)` | Read `Snapshot.automations` (deleted ones omitted) and recent `automationRuns` (latest 50 per automation plus every active run). `list(null)` returns only project-free automations. |
| `automations.create(projectId, definition, { enabled, controls? })` | Capture full controls from the project defaults plus explicit overrides. `enabled` is the explicit activation; nothing runs while paused. Protocol 117: `projectId: null` creates a project-free automation from the global and profile defaults; it takes only prompt steps. |
| `automations.update(id, definition, controls?, revision?)` | Replace name, schedule and steps; overrides apply on top of the captured controls. Active automations re-anchor at the edit. |
| `automations.enable(id)` / `pause(id)` | Turn scheduling on from now, or stop future occurrences (an active run continues). |
| `automations.runNow(id)` | Start one run now in a new chat (a project-free chat with the captured Home binding when Local and `projectId` is null); refused while a run is active. |
| `automations.stopRun(runId)` / `delete(id, { stopRunning? })` | Stop a run's chat so later steps never run; delete refuses an active run unless `stopRunning`. |
| `automations.triggers(projectId?)`, `webhookSecret()`, `webhookUrl(id)` | Protocol 149: automations that start from events, a new webhook secret with the digest to put in the definition, and a webhook's address. See [event triggers](architecture/automations.md#event-triggers-protocol-149). |
| `attention.list({ type: "automation" })` | Protocol 117 Inbox entries for each run's start and outcome. `Attention.automation` holds `{ automationId, runId, runRevision, name, status }`; `sessionId` is the run's chat or null; `automationAttentionText` renders it. `attention.acknowledge` only marks an entry read. |

`AutomationDefinition` is `{ name, schedule, steps }`; `parseAutomationWorkflow`
reads the readable YAML/JSON workflow syntax after parsing, and
`executeAutomationsCommand` is the shared `/automations` helper. Semantics for
DST, missed and overlapping occurrences, script steps, project-free runs, Inbox
entries and restart are in the [automations contract](architecture/automations.md)
and [D58](architecture/decisions.md#d58-project-free-automations-and-automation-runs-in-inbox).

### Dependency roundups (protocol 119)

| Surface | Contract |
|---|---|
| `roundups.settings()` / `runs()` | Read `Snapshot.dependencyRoundup` (null until configured) and recent `dependencyRoundupRuns` (latest 50 plus every active run). |
| `roundups.configure({ sourceIds, bots?, schedule?, scheduleEnabled? }, revision?)` | Explicit My Work sources and update-bot logins (default `dependabot[bot]`, `renovate[bot]`), with an optional #6 schedule. Missing or disabled sources are refused. |
| `roundups.setSchedule(enabled)` | The schedule switch; timers only advance `nextAt`. |
| `roundups.refresh()` / `wait(runId)` / `cancel(runId)` | A run admitted with its own new My Work refresh (refused while any refresh is running); cancelling stops only that refresh's readers. |
| `roundups.query(filters?)` | The retained, model-free roundup: `updates` (one per canonical PR with every source association), `groups`, `sources` with structured problems and verbatim diagnostics, `complete`, and `interpretation: "none"`. |

`parseDependencyUpdate`, `roundupGroups`, `roundupSummary` and `roundupsSlash`
are exported. Security fields are only what the PR reports; `security: null`
means none was reported, not that a package is secure. See the
[roundups contract](architecture/dependency-roundups.md) and
[D66](architecture/decisions.md#d66-dependency-update-roundups-over-my-work).

### Personas (protocol 119)

| Surface | Contract |
|---|---|
| `personas.list()` / `runs(personaId?)` / `get(idOrHandle)` | Read `Snapshot.personas` (deleted ones omitted) and recent `personaRuns` (latest 100 plus every active run, also after deletion). |
| `personas.create(definition, preset?)` / `createPreset(preset, changes?)` | Always created `disabled`. Presets: `product-manager`, `maintenance`, `docs` (`personaPresets`). |
| `personas.update(id, definition)` / `enable(id)` / `pause(id)` | Actual-user changes; pausing stops new runs only. |
| `personas.delete(id, { stopRunning? })` / `stopRun(runId)` | Deletion refuses active runs unless `stopRunning`; a stop is recorded as requested and the run keeps the task's actual outcome. |
| `personas.matching(partial, projectId)` | Autocomplete for `@`: `matchingPersonas(list(), partial, projectId)`. |

Tag an enabled persona with `@handle` in a message (`personaMentions` shows
which tokens count). `@` is the persona trigger only; project files/folders and GitHub
files use `&` (D100).

```ts
const attachmentTriggers: { "^": "Local file or folder"; ":": "Session"; "#": "Issue or pull request";
  "&": "Project file or folder, or GitHub file"; "@": "Persona" };
type AttachmentTriggerPrefix = keyof typeof attachmentTriggers;
interface AttachmentTrigger { prefix: AttachmentTriggerPrefix; query: string; start: number }
function parseAttachmentTrigger(text: string): AttachmentTrigger | null;
function matchingPersonas(personas: Persona[], partial: string, projectId: string | null): Persona[];
```

`parseAttachmentTrigger` reads the token ending at the caret (end of `text`);
`start` is the trigger character's index. A session ID returns `:` and
`owner/repo#N` returns `#` first. `@` matches on the `personaMentions` boundary
(`personaMentionBoundary`), with a query of handle characters; a bare `@`
returns an empty query, and `a@b`, `x/@y` and `foo.@bar` return null. `^`, `:`,
`#` and `&` start a word and stop at whitespace, so `a&b` is not a trigger; a
leading `!` is a shell line. `matchingPersonas` keeps enabled personas with
`mention: true` scoped to every project or the chat's `projectId`, matches the
handle prefix case-insensitively (a leading `@` is ignored) and sorts by handle. `personaTask`, `stricterBudget`, `personasSummary` and
`personasSlash` are exported. See the [personas contract](architecture/personas.md)
and [D67](architecture/decisions.md#d67-taggable-personas-under-an-implicit-orchestrator).

### Waits, timers and the clock (D103, protocol 134)

| Call | Behavior |
| --- | --- |
| `watches.list(sessionId?)` / `active(sessionId?)` / `get(idOrPrefix)` | Read `Snapshot.watches`: active waits first, then recently ended ones. |
| `watches.create(sessionId, request)` | `{ kind: "checks" \| "run" \| "release" \| "timer", ... }`. Anything left out of a GitHub request comes from the session: its PR, its branch, its repository. A timer takes `delayMinutes`, or local `at` with an optional `timeZone`, plus a `note` or a `script`. |
| `watches.cancel(idOrPrefix, expectedRevision?)` | Ends an active wait. Nothing resumes the session for it. |

`watchTitle`, `watchStatus`, `watchState`, `watchUrl` and `watchWhen` give every client the same
words and links. `watchesSummary`, `waitsSlash`, `timerSlash` and `clockSlash`
back `/waits`, `/timer` and `/clock`; `/automations` lists active waits first.

`formatMessageTime(at, { hours })` shows a message's time, and its day once it is
older than 24 hours. `formatClock`, `formatDayTime`, `formatUpcoming` and
`describeClock` take the same options. Read the setting with
`clockHours(settings.values)`. `parseTimer("tomorrow at 9 check it", now, zone)`
reads typed times. See [waits, timers and the clock](architecture/session-waits.md).

### Review notes and the review agent (D126, protocol 142)

Review notes are comments on lines of a session's change. Moguri keeps them
and the agent sees them only when they are sent, as one prompt. The review
agent is one direct model request over the change, its files, the linked work
item and the repository's rules. It never sees the chat, and its findings
become notes. See [the design](architecture/review-agent.md) and
[D126](architecture/decisions.md#d126-review-notes-and-the-independent-review-agent).

| Method | Command or read | Use |
|---|---|---|
| `sdk.review.notes(sessionId)`, `runs(sessionId)`, `run(runId)` | snapshot `reviewNotes`, `reviewRuns` | Notes and recent runs as last received |
| `sdk.review.list(sessionId)` | `review.notes` | `{ notes, runs }` after re-anchoring open notes on the current files |
| `sdk.review.diff(sessionId, paths?)` | `session.review_diff` | The change from the merge base to the working tree: `target`, `files`, `diff`, `overLimit`. Over 512 KiB it returns no diff until `paths` picks files |
| `sdk.review.add(sessionId, { target, path, line, endLine?, side?, body, severity?, requirement? })` | `review.note.add` | A note on lines of the diff. The service records the lines' text as the anchor |
| `sdk.review.edit`, `resolve(sessionId, noteId, resolved?)`, `remove` | `review.note.edit`, `review.note.resolve`, `review.note.remove` | Change, resolve or reopen, delete |
| `sdk.review.send(sessionId, noteIds?, delivery?)` | `review.notes.send` | Sends the notes (default: every open one) as one prompt, queued or as a steer, at the session's queue revision |
| `sdk.review.fromPullRequest(sessionId, "checks" \| "threads")` | `review.notes.from_pr` | Notes from failed checks or unresolved review threads of the linked pull request. Read only |
| `sdk.review.preview(sessionId, target?, paths?)` | `review.run.preview` | `ReviewPreview`: sizes, what is missing or left out, the model, estimated tokens and cost, `inputDigest`. Calls no model |
| `sdk.review.start(sessionId, preview, paths?)` | `review.run.start` | Starts the previewed review with `confirmCost: true`. A changed input is refused (`review_input_changed`) |
| `sdk.review.stop(runId)` | `review.run.stop` | The run ends as `stopped`, with no findings |

Shapes (`packages/protocol/src/review.ts`):

- `ReviewNote`: `id`, `sessionId`, `target`, `path` (null for a note on the
  work item or a failed check), `side` (`old` or `new`), `line`, `endLine`,
  `anchor { before, text, after }`, `body`, `author` (`user`, `review-agent`
  with `runId`, `pull-request-check`, `pull-request-thread`), `requirement`,
  `severity` (`blocker`, `issue`, `suggestion` or null), `state` (`open`,
  `sent`, `resolved`, `outdated`), `sentMessageId`, `githubCommentId`,
  `createdAt`, `updatedAt`.
- `ReviewInput`: `diff`, `files [{ path, text }]`, `workItem { title, body,
  comments [{ author, body }] } | null`, `repositoryRules [{ path, text }]`.
- `ReviewResult`: `summary`, `requirements [{ text, status, evidence }]` with
  status `met`, `partly`, `missing` or `cannot-tell`, and `findings [{ path,
  line, endLine, side, severity, title, body, requirement, quote }]`.
- `ReviewRun`: `id`, `sessionId`, `target`, `status` (`running`, `finished`,
  `stopped`, `failed`, `interrupted`), `modelId`, `providerId`, `inputDigest`,
  `inputBytes`, `truncation { omittedFiles, workItemBytes, rulesBytes, unseenFiles? }`,
  `result`, `findings`, `dropped`, `noteIds`, `usage`, `error`, `startedAt`,
  `finishedAt`.

Rules a client can rely on:

- The reviewer's model is the `review.model` setting (default none). Without
  it a start fails with `review_model_missing`; an agent harness or Kupo is
  refused when the setting is saved (`review_model`).
- A review never starts by itself. Show the preview, then start it.
- `finished` means the answer was valid, not that the change is good. Show
  findings as advice and "No findings" never as an approval.
  `dropped` counts findings that did not match the diff.
- A malformed answer ends the run as `failed` with `error` and no notes.
- A run is counted against the session's budget and refused with the budget's
  own error before any model call.
- After a service restart a running review is `interrupted`.

Pure helpers for drawing notes on a diff, with no service call:
`parseReviewDiff(diff)`, `renderReviewDiff(diff, notes)` (per file: rows with
the notes that end on each line, plus `detached` notes whose lines the diff no
longer shows), `reviewNotesByLine(notes, path, side)`,
`reviewNotesOutsideDiff(diff, notes)`, `reviewDiffSide`, `reviewAnchor`,
`reviewAnchorFromDiff`, `reanchorReviewNote`, `reviewNoteLocation(note)`,
`formatReviewNotes(notes)` (the prompt text), `reviewDiffFromPatch`,
`parseReviewResult`, `reviewFindingMismatch`, `boundReviewInput`,
`reviewInputBytes`, and from the SDK `reviewNotesSummary(notes, runs)`,
`reviewRunLine(run)` and `reviewPreviewSummary(preview)`.

`/review-notes` (`reviewNotesSlash(sdk, sessionId, argument)`) is the same from
a prompt line: `list`, `add PATH:LINE[-END] TEXT`, `resolve ID`, `reopen ID`,
`remove ID`, `send [steer]`, `checks`, `threads`, `run [pr]` (shows the size
and cost), `run [pr] confirm DIGEST` (starts it) and `stop`. `/review` is
unchanged: it asks the session's own agent to review and fix.

#### Reviews of a pull request without a chat (D131, protocol 146)

`sdk.review.pullRequest` reviews any open pull request of a project's own
repository. Nothing of a chat is used and nothing is written to GitHub. Rules
and refusals: [the contract](architecture/review-agent.md#reviews-of-a-pull-request-without-a-chat-protocol-146).

| Method | Use |
|---|---|
| `notes(projectId, number)`, `runs(projectId, number)` | As last received in the snapshot, without a read |
| `list(projectId, number)` | `{ notes, runs, pullRequest }` after reading the head: outdated notes are marked, and `pullRequest.send` lists the chats notes can go to or the reason there is none |
| `diff(projectId, number, paths?)` | `target`, `files`, `diff`, `overLimit`, to draw notes with `renderReviewDiff` |
| `preview(projectId, number, paths?)` | `ReviewPreview` with `pullRequest`, `workItems` and `skippedWorkItems`. Calls no model |
| `start(projectId, number, preview, paths?)` | Starts it, with the same `paths` as the preview. `review_head_moved` when the pull request got new commits |
| `resolve(projectId, number, noteId, resolved?)`, `remove(projectId, number, noteId)` | Resolve or reopen, delete |
| `send(projectId, number, { sessionId?, noteIds?, delivery? })` | Default: every open note to the first chat of `pullRequest.send` |

Stop a run with `sdk.review.stop(runId)`. `ReviewNote.sessionId` and
`ReviewRun.sessionId` can now be null: such a record has `projectId`, and
`ownedByPullRequest(value, projectId, number)` finds it. A sent note has
`sentSessionId`. `reviewPullRequestLine(state)` is a one-line header and
`reviewOutdated(value, headSha)` compares a note or run with the head.
`/review-notes` stays about its chat.

### Phone gateway (protocol 127)

`application.phone.status()`, `configure(changes, expectedRevision)`, `pair()`
and `revoke(deviceId)` manage the phone gateway, and `phoneSlash`/`/phone` wrap
them for text clients. `PHONE_COMMAND_TYPES` and `phoneScopeViolation` define
what a paired phone may send, matching the mobile client's `scope.ts`. Since
protocol 131 that adds `session.create` (only `projectId`, a project ID or null
for a free chat), `queue.add` (without `client`), `queue.edit` (without
`attachments`), `queue.reorder` and `queue.remove`. Protocol 134 adds the session
panes: `PHONE_PANE_COMMAND_TYPES`, `PHONE_QUERY_TYPES` with `phoneQueryViolation`,
`PHONE_GITHUB_RESOURCES` and `PHONE_GITHUB_ACTIONS`. `PhoneNotification` gains the
kind `stopped` and, while `notifications.previewContent` is on, `title` and
`body`; `phoneNotificationKind` now takes the attention entry.

Protocol 137 (D113) widens the scope in three ways:

- **Session options.** `session.create` accepts `overrides` and
  `session.configure` is in scope, both limited to `PHONE_CONTROL_KEYS` (`env`,
  `modelId`, `modelOptions`, `preferredThinkingEffort`, `budget`, `kupoMode`).
  `phoneOverridesViolation(overrides)` and
  `phoneControlsViolation(current, requested)` say why a choice is refused;
  the second needs the session's controls, because `PHONE_LOCKED_CONTROL_KEYS`
  (`autonomy`, `automaticApprovals`, `verbosity`) must keep their values.
  `rememberModelSelection`, `session.autonomy`, `session.yolo` and prompt text
  that is `/yolo`, `/autonomy`, `/approve` or a `/kupo` change
  (`phoneSlashViolation`) stay refused.
  `modelsForEnv(snapshot.provider.models, env)` lists the selectable models
  and `searchModels(models, query)` filters them for a picker's search box;
  the reads `routing.options` and `routing.modes` cover a Kupo session.
- **Archive, restore, delete, continue (protocol 140, D124).**
  `session.archive`, `session.restore`, `session.delete` and `session.continue`
  (`PHONE_LIFECYCLE_COMMAND_TYPES`) with the fields the computer's own dialogs
  send. `session.delete` needs `confirm: true`; `skipCleanup` is refused.
- **Interruptions and stars (protocol 141, D125).**
  `session.interruption.dismiss`, `session.limit.continue_at_reset` and
  `models.favorite.set` (`PHONE_CHOICE_COMMAND_TYPES`), with only their own
  fields.
- **Review notes and the review agent (protocol 142, D126).**
  `review.note.add`, `review.note.resolve`, `review.notes.send`,
  `review.run.start` and `review.run.stop` (`PHONE_REVIEW_COMMAND_TYPES`) with
  only their own fields, and the reads `review.notes`, `session.review_diff`
  and `review.run.preview` (`PHONE_REVIEW_QUERY_TYPES`). Editing or removing a
  note, notes from a pull request and the `review.model` setting stay on the
  computer. Protocol 146 (D131) allows the same by `projectId` and
  `pullRequest`, with the read `review.diff`.
- **Ask Moguri.** `session.create` with `projectId: null` and
  `reference: "moguri"`, the command behind `sessions.askMoguri()`.
- **Versions.** The snapshot a phone reads carries
  `hostVersions: { sdk, app }` (`PhoneHostVersions`): the service's SDK version
  and the installed app's version or null. Version strings only.
- **Attachments.** `PHONE_ATTACHMENT_COMMAND_TYPES`: `attachment.image.add`,
  `attachment.paste.add`, `attachment.document.cancel` and the new
  `attachment.upload.add`, plus the read `attachment.staged` and `queue.edit`
  with `attachments`. Only `PHONE_UPLOAD_COMMAND_TYPES` may exceed 1 MiB, up
  to `PHONE_UPLOAD_BODY_BYTES`.

Routes, limits, error codes and threat model:
[phone gateway](architecture/phone-gateway.md).

### Session group overview and Stop group (protocol 126)

| Surface | Contract |
|---|---|
| `sessionGroups.list(projectId?)` | Read `Snapshot.sessionGroups`. Groups never cross projects. |
| `sessionGroups.overview(groupId)` | Query `session.group.overview`: the service-computed `SessionGroupOverview` every client shows. |
| `sessionGroups.stop(overview, true)` | Command `session.group.stop` with the reviewed `overview.stop.digest`. Refused with `session_group_stale` when the member set changed, and with `session_group_stopping` while an earlier stop is still settling. |

Each member has a status (`running`, `waiting_approval`, `queued`, `idle`,
`failed`, `completed`), its elapsed running time, its held-or-unheld queue count
and `BudgetTotals` from the budget ledger. A chat counts only while it is a
member: a call counts for the group the chat was in when the call was admitted,
and running time is clipped to membership. Chats that left (moved out or
deleted) are listed under `former` with what they counted while members; their
own history stays on the chat. `totals` equals the sum over `members` and
`former`, and unknown or unpriced calls stay visible as counts, never zero.
`wallMs` is the union of member running time; `elapsedMs` is the plain sum.
`pendingApprovals` lists each open approval with its chat; approving still
happens per request in that chat.

Stop group records one `session.group_stop_requested` event, then sends each
member through the ordinary `session.stop` path and records one
`session.group_stop_recorded` event per chat (`stop_requested`, `already_idle`
or `failed`). `lastStop.members[].outcome` reports `stopping`, `stopped`,
`already_idle` or `failed`; a member is `stopped` only when its own turn ended
`stopped`, and a partial or failed cancellation is `failed`. Queued prompts are
held, not deleted. A restart before a member's outcome was recorded records it
as `failed` and never re-sends cancellation. While a stop is settling, moving a
chat into or out of that group is refused. `sessionGroupSummary`,
`sessionGroupStopReview`, `groupStopToken`, `formatGroupTokens`,
`formatGroupUsd`, `formatElapsed` and `groupSlash` (`/group [show [GROUP_ID]|stop|stop TOKEN]`)
are exported for the TUI and CLI. See the
[session group overview](architecture/session-group-overview.md) and
[D84](architecture/decisions.md#d84-session-group-overview-and-stop-group).

`ScheduledTiming` is `{kind:"delay",minutes,timeZone}` or
`{kind:"at",at,timeZone,localTime,offsetMinutes}`. Use
`scheduleLocalChoices("2030-10-27T02:30","Europe/Rome")` to review both DST
occurrences, not guess one. Timings must be future and within one year.
Service-owned deadlines survive UI disconnect. Overdue schedules are checked
once after restart; no timer runs inside the client.

History defaults to twenty messages and 12,000 UTF-8 bytes per page. Retain the
returned `throughSequence`, `messageOffset`, `limitMessages` and `digest` for byte
continuation with `nextOffset`. Only after that window ends, advance to
`nextMessageOffset` with a new digest. Its boundary is explicitly
`scoped-controller-public-history` in every Env, not authority to read a
workstation/remote filesystem. Model access still needs ordinary tool policy.

Common errors include `revision_conflict`, `model_retry_*`, `schedule_changed`,
`schedule_dst`, `schedule_terminal`, `routing_effort`, `routing_frontier`,
`routing_evaluation`, `routing_context_bound` and `budget_*`. These retain
original input and distinguish changed authorization, unsupported transport,
source review, unknown accounting and exhausted capacity. Do not repair/clamp
a request, infer zero cost or treat model confidence as permission.

Pooled tuning uses the existing revision-bound
`sessions.modelOptions(sessionId, options, revision)` command. Review with
`routing.options` first, then save an explicit choice. Unsupported pool members
are excluded before classification; the exact actual prepared role is checked
again before dispatch. A configured classifier is never silently replaced.
The model's advertised binding remains unchanged even when its admitted working
ceiling is smaller. Kupo routing preference, Env, autonomy and cumulative budget
remain distinct. Its classifier and qualified per-model mapping select actual
thinking automatically; manual Kupo effort commands return `routing_effort`
without mutation or inference. Old overrides remain retained and blocked until
explicitly cleared; context and budgets are not silently changed. Performance
still requires its qualified maximum context and High or xhigh (never Max). Complete future
reviews/revisions and finite holds use the same
selected ceiling.

Reviewed Compound additionally binds these options into its immutable
`policyJson`, checks every complete future role/test envelope before admission
and rechecks actual options/metadata at dispatch. The source/staging/test
review remains mandatory; ordinary chat does not start a compound implicitly.

The desktop model menu exposes Kupo **Routing** and **Context window**, with
automatic thinking, and no role-effort override. `routing.options.thinkingLevels`
remains an empty compatibility field, not user-selectable pooled thinking.
SDK, CLI and actual TUI share `/thinking`,
`/effort`, `/context-window` and `/model-settings`; none sends a model prompt.
Thinking levels apply only to fixed models. Default clears only the selected
override, and rejected/stale changes preserve
the draft, history and original controls.

Protocol 141 (D125) adds Ultracode for Claude Agent chats. `controls.ultracode`
(optional boolean) turns on Claude Code's Ultracode setting, where Claude plans
a workflow of many subagents for each substantive task and so uses more of the
plan. `ModelInfo.ultracode` is `true` on the models that accept it (every
Claude Agent model); show the toggle only there.
`sessions.ultracode(sessionId, on, expectedRevision?)` saves it through
`session.configure`, `/ultracode on|off` is the slash form (no argument shows
the state) and `commands.control(sessionId, "ultracode", "on")` queues it during
a turn. `true` on any other model is refused (`ultracode_model`), choosing
another model drops it, and `claudeAgentUltracode(modelId)` answers the same
question without a snapshot. An installed Claude Code older than
`ULTRACODE_CLAUDE_CODE_VERSION` (2.1.284) fails the turn with an update notice.
See [agent harnesses](architecture/agent-harnesses.md#ultracode-protocol-141-d125).

```ts
const sdk = await connectMoguri({ autoStart: false });
const session = sdk.getState().snapshot!.sessions[0]!;
const scheduled = await sdk.scheduledPrompts.create(session.id, {
  kind: "delay", minutes: 10,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
}, session.draft.revision);
const prompt = sdk.scheduledPrompts.list(session.id).find(p => p.id === scheduled.id)!;
await sdk.scheduledPrompts.sendNow(prompt.id, prompt.revision);
```

Creation above requires a nonempty saved ordinary draft; it never writes replacement
text or grants permissions. Native TUI and hidden desktop consume these same APIs.
The independent packed consumer exercises actual installed worker retry,
scheduling, mode readiness, history and restart alongside browser/React/Node
imports/types and its own dependency audit.

Schema 59 adds an independent transactional metadata marker. Older source
settings normalize to no configured skill sources; ciphertext, receipts,
identities and existing accounting are unchanged.
Schema 60 retains reviewed child-session detachment and schema 61 adds session
approval/GitHub metadata without rewriting encrypted history. The exact private
approval-development schema-59 lineage also converges by its own retained
marker, atomically adding the workspace/navigation markers. Missing or
ambiguous provenance is rejected rather than guessed.
Schema 64 adds card ordering, per-request continuation choices and captured
read-only GitHub board sources. `issues.reorder` binds the complete source and
destination structure; `kanban.choose` binds the actual profile and exact saved
draft revision. `/continue-work` returns a typed route review before dispatch.
`BoardConfig.githubSync` controls optional issue import and explicit column
mapping, while `IssueBoard.githubSource` is service-owned provenance, never
client-supplied authority. Older encrypted history and consent remain intact.
Schema 66 adds the transactional `retained_telemetry_schema` marker and requires
`Snapshot.sessionTelemetry`. Original events, encrypted grants and receipts are
preserved. Exact original provider results may append same-call cache-category
corrections using only the captured rate; unknown work and holds are not refunded.
Schema 63 explicitly converges the independent automatic-Kupo schema 61 and
session/GitHub schema 61, plus Kanban/pricing schema 62. Exact original markers,
approvals, selected responses, encrypted history, receipts and held accounting
survive failure and reopen; a missing current marker is never silently repaired.
It retains protocol-54 exact-scoped session PR observations
and [shared session-status indicators](architecture/session-interactions.md#session-status-and-linked-pr-indicators), and combining
[the separate Agent terminal](architecture/agent-terminal.md),
[chat activity and compact usage](architecture/chat-activity.md),
[desktop interactions](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#desktop-interactions),
protocol-52 [managed Sandbox](architecture/managed-sandbox.md), protocol-51
[session interactions](architecture/session-interactions.md), and the
protocol-44 through 50 settings/native lifecycle slices. It retains protocol-43
[document attachments](architecture/document-attachments.md), including
protocol-42 [task completion estimates](architecture/task-progress.md), extending the
protocol-41 owner-requested
[platform workflow extension](architecture/platform-workflows.md).
The prior issue-17 source used protocol **40** for shared model windows/scoped
paste, native execution, reviewed Local compound workflows, finite Local
wind-down and owned bounded decisions. It does not replace the immutable qualified archives listed below.
See [native source qualification](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#native-servicesdk-development-checkpoint)
for the actual generated VM evidence and remaining client/environment gates.

`sdk.browser.state(sessionId)` reports the actual desktop-owned pane and its
current control identity. The user enables/disables access with the pane's
**Agent control** switch, or records the same per-chat choice with
`sdk.sessions.browserControl(sessionId, enabled)` (`session.browser.control`,
protocol 117, D61). The choice is `Session.browserAgentControl`; while it is on
the desktop pane re-enables control with a fresh `controlId` whenever it
attaches or recovers, and an explicit off revokes control in the service. `mcp.tools` with `serverId: "builtin"` and query
`"navigate"` discovers `browser_navigate`; query `"browser"` discovers all six
tools, including `browser_status` and `browser_snapshot`. Invoke through the
existing `mcp.call`/`mcp_gateway` policy/approval flow, supplying its discovered
schema digest and fresh control/element identities. Reads/interactions also
copy the exact `expectedUrl` from status/snapshot. Protocol 73 carries the
service-admitted website scope to the actual host, including redirects,
subresources and WebSockets; clients cannot invent a substitute grant.
Results keep the normal
encrypted session/job retention and bounded `result.read` paging. Native input
acknowledgement is not verification of a website's business action.

The browser-safe `sdk.browser.host` methods attach, poll, reply, detach and
monotonically change control for an explicitly authenticated native host.
Its private lease belongs only to that original profile/session/view; never put
it in model context or configuration. Browser availability and control are
ephemeral and are not restored by command-receipt replay or service restart.
CLI/TUI agents use the same builtin tools when the actual desktop pane is
open and enabled; without it they report unavailable rather than launch a
browser. Only Local is qualified for this capability.

`sessions.progress(sessionId)` reads the explicit current model plan when present,
otherwise the separately bound workspace-file checklist, and compares it with
optional owning-model advice. `useTaskProgress` in `@moguri-dev/sdk/react` refreshes
every 15 seconds without overlapping polls or model calls. CLI
`moguri progress --session ID` and `/progress` expose the same typed observation.
Unknown, stale and disagreeing estimates never change actual lifecycle outcomes.

`sessionIndicator(session, snapshot)` is a browser-safe selector for actual
work/input/completion and separately verified linked-PR state. It includes
labels, `prState` and `prLabel`; optional heuristic questions are explicitly
not structured answer requests. `sessionPullRequestUrl`, `sessionPrScope` and
`sessionPullRequest` resolve the same direct, work-item or exact managed-change
source in SDK/desktop/TUI commands. Reading these selectors performs no network,
filesystem, model or Git action.

`sessionBackgroundWork(session, snapshot, activity)` is a browser-safe selector
for background display. `agentSessions` retains inspectable nonarchived original
subagents/coordinated children; `agents` contains only their active turns.
`commands`, `jobs` and `count` combine current running command/script activity
with actual command/watch jobs, deduplicating by owning turn and call ID.
Visual nesting, pending approval, finished/archived work and another session's
activity do not count as running. `complete` is false for missing/foreign/bounded
activity; callers must disclose a lower bound rather than invent an exact zero.
It reads only supplied observations and grants no child control or PID authority.

`sessionNavigationStatus(session, snapshot)` gives the one status that describes
a session, from the same indicators as its icon: finished, error, attention,
progress, stopped, queued, idle or new. `new` (New chat) marks a chat nobody used
yet: no messages, nothing queued or running and an empty draft (`emptySession`),
so stray empty chats are easy to find and remove. Archived sessions have none.
For filtering, use `matchesSessionStatuses(session, snapshot, filters)`: several
filters widen the list and an empty list keeps everything.
`sessionNavigationStatuses(session, snapshot)` returns every filter a session
matches. Besides its status that is `queued` while prompts wait in its queue, and
`draft` while its composer holds unsent text or attachments (`sessionHasDraft`).
Drafts come from the saved session, so the filter agrees across windows, clients
and restarts. `SESSION_NAVIGATION_STATUSES` lists the filters with their labels
in display order. `compareSessionPrompts(a, b,
"newest" | "oldest")` compares each session's latest acknowledged user message,
falling back to its real creation time only when unsent. These are pure view
selectors: they do not rewrite stored order, group/pin ownership or lifecycle.

`sessionLocalFolder(session, snapshot)` returns `{ path, identity }` for the
session's actual Local root (ready managed worktree with its recorded
device/inode, project checkout, or a project-free chat's captured Home), or
`{ diagnostic }` for Remote/Sandbox Env, several captured repositories and
unready, removed or foreign worktrees. It never falls back to the base checkout.
It is a pure view selector; clients that open the folder must re-verify the
canonical directory and identity before delivery.

`workspaceDiffSummary(diff)` returns `additions`, `deletions` and `binaryFiles`
from a complete ordinary unified diff, validating text-hunk lengths and treating
binary changes separately. Unsupported/incomplete input throws `workspace_diff`,
never a partial-looking successful total. Apply it only to the actual bound-root
`workspaces.git` response; its HEAD-relative, protected-path-filtered tracked
scope is not an untracked-file or whole-PR summary.

`Session.prObservation` is optional for older history. A new
`session.pr_observed` event retains profile/session/URL/project/workspace/root/revision,
access mode and configuration revision with actual GitHub state/draft/checked
time or diagnostic. It does not increment the session revision, activity time,
unread state or lifecycle. Metadata is not a user answer, PR-write permission
or evidence that the session's work succeeded. Legacy missing draft remains
unknown; project-free scope cannot inherit a root or authenticated account.
The schema-54 marker upgrades transactionally without rewriting ciphertext.

Since protocol 131 (D94) the observer first reads a Local project session's PR
with the project's own setting. If that read fails (a private repository read
without credentials answers 404, or 403 once the anonymous rate limit runs
out), it uses the account rule of `session.pr_status`: the controller's GitHub
CLI account unless a hard policy excludes it, and keeps doing so for that PR
while it works. `scope.access` still records the project setting. `PullRequestLink` gains
optional `checks: { total, failed, running, truncated }` (latest check runs plus
commit statuses on the open head) and `movedTo` (GitHub's current URL after a
repository rename or transfer; the recorded `url` keeps its identity). Failed
reads back off from 2 up to 30 minutes per scope.

`session.pr_detected { detection, actor: "service" }` (D94) links a session that
has no PR: a recent (6 hours) Local session in its own ready managed worktree
whose branch has exactly one open same-repository PR. It sets `prUrl`,
`prObservation` and `Session.prDetected { branch, headSha, at }`; changing
`prUrl` clears it. Shared project checkouts and ambiguous branches are never
linked. A finished turn triggers a check at once, otherwise every 2 minutes.

## Harness context filling and compaction

`Session.agentContext` (protocol 131, D96) is the latest context filling the
session's harness reported for its bound native session:
`{ harness, nativeSessionId, usedTokens, contextWindow, observedAt, compactions,
lastCompaction: { trigger: "auto" | "manual", preTokens, at } | null }`. Claude
Agent reports `usedTokens` (input, cache reads, cache writes and output of the
turn's last main-agent call) and `contextWindow` at the end of each turn via
optional `agent.usage.usage.contextTokens`/`contextWindow`; show the ratio as
the harness's report, not a Moguri estimate. `agent.compacted { harness,
nativeSessionId, trigger, preTokens }` arrives as soon as Claude Code compacts
(automatically or on `/compact`) and sets `usedTokens` to null until the next
turn reports. Per-turn and per-session token totals stay in retained telemetry
(`agent.usage` per turn, summed per session); its USD figure is the harness's
own estimate, separate from provider-reported and billed cost.

## Execution-machine model readiness

`models.readinessTarget(sessionId, modelId, signal?)` resolves an exact configured
model's profile/session/Env/root/peer/build binding. `models.readiness(sessionId,
modelId, mode?, signal?)` returns bounded observations and explicit source,
unknown and requirement checks. Informational is the default; `required`
rejects missing/incompatible/unknown required runtime/model evidence.
Neither method selects/enables a model, starts a server/guest, downloads weights
or calls inference. Network/proxied endpoints cannot borrow execution-host
hardware as server-capacity proof.

`configuredReadinessModels(catalogue, env)` includes explicit unavailable or
unselected configured endpoint models for inspection, not inference admission.
Configuration uses optional endpoint `runtime` and model `requirements` fields.
The complete provenance, bounds and actual-Env restrictions are in the
[runtime-readiness contract](architecture/model-readiness.md).

`models.runtimePreview(sessionId, modelId, signal?)` returns an exact
llama.cpp version-command review; observed immutability is still required
at dispatch. Only after actual-user confirmation call
`models.reviewRuntime(sessionId, modelId, expectedDigest)`, then
`models.readinessWithRuntimeReview(sessionId, modelId, reviewId, mode?, signal?)`.
The original review is consumed before I/O and cannot replay after failure,
cancellation or restart. The generic delegated platform cannot issue or consume
that review; neither a literal actor field nor model/autonomy advice approves it.
Ordinary refresh never reuses it. Report freshness remains ephemeral and does
not become a model-availability, quality or permission decision.

## Captured folder sessions, side chats and streamed speech

`projects.group(name, [{ projectId, revision }, ...])` atomically creates a named
navigation folder and moves the exact reviewed projects into it, without moving
files. `sessions.createFolder(folderId, title?, overrides?)` captures the current
member IDs/revisions and canonical path/device/inode identities. Its
`Session.projectId` is null, with immutable paired `projectFolderId` and
`repositories`. Null without those explicit fields remains project-free;
ordinary Local chats may separately retain `homeRoot`, never a synthetic project.

Local and qualified managed Sandbox filesystem/command tools require an explicit `repository` ID or
captured name for folder sessions. `workspaces.files(sessionId, path, repository)`,
`file(sessionId, path, repository)` and `git(sessionId, diff, repository)` resolve the
same bound root; `terminal.open` requires a captured member's exact root.
Replaced directories, unknown/ambiguous selectors and unqualified transports
fail without selecting a first member, common parent or HOME. All captured
roots participate in writer admission, cancellation and uncertain-work
quarantine, including across profiles. Per-member folder restrictions and
project-scoped approval grants bind the actual selected repository.

Local group chats (D97, protocol 131). A new Local `createFolder` chat gives
every Git member its own managed worktree on a new branch, in one private
Moguri-owned folder: `Session.groupRoot { root, device, inode }` holds one
subfolder per member (`ManagedWorkspace.group { sessionId, folder }`, folder
names made path-safe and unique). Each such `repositories[]` entry carries its
`workspaceId`, and its `root` is the worktree. A member's own workspace mode
never blocks a group chat, and folder-synced (read-only) Git members join the
same way; their original folder stays untouched. Non-Git members keep their
original folder (a read-only one is refused with `project_read_only`). Members
are prepared one at a time; the first failure refuses the chat with
`workspace_group_member` naming the repository, keeps already prepared or partial
worktrees visible for inspection and starts nothing. Claude Agent runs a group
chat whose members all have worktrees with `groupRoot` as its working
directory; each harness path is authorized as the member it falls in (the group
folder itself as every member; a path in no member needs a review). Moguri's own
loop keeps selecting a member by `repository`, which now resolves to its
worktree. A worktree group chat stays Local (`repository_env`), and a member
worktree bound to a chat cannot be removed. Group chats created earlier keep
their captured original roots.

Group chat follow-ups (D101, protocol 133). Codex Agent and ACP agents run
group chats like Claude Agent; Codex also gets each member's common Git folder
as a writable sandbox root so it can commit. A harness command or search
without a path is checked as every member instead of being refused for lacking
a `repository`. `sdk.projects.groupReadiness(folderId, overrides?)` answers
the `projects.group_readiness` query: whether a chat can start with those
controls, each member's `workspace` (`worktree`, `original`, `sandbox` or
`refused`) and every blocker with its `code`, message and member. Nothing is
prepared. `/folder-chat` refuses with those messages before creating anything.
`sdk.sessions.addRepository(sessionId, projectId)` (`session.repository.add`)
adds a Git project to an idle, open Local group chat: it gets its own worktree
in a free folder of the chat's folder and `session.repositories_changed`
(`reason: "added"`) appends it. Running turns, archived chats and plain project
chats are refused. Archiving a group chat applies archive cleanup (D46) to every
member worktree, keeping dirty or unpushed work; restoring recreates each parked
member in its own folder and records its new directory identity
(`reason: "restored"`).

Lazy group chats ([D112](architecture/decisions.md#d112-a-group-chat-prepares-a-worktree-only-when-a-prompt-needs-it), protocol 136).
`sessions.createFolder(folderId, title?, overrides?, { lazyRepositories: true })`
creates only the chat's empty `groupRoot` and lists its Git members in
`Session.pendingRepositories [{ projectId, name }]`; non-Git members keep their
original folder in `repositories` as before. Before a turn starts, Moguri
prepares the worktrees of the pending members the user's prompt names (same
naming rules as D111), or of every pending member when none is named and none
is prepared yet. `session.repositories_changed` (`reason: "prepared"`) appends
them and drops them from `pendingRepositories`; the turn starts afterwards, so a
running turn's repositories never change. A failure records the members already
prepared, blocks the chat with a message naming the repository and keeps the
prompt queued; sending or resuming retries. `addRepository` also takes a pending
member. Clients show preparation progress in the chat from the group's
`ManagedWorkspace` records (`group.sessionId`).

Pull requests of a group chat ([D111](architecture/decisions.md#d111-a-group-chat-opens-a-draft-pull-request-per-repository-and-one-chat-can-orchestrate-the-group), protocol 135).
`sdk.sessions.groupPrs(sessionId)` returns one entry per repository with its
branch, commit count, open pull request and `state`: `ready`, `open`,
`uncommitted`, `unchanged` or `unavailable` (with a `reason`). `behind` is true
when the pull request lacks the newest commits.

```ts
const results = await sdk.sessions.openGroupPrs(sessionId, { title: "Add search", body: "Why and how." }, true);
// [{ name: "api", result: "opened", url }, { name: "web", result: "failed", reason }, ...]
```

It pushes every changed repository and opens one draft each, with the related
pull requests listed in every body. `repositories: [{ repository, title?, body? }]`
limits it or gives a repository its own text. `group_prs_uncommitted` means
nothing was pushed because a changed repository has uncommitted work. Running it
again pushes new commits to the open pull requests and retries what failed.
`associatePr`, `gitSessionScope`, `workspaces.git`, `files` and `file` take the
repository's project ID as their last argument. Slash commands take its name:
`/diff REPOSITORY`, `/files REPOSITORY [PATH]`, `/file REPOSITORY PATH`, and
`/pr` lists a group chat's pull requests while `/pr open TITLE` opens them.

Group orchestrator (D111). `sdk.sessions.orchestrate(sessionId, enabled)`, or
`/orchestrator on|off`, lets one chat per project group follow the group's other
chats: `session_context list` returns them in `group`, `inspect` and
`transcript` read one, and `session_control dispatch` sends one a task.
`delivery: "steer"` puts the task into the running turn; the default waits for
it. Stopping, holding, resuming and answering stay with the user.
`Session.orchestrator` holds the group. `orchestrator_exists` names the chat
that already has the role.

CLI/TUI/desktop share `/folder-group {"name":"Folder","projectIds":["ID","ID"]}`
and `/folder-chat [FOLDER_ID] [Local|Sandbox]`; without an argument it lists
visible folders. Env defaults to Local; explicit Sandbox requires a ready
reviewed native runtime and managed automatic workspaces. Hard allowed-env
policy still applies, with no fallback. Each member gets a private copy and
tools keep explicit selection; any member's folder restrictions block all group
shells. Per-project GitHub/plan, MCP, memory, hooks, background and managed-worktree
surfaces are not implicitly combined. Group source publication separately chooses
one original member; native user consoles and SSH groups remain unqualified.

`sessions.side(parentId)` atomically opens the original side conversation or
creates one with inherited controls and captured full parent context. It never
runs inference or grants write/coordination authority. The root set is inherited
unchanged for folder sides. Navigation nesting alone does not grant context.
Before each new side turn, the service refreshes from its actual
`createdParentSessionId`, atomically retaining `turn.started.sideContext` and
child-owned source grants. `Session.sideContext` exposes the original source
watermark/digest and owning turn/time; it is retained provenance, not model
authority. Later main work appears in the next side question, while earlier
side exchanges and in-progress continuations keep their exact previous inputs.
Fresh inherited images/documents require actual selected-model support and
full input/window/budget admission. Private roles, unsent drafts and held main
queues are excluded; no paid retry, truncation or alternate parent is used.
The same behavior applies to SDK, TUI and desktop callers. Protocol/schema 67
adds its atomic metadata marker without rewriting legacy captures or receipts.

`sessions.askSide(parentId, prompt, expectedDraftRevision?)` atomically reuses or
creates that read-only side and enqueues the original question without replacing
its saved draft. When a main `/side ...` draft is consumed, the exact revision,
prompt and attachments are bound in the same transaction. Retained queue command
origin prevents a lost receipt from replaying admitted work. The slash result
opens the side panel; ordinary model/budget/Env/permission gates still apply.

`commands.list(sessionId, signal?)` returns complete `SlashSuggestion` values,
built-ins before fresh enabled gateway skills, paging one exact catalog digest.
`skills.use(sessionId, id, digest, expectedDraftRevision, replacementText?)`
loads only the exact fresh source and retains actual-user `skill.loaded` provenance
and encrypted grants. It is guidance, never a tool permission or paid call. The
loaded body becomes a `skill` attachment on the draft (text = `replacementText`
or the current draft, never the body); sending the draft delivers the body to the
model as `<user-selected-skill>` context while chat shows the prompt and a skill
chip. User-selected loads add no separate activity row.
Installed and configured skills share the same bounded selection path.
Model/native and outward MCP consumption use the same explicit successful-load
event, bound to the exact source and native call when present. Discovery and
diagnostic reads never emit it. Historical `skill.used` records stay inspectable.

Desktop dictation uses `voice.startCapture(sessionId, id?, { streaming: true })`,
ordered `appendCapture(..., sequence, pcmBytes)`, volatile
`readCapture(...): { text, revision }`, then `finishCapture(..., finalSequence)`.
The microphone button toggles record/confirm on separate clicks. The factory
Ctrl+Space shortcut is held press/release. `voice.shortcutMode:"toggle"` is an
explicit independent shortcut choice; `"hold"` or an absent mode keeps PTT.
The obsolete `voice.pushToTalk` button preference is retained unchanged and
never determines shortcut mode. Protocol 88 migrates existing stores without
inventing a user choice. Renderer gesture ownership prevents an old
shortcut release from finishing a newer click-owned capture.
Finish acknowledges flush intent; await the original job separately for the
exact completed transcript. Frames are mono 16-kHz PCM16, bounded per frame and
capture, authenticated with the transient original nonce, never journaled.
Append and finish are accepted as soon as the capture is admitted: frames wait
in order while the model loads, so a client can open its microphone beside
`startCapture` and send what it already heard. A cancelled capture or one without
words (`speech_empty`) leaves the model loaded for the next capture (D106).
`DraftEditor.startDictation` guards the provisional insertion span against
concurrent/foreign edits. Batch WAV upload and reviewed transcript insertion
remain separate APIs. Reconnect/restart cannot replay PCM, and cancelling a
retained partial job never acknowledges uncertain cleanup as successful.

`voice.enable(true, expectedSettingsRevision?)` reviews the pinned license,
enables voice and downloads its sole managed model through an owned job.
`voice.disable(true, expectedSettingsRevision?)` joins this profile's voice
work, closes its recognizer and removes only the exact managed model/staging.
`voice.prepare()` warms the qualified recognizer without microphone access.
`voice.inspectModel(absolutePath)` starts a read-only `voice.inspect` job that
reads the header, confirms streaming support and hashes the file;
`voice.inspection(jobId)` returns its `VoiceModelInspection`.
`voice.trustModel(jobId, expectedSettingsRevision?)` locks that exact reviewed
path, size and SHA-256 as `settings.voice.model` and enables dictation; it fails
with `speech_model_changed` if the file changed after review.
`voice.useManagedModel(expectedSettingsRevision?)` clears the selection without
touching the file. `settings.update` cannot select or alter `voice.model`
(`speech_model_review`). `voice.status()` reports `model.source`, `runtime` and
`trust` (`trusted`, `unverified`, `changed` with `observedSha256`, `missing`);
a changed digest blocks preparation and capture with `speech_model_changed`.
`voice.enabled` defaults true for the dictation feature; explicitly saved
disabled choices remain disabled. This neither opens a microphone nor downloads
weights. Runtime/model preparation checks configured readiness first rather
than creating failed jobs on unconfigured chats. `voice.standby` is separate
user consent for the focused desktop composer's visible, scoped microphone
standby. External model directories are never deletion authority.
The standby-ready state is a scoped microphone icon/accessible description,
not a repeated paragraph in every chat. An acquired capture recorder exposes
its readiness acknowledgement separately from physical ownership: release can
flush already captured PCM while that acknowledgement is pending. Release
before hardware acquisition still cannot start a late microphone or invent
spoken audio. Streaming partial/final text stays in the exact owning draft;
buffers are wiped, and any batch WAV spool is removed after its owned use.

## Session IDs, dependencies and interactive outputs

`sessions.get(id).id` and `/session-id` expose the real stable identity;
`/session-id` also reports its git-style short ID (`sessionShortId(id)`, the
first eight hex digits). `resolveSessionReference(sessions, reference)` accepts
a full ID or a `:short` prefix of at least eight hex digits and returns every
match: more than one is ambiguous and clients attach nothing. Desktop shows
the short ID in Insights and offers Copy session ID in the session context
menu; the chat header shows only the title. The TUI header shows the short ID. A typed
`:short` mention and `/attach-session SHORT_ID` resolve through the same
reviewed attachment flow. Service log lines for failed requests name the
request type and short session ID.
`attachments.sessionPreview(destinationId, sourceId)` and
`attachments.session(destinationId, sourceId, digest, true)` retain reviewed
public context, including archived sources. ID matching never grants execution
or private transcript/console access.

`sessions.waitPreview(sourceId, targetId)` captures one current target turn or
already queued task. `sessions.waitFor(preview, true)` saves that exact
success-only dependency; `sessions.cancelWait(sourceId, waitId, revision)` removes
only the observed wait. Stop cancels a user's wait and holds undispatched input.
Failure, stop, deletion, archive, changed scope or unknown completion never
releases it. `/wait-session` uses the normal command queue; unheld `/stop` stays
the existing live escape hatch.

`sessions.bulkPreview({action, sessionIds, targetSessionId?, children?})` and
`sessions.bulk(preview, true)` atomically apply reviewed same-project homogeneous
attach/detach or settled whole-set archive/delete. `children` is `cascade` or
`detach` for unselected descendants. `sessions.prStatus(sessionId, url)`
(protocol 112) reads one linked PR's reviews, merge state, head checks and the
Local checkout branch without retaining anything; `prStatus`, `prActionPrompt`
and `PR_ACTION_LABELS` are browser-safe, and `workflows.start` accepts the
`address-review`, `fix-conflicts` and `fix-ci` presets. Profile-scoped
`retention.confirmBulkArchive`/`confirmBulkDelete` skip only UI confirmation,
never the running-session warning (`confirmRunning`).
`coordination.preview`/`grant` enable explicit same-profile public peer messages,
not parent-style dispatch/stop permission. `sessions.associatePr(id, source)`
requires the exact verified `github.source` plus `expectedDigest`; selecting an
additional PR never changes first-association cleanup provenance.

Built-ins `goto_definition` and `find_references` use the pinned TypeScript 7
native semantic API over an approved JS/TS corpus: 200 files, 128 KiB each,
2 MiB total, 1-based UTF-16 positions. Returned `snapshotDigest` binds the root,
complete query and exact source set for continuation. Standard libraries,
installed dependency types, custom config/plugins and other languages are
not silently replaced by regex results. `find_in_array`, `order_asc`,
`order_desc`, `find_bigger` and `find_smaller` accept bounded typed values with
stable, non-coercing comparisons. Discover schemas through `tools.catalog`.

`chatOutputs.renderHtml(sessionId, title, html)` and `render_html` deliver exact
retained HTML up to 128 KiB. Desktop opens an isolated interactive document,
without Node, Moguri access, network, file input or navigation. CLI/TUI expose
the original source and a truthful non-rendering boundary.

`click`, `type`, `wait` and `take_screenshot` use the exact user-enabled Local
Browser pane, `controlId`, expected URL and fresh element refs. The matching
MCP primitives remain available. `apps.run(sessionId, {launch, actions})` is a
bounded `playwright` batch for a newly owned Electron or headless Chromium
instance, never a personal app/browser. Launch selects an exact installed
regular executable and relative Electron entry or approved website URL.
Chromium denies out-of-scope HTTP/WebSocket traffic, service workers,
WebTransport, WebRTC and new workers. Password/file/hidden inputs are refused.
Normal Local host execution is not SendBox containment; non-Local and
restricted-folder/read-only app launches stay blocked. No browser is downloaded
automatically. Known target closure does not prove detached-descendant cleanup.

Screenshot bytes are normalized and retained as typed chat attachments under
their original user/model tool actor, not implicitly added to provider image
context. `attachments.read(sessionId, attachmentId)` retrieves their genuine
bytes. Partial/cancelled/lost work is not replayed or called successful.
`github.browse` resources `files` and `jobs` bind exact PR/run IDs and head SHA;
the PR pane's Files/Actions/Reviews and reviewed watch use the same account/root
and expose stale/unavailable data without acquiring GitHub write authority.
Protocol 116 adds bounded resources `tags`, `release-latest`, `release-tag {tag}`,
`annotations {checkRunId, headSha}`, `contents {path, ref?}`, `settings`,
`rulesets` and `branch-rules {branch}`, and the reviewed
`github.repo.settings` action. `GithubModelActionSchema`/`isGithubModelAction`
name the subset the `github_write` agent tool may preview and execute.
Protocol 118 (D64) adds `commits {number}`, `timeline {number}`, `labels` and
`assignees` resources, item metadata (labels, assignees, requested reviewers,
counts, check start times, app and Actions run IDs) and the `github.pr.draft`
(user and agent), `github.issue.labels`, `github.issue.assignees` and
`github.pr.reviewers` (user-only) actions; see
[GitHub workflows](architecture/github-workflows.md). D65 adds the user-only
`github.review.comment` action for one inline review comment on the reviewed
PR head. Once a session has `prAssociations`, `sessions.organize` refuses any
`prUrl` change with `session_pr_locked`;
`sessions.detachPr(sessionId, url)` takes one PR off the session ([D110](architecture/decisions.md#d110-a-pull-request-can-be-detached-from-its-chat-by-hand-or-once-it-merges)), and
`settings.interactions.detachMergedPrs` (absent means `false`) does so when a
linked PR merges. `Session.prDetached` lists them, and each association's `pullRequest`
holds that PR's latest observed state. Protocol 120 (D71) adds the user-only
`github.branch.delete {number, branch}`, for a merged PR's head branch still at
the merged SHA, and `github.pr.revert {number, draft}`, which opens GitHub's
revert pull request.

`capabilities.propose(projectId | null, kind, name, content)` accepts `null`
(protocol 116) for skills and scripts that apply to every chat;
`scriptEntries(registry, projectId)` returns the scripts a chat in that scope
sees, with project scripts shadowing every-chat scripts of the same name.

### Retained PR CI lifecycle

Protocol93 adds `github.ci(scope, pullSource, signal?, expectedBinding?)` for a
freshly verified PR source plus its independently retained watch history.
`currentWatchId` is only a head/source association, not proof of green CI.
The browser-safe `githubCiOperationMatches` helper uses actual profile,
project/workspace, canonical root device/inode, numeric account, repository
and PR number; it never attaches an older head-only watch by SHA.

`github.previewCi(scope, pullSource, {headSha?, timeoutMs?, pollMs?, signal?,
binding?})` previews a PR-bound `github.ci.watch` with `prNumber` and
`accountId`. The pair is required together; legacy head-only actions retain
their original meaning. Changed account/root/head invalidates review.
`ciForSession(sessionId, prNumber?)` and
`previewCiForSession(sessionId, prNumber?)` share selection with CLI/TUI,
using a unique linked PR only when no number is supplied.

After actual-user review, `github.execute` retains original admission before
dispatch. Concurrent starts for that exact source return its original watch,
not another poller or a transferred owner. Missing original receipts do not
authorize another start. `github.read(watchId, signal?)` works independently
of source retention and adds `ciObservation`: the original normalized,
credential-redacted complete collection, source target, time and state.
Its encrypted grant belongs to the operation, not the source session.

The operation's optional `ci` metadata holds its immutable target, observation
digest, latest actual observation time, state/count, completeness/deadline and
unconfirmed-cleanup fact. All declared check/status/run pages must agree
before publication. Failure annotations are separately verified against their
original check/head. There is no prefix-as-green, unreported account fallback
or model call. New granular states do not reinterpret historical legacy
results.

Stop and controller-loss recovery preserve partial/unconfirmed evidence
without replay. A new independent watch after lost ownership has a separate
original intent and actual-user inspection confirmation. CI attention uses
the existing event stream with reason `ci` and the real terminal operation
revision, never a solver completion, answer or approval. See
[the complete contract](architecture/github-workflows.md#pr-bound-retained-watches-protocol-93)
and [usage](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#retained-pull-request-ci-watches).

## Remembered approvals and GitHub entry points

Native file/data/readback operations are factory-policy approved rather than
fake human decisions. Stricter explicit review/deny rules still win. Scripts
and external MCPs require normal approval/delegation. Explicit Autonomous/Autopilot
remains automatic; this policy does not bypass hard environment or budget gates.

`webAllowlist.list(sessionId?)` returns effective Local entries for that exact
session or all entries in the connected profile. `add(site, scope,
expectedSettingsRevision?)` and `remove(id, expectedSettingsRevision?)` use the
existing atomic settings revision and validate original profile-owned sources:

```ts
await sdk.webAllowlist.add("docs.example.com", {
  kind: "session", sessionId: session.id,
});
await sdk.webAllowlist.add("https://example.com:8443", { kind: "global" });
const effective = sdk.webAllowlist.list(session.id);
await sdk.webAllowlist.remove(effective[0]!.id);
```

Project scope is `{ kind: "project", projectId }`; global means this profile,
not shared cross-profile policy. Exact hostnames permit default-port HTTPS;
exact origins preserve scheme/port. Rules do not confine approved Local shell
scripts, broaden Sandbox's actual firewall, authorize Remote, or enable browser
control. Model tools cannot apply these settings. `/firewall` exposes the same
user-only API in CLI/TUI and desktop.

Protocol/schema 73 adds an optional `permissions.webAllowlist` with a strict
atomic migration marker. No older record gains grants or changes ciphertext,
receipts or accounting. Ordinary `read_file` refreshes a stale optional digest
with explicit `sourceVersion` provenance and a fresh `sourceRef`; stale byte
continuations restart at zero. `requireExactVersion: true` retains intentional
pinning. Exact write/edit CAS and immutable original tool results are unchanged.

`approvals.respond(sessionId, approvalId, allow, remember?)` atomically records
the actual pending answer and optional `{ scope: "session" | "project" | "global",
match: "exact" | "family" | "tool" }` grant. Global means all projects in this profile,
not another profile or execution environment. `approvals.list()` and
`approvals.revoke(id, expectedSettingsRevision?)` share settings revisions.
Family grants accept only conservative simple commands; MCP grants bind the
actual server configuration and schema. Callers cannot replace the pending
command or supply a different grant target. Explicit `tool` matching permits new
arguments to that same named tool only inside the chosen scope and environment.
Execution requires an exact command or conservative family rather than a blanket
execution-tool grant. `/approve project tool` uses the actual selected folder
member, and `approvalProject(session, call.arguments.repository)` exposes that
same unambiguous project identity for client choice controls.

`sessions.autonomy(id, "Autopilot")` (shown as Autonomous) explicitly sets
`controls.automaticApprovals: true`; `"Autopilot Max"` (shown as Autopilot) does
the same while requiring its qualified decision provider. SDK inputs and JSON
always use the stored values; `autonomyLabel(value)` and `envLabel(value)` return
the display names (`Remote` is shown as Remote host), and `parseAutonomyInput`
and `parseEnvInput` read typed names for slash-style input (D60). `automaticApprovalsEnabled(controls)` is the shared
check: Autonomous/Autopilot approve automatically unless `automaticApprovals` is
explicitly `false` (the bounded opt-out). Unmarked legacy sessions and saved
global/profile/project Autonomous defaults count as automatic; new sessions
resolve the marker to `true`. Original events are not rewritten.
Manual/Guided never gain automatic approval through an inherited marker.
With automatic approvals, commands (scripts and shell expressions included) run
without a prompt. Only commands that change things beyond the project ask:
`sudo`, system or Homebrew installs, global package/tool installs, GitHub
repository creation or changes, `curl | sh` and background jobs (D90).

```ts
await sdk.approvals.respond(session.id, approval.id, true, {
  scope: "project", match: "family",
});
const repositories = await sdk.github.repositories();
const next = repositories.nextPage && await sdk.github.repositories({
  account: repositories.account, accountId: repositories.accountId,
  page: repositories.nextPage,
});
const scope = { env: "Local" as const, projectId: session.projectId!, sessionId: session.id };
const project = await sdk.github.project(scope);
const abort = new AbortController();
const matches = await sdk.github.search(scope, project.repository, project.account,
  "is:issue is:open (UI OR UX OR redesign OR polish)", 1, 30, abort.signal);
const source = {
  kind: "issue" as const, repository: project.repository,
  account: project.account, accountId: project.accountId, number: 7,
};
const reviewed = await sdk.github.source(scope, source);
// Display reviewed.item in full and obtain the user's explicit start action.
const created = await sdk.github.startSession(scope, source, reviewed.digest);
```

`github.repositories({ source: "public", query })` explicitly searches public
repositories. Public visibility is not an open-source license claim.
Discovery uses only the current controller GitHub CLI account. No Copilot login,
rootless filesystem access or SSH fallback is
introduced. `github.project` derives the remote the folder's Git configuration selects, actual
default branch, local branch and account; clients do not guess `main` or an
account name.

`github.search(scope, repository, account, query, page?, perPage?, signal?)`
uses typed `resource: "search"` through `github.browse`. Terms must not contain
`repo:`, `org:` or `user:` replacements or escape the selected repository with
unbalanced parentheses/quotes. The complete page must agree with its reported
count/next-page receipt, remain inside that repository and fit the 1,000-result
search bound. Refine an oversized/incomplete query; missing results are not zero.
`github.browse` also accepts an optional AbortSignal. Cancellation belongs to
the original read, never a replacement call.

The discovered model tool `github_read` accepts `{action: "project"}` or
`{action: "browse", input: GithubBrowse}`. It pins the actual Local
project/worktree's discovered repository, login, numeric account, profile and
canonical root; it cannot substitute another repository/account or run in a
project-free chat, group, Remote or Sandbox. `/github search TERMS` uses the
same SDK/service read in CLI, actual TUI and desktop. Public `fetch_page`
remains anonymous; no ambient credential forwarding or login API is added.

`github.source` and `startSession` bind canonical repository/item identity,
numeric account identity, actual profile/root inode and reviewed complete
title/body. The returned `binding` is not a filesystem or permission grant. `Session.githubSource`
retains original provenance; relinking that source clears the current
attribution without rewriting history. `Session.workItemUrl` is the separately
typed GitHub issue binding, independent of local `workItemId`. New sessions
contain an unsent draft, not a claimed prompt or changed checkout.
Existing `github.preview`, `execute`, `read`, `wait` and cancellation retain the
original exact-review/no-replay write lifecycle.

## Lean tools and session coordination

The Node-only `globalSkillSources(homeDirectory?)` returns disabled Local source
presets for `.agents/skills` and `.moguri/skills` beneath an explicit home or the
current OS user's home. It performs no directory scan or source admission.
Review the returned absolute paths, explicitly enable the intended entries,
and save through the existing profile-owned settings API before discovery.
The desktop confirmation uses these same presets; CLI/TUI consumers can use
them without giving the model source-configuration or approval authority.
`createGlobalSkillFolder(id, homeDirectory?)` creates only the exact preset
folder for `global-agents` or `global-moguri` (desktop calls it on
confirmation) and rejects any other id. An enabled Local source whose folder
doesn't exist offers no skills instead of failing the combined catalog.

`skills.install(projectId | null, skillId, expectedDigest)` (protocol 114)
re-reads one source skill and installs those exact bytes disabled in a project
or, with `null`, every project. `tools.toolsets()` returns the built-in tools
grouped into toolsets plus the foundational scripts; listing grants nothing.
`artifacts.library(projectId | null)` returns metadata of the build outputs and
agent-written files that existing sessions made, each with its session. `suggestions.preview` results
include `tools`, repeated requests a script could handle. Contract:
[skills, tools and artifacts](architecture/skills-tools-artifacts.md).

Protocol 117 ([D57](architecture/decisions.md#d57-skills-list-per-skill-switches-and-marketplace-trust))
adds the shared skill list. `skills.sources(signal?)` returns metadata of every
skill in the enabled sources plus each unreadable source's error (`skills.list`
query; never session-scoped). `skills.list(signal?)` combines that with the
snapshot's registry through the browser-safe `skillListGroups` and returns
`{ groups, failures }`: personal repositories (`Personal - {repo name}`),
marketplace providers, folders, plugins, All projects and each project, with
every item's `state` (`on`, `off`, `untrusted` or `changed`, from the shared
`sourceSkillState`). `skills.setEnabled(sourceId, path, enabled)` saves one
source skill's switch (`skill.source.toggle`); a marketplace skill must be
trusted before it can be turned on. `skills.trust(sourceId, path, digest,
packageDigest)` sends `skill.trust`: the service re-reads the source, checks
both SHA-256 values and records the actual user's command in
`settings.skillSwitches`. A generic `settings.update` can't add or change a
trust record (`skill_trust_review`). Remote sources take an optional
`personal: true` (on by default); otherwise they are marketplaces. Session-scoped
`skills.find`/`skills.read`, `skills.use` and `use_skill` only offer and load
skills that are on; a withheld skill fails with `skill_untrusted`. Trusting and
switching grant no tools.

`skills.find(query, { sessionId?, sourceId?, offset?, expectedCatalogDigest?, signal? })`
refreshes enabled registered skills and explicit `settings.skillSources` folders
or HTTPS archives. It returns eight bounded metadata entries, source/path,
SHA-256, `catalogDigest` and `nextOffset`. Supply the catalog digest for later
pages: they are served from that first page's metadata snapshot (kept for five
minutes per profile, session and source filter), so a listing stays consistent
while files change. If that snapshot is gone or the scope changed, the result
has `restarted: true` and begins again at offset 0 of the fresh catalog; restart
your listing. `skills.read(id, expectedDigest, sessionId?, signal?)` always
refreshes and returns the whole checked body only when it still matches.
Configuration changes, removal, source failure and changed bytes never return a
cached substitute body.
The optional session binds actual profile/project/Local scope; omitting it is
an explicit user control-plane preview, not an inherited project. Configured
source discovery on Remote/Sandbox agents remains unqualified.

The `@moguri-dev/sdk/mcp` entrypoint adds `moguri_find_skills` and `moguri_read_skill` to
the existing single stdio gateway. It binds its own session, rejects foreign
authority fields and exposes no source-configuration or self-approval tools.
SDK/MCP cancellation propagates through the authenticated request into the
source download and discards the pending reply. Downloads also have a
15-second deadline and abort on shutdown. No source lookup creates durable
capabilities or model calls.

`dashboard.overview({ range?, projectId? })` returns all four pages' shared
projection: `work`, `days`, `projects`, `models`, `totals` and `velocity`. The
default is seven UTC calendar days. Use the existing `BudgetRange` presets or
inclusive custom dates; all-time remains in detailed budget accounting.
Unknown dated reports and cost estimates preserve existing provenance.
`velocity.productivityIncrease` remains null: only retained normal agent-turn
outcomes, valid timing and actual user approval/answer events are measured.
Control/role turns and stopped/partial work cannot become successful tasks.
The service keeps a short list of the events this query needs and extends it as
history grows, so it does not scan the whole history for each read. Pass an
`AbortSignal` as the second argument to stop a read that is no longer needed;
`telemetry.operations` takes one too.

Protocol 129 (moguri-sdk#43) adds `dashboard.insights`, computed by the
service from the same dated ledger entries and event stream:

- `sessions`: up to 20 sessions ranked by known estimated cost, then known
  tokens, with full `BudgetTotals`; deleted sessions keep their row.
- `workspaces`: model calls by managed worktree (with branch), project
  checkout, project-free chats, or `unattributed` (no or removed session).
  Their call counts add up to `totals.calls`.
- `languages`: file-writing tool calls (`write_file`, `edit_file`,
  `write_document`, `edit_document`, harness edits) grouped by extension.
  Only the extension leaves the service, never the path or content.
- `skills`: `skill.loaded`/`skill.used` counts split by user and model loads,
  with distinct sessions.
- `outcomes`: linked PR states for sessions in range. Sessions without a
  linked PR are `withoutPullRequest`, never unmerged. Commits pushed straight to
  a default branch are not in retained events and are not inferred.

`permissions.check(sessionId, tool, args)` (query `permissions.check`) is a
read-only dry run of the service's actual tool authorization for that
session: same root, Env, autonomy, remembered rules and hard policy. It
returns `{ decision, reason, ruleId, source, root, env }` and records,
approves and runs nothing; the real call is authorized again when it happens.
CLI/TUI: `/dashboard policy TOOL [ARGUMENTS_JSON]`.

`suggestions.preview(null, true)` is a global local-only preview, including
deterministic `gaps` and the actual generation `modelId`, without session
creation. `suggestions.generate(null, digest, true, true)` creates a settings
chat only after exact source/model review and ordinary model admission.
Non-null session IDs retain explicit scoped behavior.

`tools.catalog(sessionId, query, offset)` returns scoped native schemas and
digests. Normal model solver turns use the same catalogue through
`discover_tools`, exposing only the loaded native functions at the next
boundary. The complete service capability set remains authoritative; schema
discovery is not permission. Model-turn-only functions require their actual
owner and cannot be called as standalone user jobs.

`tools.execute(sessionId, name, arguments, schemaDigest)` admits a Local user
tool job under exact normal approval, without a model call or Env fallback.
Its returned ID is admission, not success: inspect `jobs.wait` and the original
result. `tools.results(sessionId, { before?, limit? })` discovers original
public sources. `tools.resultById(sessionId, operationId,
{ offset?, expectedDigest?, expectedRevision? })` pages the exact retained source
with UTF-8 byte offsets, including after paging, source edits and restart.
Pin its digest/revision for continuations. Every public model-tool context
includes its actual `retainedSource`; models need not invent opaque step IDs.
The older `tools.result(sessionId, stepId, callId, offset)` also accepts that
call's exact activity operation ID in place of `stepId`, never a heuristic
cross-session lookup. Both preserve outcome/`rawComplete`; private controls,
hooks and other/deleted sessions are excluded. `tools.state` queries the
canonical in-memory todo/memory projection, not persistent internal tables.

`sessions.autonomy(sessionId, autonomy, expectedRevision?)` is an explicit
selection, including reselecting a legacy `Autopilot` (Autonomous) value. It retains actual-user
command provenance and automatic-approval consent across later turns/restarts.
Loading old values or changing an unrelated setting cannot broaden old consent.
An actual generic autonomy change also discards a copied Manual false marker.

`commandReceipt(command, commandId)` only inspects that original exact
profile-owned command: `committed` includes its canonical result; `pending`
and `unknown` are not success or permission to resend. Lost mutation replies
are reconciled once against the original authenticated service/store, without
re-executing the command. Local edits remain intact.

For a cold native compound start, capture the immutable command and an explicit
command ID before dispatch. If its HTTP acknowledgement remains pending while
the service performs the existing bounded native source revalidation, inspect
only that original receipt within the same operation bound. Do not send another
start, use a later input or interpret `unknown` as a committed workflow.
This does not extend mutation, VM, script or model timeouts.

Commands wait up to `COMMAND_TIMEOUT_MS` (10 minutes) for their reply, since
worktree creation, cloning and group chats run inside their command. If the
reply is lost while the original service still reports the command `pending`,
`command()` keeps reading that receipt for up to `commandReceiptWaitMs`
(default `COMMAND_RECEIPT_WAIT_MS`, 2 minutes) and returns the original result
when it commits; it never sends the command again. While disconnected,
`command()` waits up to `commandReconnectWaitMs` (default 30 seconds) for the
event connection before refusing with `disconnected`. A missed deadline is
`request_timeout` (D98).

`connect()` rejects when its first snapshot read is refused or misses its
deadline, and then nothing reconnects. `connect({ retry: true })` treats a
missed deadline like a busy service instead: it resolves, the event stream
opens and reconnects with its usual backoff until `disconnect()`, and the
stream delivers the snapshot when the service answers. A refusal such as a
missing profile or a revoked device still rejects. It is meant for a client
whose computer may still be waking up, such as the mobile client.

Reads use the service's deadline from `queryTimeoutMs(type)`: 30 seconds, or
`NETWORK_QUERY_TIMEOUT_MS` (90 seconds) for `github.*`, `linear.*`, `kanban.*`
and `marketplace.*` reads, plus a separate two-second delivery allowance, rather than
an unrelated shorter transport cutoff. An expired read cancels/discards its
original source and returns `query_timeout`; it does not disconnect healthy
editing or silently rerun a tool. Electron forwards the same deadline and receipt
route. `DraftEditor` resumes only canonically undispatched autosaves after
checking the original fresh revision; peer changes remain conflicts and
unknown dispatched saves or input submissions are not replayed. Dispose editors
to release their reconnect subscription. Late SSH original-result grants survive
restart without converting their original partial turn into success.

`git.status/branches/log/show/diff(sessionId, ...)` and
`git.preview(sessionId, action)` resolve the actual Local project/worktree.
`git.execute(preview, confirmations, true)` uses the existing independently
retained Git job pipeline; inspect `git.wait/operation` rather than treating
admission as success. The finite `GitAction` union includes branch creation,
current-branch rename, clean switch, exact-file stage/unstage, selected staged
commits, a new current-tip revert commit, push, rebase and tags. Selected commits
reuse the existing private-index pattern and preserve the real index, unrelated
staged files and unstaged bytes; they do not borrow the artifact helper's
different new-branch publication semantics. Normal pushes also compare the
captured destination SHA/absence, without granting non-fast-forward writes.
Managed rename binds `document.managedBranch` and atomically updates the original
workspace/change-set name without changing root/base identity. Existing managed
roots cannot be switched to another change set. A partial metadata
acknowledgement requires separate exact user inspection and metadata-only
`workspaces.reconcile`; it never reruns Git or relabels the operation successful.
A branch change made directly in the worktree is adopted automatically while
the base commit stays in its history; `workspaces.reconcile` also adopts it
otherwise (see [managed workspaces](architecture/managed-workspaces.md)).
`git_read` and `git_write` expose the same capabilities to the actual model
catalogue; ordinary `/git` commands execute through the original service queue.
Unsupported Remote/Sandbox/group/Home execution never borrows a Local checkout.

`tools.command(sessionId, jobId, offset, targetSessionId?)` reads the original
watch job. Another session needs an actual coordination grant. Its typed
`data.source` distinguishes live owned tail, retained result and unavailable;
missing wall time/output stays null. `tools.acknowledgeCommand` requires the
exact returned inspection digest and actual-user confirmation; partial work
does not become successful. Resume stays separate.

`coordination.read(sessionId, input)` selects list, inspect, transcript, inbox
or the child's original captured parent snapshot. The discriminated
`data.action` carries actual public state/plan/question or a UTF-8 page/digest.
Use that digest for continuations. No hidden reasoning, private consoles,
credentials or unbounded history expansion is authorized.

```ts
const review = await sdk.coordination.preview(parentId, childId);
// Display both actual bindings before an explicit user grant/revocation.
console.log(review.parentBinding, review.childBinding);
await sdk.coordination.grant(parentId, childId, review.digest, true, true);
await sdk.coordination.message(childId, parentId, "An advisory observation.");
await sdk.coordination.control(parentId, {
  action: "dispatch", targetSessionId: childId, text: "The explicitly selected task.",
});
```

Messages retain actual user/model/service origin. Advisory delivery does not
consume drafts, answer/approve or launch paid work. Fresh delivery and queued
task admission require the original grant/root proof; stale messages remain
inspectable with a diagnostic. Dispatch is explicitly metered work under the
child's current controls; stop binds `expectedTurnId`, including null before
admission. Actual question/approval actions use their original owning APIs.
Live native coordination is unqualified, never a Local fallback.

`workflows.start(sessionId, "review" | "security" | "performance" | "debug",
prompt, expectedDraftRevision?)` uses the existing prompt admission path.
Draft consumption is an exact optional CAS; unrelated drafts stay intact.
The four lowercase shared slash presets investigate/fix within current policy.
Shared `/tools`, `/tool`, `/tool-result`, `/state`, `/watch` and `/coordinate`
also reach CLI/TUI/desktop; CLI accepts the corresponding non-slash names with
`--session ID`. See [setup usage](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#lean-tools-and-coordinated-work).

## Agent command output

`agentTerminals.list(sessionId, { before?, limit? })` returns original
`run_command` requests/results for that exact profile/session, not User or
Global consoles, other tools, workflow jobs or private model context.
`agentTerminals.read(sessionId, commandId, { offset?, limit?, tail? })` returns
up to 16,384 retained UTF-8 bytes. Follow `nextOffset`, or request `tail: true`
without an offset. The tail starts on a complete code point; null output is
unavailable, never empty successful execution. Original environment and outcome
stay attached to the command, regardless of current settings.

The model executes through `run_command` and can request the separately
approved read-only `read_agent_terminal` list/read capability. It has no access
to private console input/output and no interactive stdin route. Each command
owns its existing bounded PTY; this is not a persistent shell or new executor.
Policy changes and cancellation invalidate held reads before source return.

CLI `agent-terminal list [SEQUENCE ID] --session ID` and
`agent-terminal read COMMAND_ID [UTF8_OFFSET|tail] --session ID` share
`/agent-terminal list/read` in desktop/TUI. Opening or reading the Agent view
never starts a process/model or adopts a saved PID. Schema 46 changes no SQL
layout and preserves original retained bytes/receipts on upgrade.

## Retained chat activity

`activity.list(sessionId, { before?, limit?, toolName? })` returns up to 100 exact source
entries and public-message positions. `sequence` places an operation in the
conversation; `updatedSequence` follows its latest observed event. Pagination
uses the returned `nextBefore` sequence/ID cursor, so a late result for an old operation
returns in the recent page without moving its original transcript position.
The ID disambiguates operations updated by the same cancellation event.
`current` separately returns up to 100 running/waiting entries with an exact
`currentCount`, so history pagination cannot hide an old still-running call.

`activity.read(sessionId, activityId, "arguments" | "output", { offset?, limit?, toolName?, tail? })`
reads the original session-scoped source, up to 16,384 UTF-8 bytes per page.
Follow `content.nextOffset`; null content means unavailable, not empty success.
Output size is retained response bytes, not total process/network I/O.
Before a final result, `outputBasis: "retained-tail"` explicitly labels bounded
captured output; it cannot become complete process output or a success receipt.
`activity.turn(sessionId, turnId)` returns original timing, outcome, models,
context evidence and all-role owning-turn budget totals. `activity.response`
copies public assistant text only from the authenticated snapshot.

`conversationNavigation(snapshot, sessionId)` derives chronological
`ConversationNavigationEntry` values from already retained public prompts and
actual-user structured answers, without a query or mutation. Each opaque ID
binds profile/session/source identity; `messageId` and `messageIndex` locate the
original source, and answer entries retain `questionId`, question text and exact
user answer. Original model `turnId` values are preserved. Missing sessions are
explicit errors; tool approvals, queued prompts and model/decision-provider
answers are excluded. The same browser-safe selector serves main/side desktop
navigation and other SDK clients without another service endpoint. The current
runtime still requires its matching service protocol for per-question side
refresh and the other shared APIs.

`Snapshot.sessionTelemetry[sessionId]` already contains original `turns`, current
`budget` or its explicit `budgetDiagnostic`, live `estimate`, and recorded
`context`. These service-owned views are reconstructed from retained events,
messages and original budget entries, updated through normal sequenced snapshot
refresh, and scoped to the SDK profile. Opening a display needs no `activity.turn`,
`budget.status` or `session.context` query. `activity.turn` reuses the saved view.
Deleting a session removes this view; independently retained accounting survives.

`UsageEstimate` separates estimated input/visible output and captured-rate USD
from reported quantities and held capacity. Original turn windows do not change
when the next working window is edited. Context uses the last visible model's
retained input estimate plus its visible output; unsent draft text is excluded.
`knownCacheReadTokens`/`knownCacheWriteTokens` and the corresponding unknown-call
counts preserve partial totals without treating missing reports as zero.
Explicit zero needs presence evidence; positive normalized counts do not depend
on transport presence flags. No private role prompts or reasoning are exposed.

`useSessionActivity` in `@moguri-dev/sdk/react` provides scoped, non-overlapping refresh,
earlier-page loading and stale-response isolation. No refresh runs a model,
tool, provider metadata lookup or terminal. Thought sources are already-public
provider reasoning only; request time is not separate thinking time.
Its optional fourth `toolName` argument narrows the service-owned view and its
scope key; it is not an execution grant.
Successful unchanged activity reads also survive a chat/dashboard remount in a
bounded 16-scope cache owned by the exact SDK client/profile/connection.
Draft edits and title-only changes do not invalidate retained operations.
Relevant turn/message/usage/operation changes still refresh, and active pending
work keeps its existing bounded polling. Earlier loaded pages stay with their
own scope. Disconnect, connection replacement and session deletion evict their
cache entries; errors never become empty successful histories. This is a
transient read cache, not model context, execution authority or durable history.

CLI `activity list [SEQUENCE ID]`, `activity turn TURN_ID`, and
`activity read ACTIVITY_ID arguments|output [UTF8_OFFSET]` require `--session ID`.
Shared desktop/TUI `/activity`, `/activity before SEQUENCE ID`,
`/activity turn TURN_ID` and `/activity read ACTIVITY_ID output [UTF8_OFFSET]`
use the same API. Schema 45 adds only the atomic, actual-user `skill.used`
event/source grant and a transactional version upgrade; existing SQL layouts,
ciphertext, receipts and sanitized independent telemetry remain unchanged.

## Shared interaction APIs

`settings.values.interactions` contains `confirmSessionAttachments` and
`confirmTerminalClose`, both defaulting to `true`. Use the existing optimistic
`settings.update` or `settings.reset("interactions", revision)`; these settings
are profile-scoped presentation preferences, never tool or environment grants.

`sessions.reorder(sessionIds)` atomically saves one complete current sibling set.
Project, group, parent, pin and archive scope must match, with every captured
revision still current. `compareSessionOrder` gives the same stable order used
by both clients. CLI `session reorder ID...` and shared `/reorder-sessions ID...`
call this operation, without reparenting or resuming anything.
The explicit main-line form
`sessions.reorder(projectId, parentSessionId, groupId, archived, entries)` also
remains supported, with exact caller-captured revisions for its complete sibling
set. Direct valid `sessions.organize(id, { order })` updates remain available.

`attachments.projectPath(sessionId, projectId, relativePath)` resolves an
explicit Local project source and the current session's bound Local worktree
when applicable. `attachments.localPath(sessionId, absolutePath)` distinguishes
regular files from folders without granting model filesystem access. Capture a
file with `attachments.file`; folders retain preview/digest/confirmation.
Protected paths, stale managed roots and project denials are not bypassed.

To attach from a composer, use `DraftEditor.attach` (D105). It returns at once,
lists the attachment in `getState().pendingAttachments` and captures it in the
background. The message, another window's edit and a repeated click are safe
meanwhile:

```ts
const editor = new DraftEditor(sdk, session.id, session.draft);
await editor.attach({ kind: "file", path: "/explicit/notes.txt" });
await editor.attach({ kind: "session", sourceSessionId }); // no review
await editor.attach({ kind: "github", url: "#137", access: "auto" }, {
  review: async (preview) => confirmWithUser(preview), // required for folders and GitHub
});
const [image] = await editor.attach({ kind: "image", data: pngBase64, name: "Screenshot" });
await editor.attach({ kind: "image", data: markedBase64, name: "Screenshot" }, { replace: image!.id });
```

The other kinds are `folder`, `project_file` (relative path) and `paste`.
`cancelAttachment(id)` drops a pending one, `ready()` waits until all of them
are saved in the draft, and `send` waits for them on its own. `AttachmentCaptures`
gives a queued prompt's editor the same behavior: `start(source, options)`
returns the capture, whose `captured` promise holds the attachments to pass to
`addCapture` and `prompts.edit`.

`attachments.upload(sessionId, data, name)`, `attachments.queued.upload(...)` and
the `DraftEditor` source `{ kind: "upload", data, name }` send a file as
canonical base64 bytes with its own name (`attachment.upload.add`, protocol
137). They are for a client that cannot name a path on the computer, such as the
mobile client. The name's extension selects the kind as `attachments.file` does
in `auto` mode: PDF, DOCX and XLSX become documents (8 MiB), PNG, JPEG and WebP
become images (8 MiB), anything else is UTF-8 text (128 KiB). Videos and names
with a folder are refused (`attachment_upload`).

At protocol level, the capture commands (`attachment.file.add`,
`attachment.upload.add`,
`attachment.image.add`, `attachment.paste.add`, `attachment.folder.add`,
`attachment.github.add`, `attachment.session.add` and `attachment.add`) accept
`stage: "draft"`. The draft is then unchanged until a `draft.save` lists what
`attachment.staged` returned for that `captureId`. Staged content is kept in
memory only: it is gone after a service restart.

`githubPreview` / `github` additionally accept `#137`, `owner/repo#137` and
`&owner/repo/path` (the older `@owner/repo/path` form is still accepted). The first needs the current project's GitHub upstream.
`access: "auto"` selects the Local controller's CLI or disclosed public-only
access; the existing default remains `"public"` for SDK callers. Exact remote
text bytes, base64, Git blob hash and GitHub provenance are checked before
retention. Files are UTF-8 only, up to 128 KiB. The review digest binds actual
access provenance as well as source content and destination. This is a disclosed
client-attachment boundary, not a substitute for pinned-SSH metadata reads.

The low-level compatibility method `terminal.openGlobal(cols?, rows?)` opens a
Local console in configured canonical HOME. Its binding has null session,
project and workspace IDs and the active profile's authenticated Local owner.
It neither inherits a selected project's root nor depends on its retention.
Protocol 60 retires Global Terminal UI and CLI/slash creation with an explicit
error. Existing null-session consoles remain in `terminal list` and
`/terminals list` for exact inspection/reconciliation/close.
`terminal.openGlobal(root, cols?, rows?)` retains the explicit-root SDK
compatibility overload. Its binding retains the actual
captured root; it does not substitute a project, session or configured SSH root.
Existing `terminal.open(sessionId)` keeps its exact project/worktree/SSH root.
Closing/hiding the desktop pane detaches; `terminal.close(id)` terminates.
Reconnection/restoration never creates a replacement or replays input.

`terminal.run(sessionId, command, signal?)` is the `!COMMAND` composer shortcut:
it types one line plus Return into the chat's running user console (project
folder, managed worktree or captured Home) that no command holds, opening one
when none is free, and returns `{ terminalId, root, opened }`. It never creates a message,
steer, queue item or model call. `parseShellCommand(text)` returns the command
for a draft that starts with `!`, or null. Details:
[shell lines](architecture/terminal-reattachment.md#shell-lines-from-the-composer).

`terminal.busy(id)` says whether a command runs in a console now, or null when
that can't be told (Windows, Remote host). `terminal.idle(ids)` returns the first
of those consoles that is free, or null. Protocol 149, D142.

`sessions.organize(id, changes, expectedRevision?, confirmDetach?)` requires
the final `true` acknowledgement when removing an existing parent and this
profile's `interactions.confirmSessionDetach` is not false. It does not bypass
revision, same-project, active-work, cycle or model-owned-subagent guards.
Desktop drag/menu/parent-selector detachment uses the same native review;
remembered opt-out is a profile-owned settings edit, not an approval grant.
Missing legacy preferences normalize to true and reset with
`settings.reset("interactions", revision)`. Schema 60 adds the transactional
`session_navigation_schema` marker without rewriting retained payloads.

The original desktop schema-44 marker is additive; legacy confirmations default to asking,
legacy session order derives from creation, and historical data/grants retain
their original encryption and identities. Local project names are safe unique
identifiers; normalization never renames filesystem directories.

### Retained-state upgrades

Protocol/database 68 requires `composer_workflows_schema` and exact retained
side-prompt command origin. Marker/version insertion is atomic; failure leaves
the old state reopenable, current corruption is not repaired, and original
ciphertext, grants, receipts and accounting are unchanged.

Protocol/database 67 atomically adds `side_context_schema` and rejects missing,
corrupt or prematurely relabelled markers. Older ciphertext, receipts, creation
snapshots and accounting remain unchanged. The first new side question captures
its actual original main source under the child's grants; old turns are not
replayed, rewritten or granted another paid call.

Protocol/database 66 atomically inserts `retained_telemetry_schema` and advances
the version. Missing/corrupt current markers and premature older-lineage markers
are rejected without repair or partial writes. The upgrade preserves original
ciphertext, grants, receipts, totals and unknown holds. Startup recovery may
append existing `budget.recorded` events for the same settled call only when
its retained original model identity and token totals match exactly. It never
infers absent zero counts, reprices with new rates or repeats a completed repair.
Unqualified historical result formats are diagnosed without blocking recovery
or inventing counts. Stopped runtime snapshots preserve final root-owned
capacity without reading closed stores; they cannot authorize another call.

Protocol/database 56 adds the strict transactional `browser_control_schema`
marker and reviewed upgrade from an older running service. Native browser
leases/control never persist or replay. The genuine schema-55 migration,
interrupted insertion and corrupt-marker cases preserve exact encrypted
events, keys, receipts and remembered model selections. Protocol 55's
profile-root preference ownership remains unchanged.

Protocol/database 54 adds the versioned session PR observation marker after
the converged 53 history. Marker insertion/version advance are transactional;
insertion failure rolls back and current missing/corrupt markers refuse reopen.
Legacy links keep missing draft state unknown. No ciphertext, keys, grants,
drafts, command receipts or historical lifecycle outcomes are rewritten.

Protocol/database 53 converges main-line versions 44-52 and the independently
numbered desktop versions 44-46. It identifies desktop provenance by the retained
`desktop_interaction_schema` marker, not by guessing from the version. Its one
transaction validates or adds the required entry, preferences, browser capture,
sounds, application, storage, updates, session interaction and managed Sandbox
markers and advances the version only after all succeed. A known desktop store
previously opened by main also retains that original provenance.

Migration never rewrites encrypted history, keys, source grants or receipts,
replays commands, starts a model or changes retained approval/accounting actors.
Missing markers in a main-line store and invalid provenance/marker values fail
without partial writes. Generated coverage includes both lineages, the known
partial crossing, insertion failure, corruption and an actual service reopen.
Restart matching clients and service while retaining the original state root
and encryption backend; never delete state to make an upgrade succeed.

The repository's warning-free `npm ci` uses root-level compatibility overrides.
npm does not inherit a dependency's overrides, so a minimal external SDK host
can still report the upstream whatwg-encoding/node-domexception deprecations.
To apply the same verified Node 26 policy without changing unrelated host
dependencies, the embedding application's root manifest can use:

```json
{
  "overrides": {
    "@moguri-dev/sdk": {
      "encoding-sniffer": "1.0.2",
      "node-fetch": "npm:node-fetch-native@1.6.7"
    }
  }
}
```

## Session interaction contract

`sessions.reorder(projectId, parentSessionId, groupId, archived, sessions)`
requires the complete sibling set as `{sessionId, revision}` entries. It checks
all revisions before appending the existing `session.organized` events atomically.
`Session.order` and the browser-safe `compareSessions` helper provide shared
presentation order with pin priority; they do not change worker admission
priority. Existing `sessions.organize(id, {parentSessionId}, revision)` keeps
same-project, no-active-reparenting, model-subagent and cycle/depth boundaries.
No move transfers model context, roots, Env or permissions.

`settings.values.retention.confirmArchive` and `confirmDelete` default to true
and scope to the current profile. They are routine client-confirmation
preferences, not CP permission grants or automatic retention policy. Actual
session deletion still requires its existing explicit confirmation/revision and
successful owned cleanup.

Protocol 112 adds an optional `confirmRunning: true` to `session.archive`,
`session.delete`, `sessions.bulk` and `project.remove` (SDK:
`sessions.delete(id, true, revision, children, { confirmRunning: true })`,
`sessions.bulk(preview, true, { confirmRunning: true })` and
`projects.remove(id, true, revision, artifacts, { confirmRunning: true })`).
When the selected trees hold a running session (an active or waiting turn, or a
running owned job), the service refuses without it with `session_running` (409)
and changes nothing, whatever confirmation preferences are saved. Clients send
it only after showing the user the browser-safe `runningSessions(sessions, jobs,
rootIds)` warning; `runningSessionNames` formats it.

Protocol 130 adds run and cleanup scripts. `repo.runScript` and
`repo.cleanupScript` in project settings name scripts from the project's
`scripts` list (anything else fails with `project_settings`).
`projects.runners(projectId)` returns suggested start commands detected from the
project's root manifests, read-only. `sessions.delete` runs the cleanup script
in the session's Local root first and keeps the session with `cleanup_failed`
(409, output tail in the message) if it fails; pass `{ skipCleanup: true }` in
the options to remove it without cleanup.

Protocol 130 also adds `sessions.askMoguri(title?)`, a project-free, read-only
chat over the bundled Moguri docs and code (any harness), and
`sessions.startInProject(sessionId, projectId, prompt, title?)`, which starts a
linked child session in another project that the source session orchestrates
(group-level when both projects share a group). Agents in Moguri's own loop
and, since protocol 131, agent harnesses reach the same through the
`start_project_session` tool, which asks the user unless their prompt names that
project (D111). Every client gets
`/project-session PROJECT TASK` (project name or ID). When a group session
cannot start, the result has `scope: "project"` and `groupFallback` with the
reason, and the child is a single-project session in the target project
([D91](architecture/decisions.md#d91-agent-harnesses-start-sessions-in-other-projects)).

`questions.skip(questionId, revision)` records the actual user's explicit skip
(`answer.skipped: true`, text `Skipped`, schema 107). The model receives
`{ answer: null, skipped: true }` with guidance that a skip is not consent, and
no answer artifact is retained.

`questions.answerOther(questionId, text, revision)` explicitly records a real
user's alternative, including for a strict-choice question. It does not add a
model-offered choice, expand automatic technical-choice delegation or consume
the chat draft. `questions.answerDraft(id, revision, true)` is the separate
explicit Other path that atomically consumes only the exact saved text revision.
Ordinary `answer`/`answerDraft` retain their original validation. CLI
`moguri question answer-other ID ANSWER_FILE --revision N` and shared
`/question other ID REV TEXT` use the same endpoint. Neither operation grants
tool/Git permission.

`ask_user` takes `questions`, up to `MAX_QUESTION_BATCH` (16) related questions
the user answers together (protocol 125, [D83](architecture/decisions.md#d83-batched-questions)).
Models see only that form (`AskUserSchema`); the pre-125 single-question fields
are still accepted (`AskUserCallSchema`). One question is never a batch. In a
batch each question becomes its own `UserQuestion` with `batch: { id, index, size }`;
`Session.pendingQuestionId` stays on the first still-open one, and one question
attention covers the batch. `questions.answerBatch(batchId, answers)` atomically
answers, answers Other or skips every open question of the batch, once each;
single `answer`/`skip` calls refuse batched questions. The model then receives
one result, `{ batchId, answers: [{ questionId, question, answer, actor, skipped?,
other? }], permissionGrant: false }`, in batch order. Until then
`questions.saveDraft(questionId, draft, draftRevision)` saves the actual user's
unsent choice (`{ text, other? }`, `{ skipped: true }` or `null`) as a
`question.draft_saved` event, so every client sees it. `draftRevision` guards
concurrent clients; answering or cancelling clears the draft. Autopilot Max
reviews delegated technical choices in a batch one at a time; the model is
answered only after the last question settles. Stopping the turn cancels every
question of the batch with one cancelled reply.

The owning worker's existing `task_progress` tool accepts `action: "plan"` with
a title and two to fifty distinct `{text, status}` steps (`pending`,
`in_progress`, `done`). `task.plan_updated` and `Session.taskPlan` retain its
actual model/step/call, binding hash, revision and turn. `progress.plan` is null
for another task/root; polling and ordinary messages cannot create a plan or
start another inference. The desktop shows this checklist only in Plan.

Resume admits one queued prompt per settled owned turn. New explicit stop intent
uses `turn.stop_requested.payload.holdQueue` to retain undispatched prompts
through restart without changing legacy event interpretation. Explicit Interrupt
keeps its own next-turn semantics; cancellation and unknown accounting never
become completed work or authorization for a replay.

## Document attachments

`attachments.file(sessionId, path)` automatically extends existing source/text
and image selection with content-validated `.pdf`, `.docx` and `.xlsx`.
`attachments.document(sessionId, path, { captureId, expectedRevision? })`
requires a supported document format; `cancelDocument(sessionId, captureId)`
stops that exact active capture, not a turn or another client's work.
The service owns admission, extraction and the optimistic draft transaction.

```ts
const captureId = crypto.randomUUID();
const captured = await sdk.attachments.document(sessionId, "/explicit/report.xlsx", { captureId });
const descriptor = await sdk.attachments.read(sessionId, captured.id!);
const page = await sdk.attachments.readDocument(sessionId, captured.id!, {
  sheet: "Sheet1", range: "A1:D20", limit: 4096,
});
const matches = await sdk.attachments.searchDocument(sessionId, captured.id!, {
  query: "literal text", limit: 5,
});
```

Reads accept a PDF `page`, extracted `section`, or exact XLSX `sheet` with an
optional ascending A1 `range`. Their UTF-8 `offset` / `nextOffset` applies only
to that exact selection's JSON-lines view. `firstLocation` / `lastLocation`
preserve provenance even across a split line. Search `cursor` / `nextCursor`
and inventory `offset` / `nextOffset` are independent. Reset pagination when
changing the selection/query.

`listDocuments(sessionId, { offset?, limit? })` returns bounded descriptors,
without bodies or workstation paths. The model's separately approved
`list_documents` sees admitted documents only, including after compaction.
User preview APIs can inspect retained draft/queue documents. `original()`
explicitly returns the bounded original as canonical base64; ordinary `read()`
returns a document descriptor/status, never its full extraction or original.

All these schemas, types and calls remain browser-safe. Only explicit Node
runtime creation loads the parser supervisor; its compiled worker and libraries
are included in packed consumers. The [document contract](architecture/document-attachments.md)
defines licenses, resource bounds, encrypted grants, cancellation and migration.

## Reviewed platform workflow surface

All commands/queries below use the same authenticated loopback API, immutable
profile, optimistic review/revision checks and sequenced events. No new public
network API or credential fallback is added. Root/React imports remain
browser-safe; Node runtime loading stays explicit.

| SDK surface | Authority and result |
| --- | --- |
| `knowledge.save/list/read/history/version` | Exact Sky session/lifetime or Terra project/work item; profile-wide Glacier only after reviewed promotion |
| `knowledge.promote(id, revision, digest, summary, true)` | Independent user-reviewed compressed copy, never model acceptance or automatic source mutation |
| `knowledge.rollback/forget` | Exact original note revisions; per-note encryption grants and non-replayable creation intent survive source expiry without retaining its text |
| `hooks.import(projectId, definition)` | Bounded `turn.start`/`turn.end` definitions, imported disabled |
| `capabilities.history/version/rollback/useSkill` | Review retained actual bytes, restore disabled content or append a selected skill to an optimistic saved draft without sending it |
| `marketplace.catalog/preview/install` | Registered repository, full commit and catalog path; complete exact bundle review; atomic disabled install/update/rollback |
| `github.browse/preview/execute/read/history/wait/cancel` | Explicit Local root and actual selected controller `gh` account; protected Git/GitHub confirmations and independent original effects |
| `linear.catalog/issue/preview/execute/accept/read/history/wait/cancel` | Explicit enabled board/team, exact account/entity/revision review, two-way local ticket mapping and retained original results |
| `cache.inspect/prepare/install` | npm/pnpm/python/cargo/go; exact manifests/locks, resource authorization, advisories and verified immutable bytes; executable builds are not implied |
| `cache.registries.list/save/remove/setToken/clearToken` | Profile-scoped private resources; secrets stay in the explicit keychain and never enter metadata/receipts |
| `containment.status/requireSandbox(true)` | Truthful process-group limitation or explicit global qualified-SendBox requirement; no launch, inferred PID ownership or Env substitution |

`memory.useTieredContext` defaults off even in older state that already enabled
source-index context. Imports/enabling cannot grant tools, answer a question,
authenticate, start paid work, or weaken policy. Session-owned workflow stop
propagates to its original job while independently retained operation documents
survive source deletion. Unknown remote writes remain partial, never retried
from lost receipts or restart.

Desktop Settings, the dedicated CLI and shared TUI/CLI/desktop slash handlers
all call these APIs. Examples and exact errors/lifecycle limits are in
[platform workflows](architecture/platform-workflows.md),
[GitHub](architecture/github-workflows.md),
[Linear](architecture/linear-workflows.md) and
[dependency cache scopes](architecture/dependency-cache-scopes.md).

### Shared preference maintenance

Protocol 78 adds the transactional `theme_catalog_schema=1` marker and the
Rose, Terminal, Aubergine, Ember, Monochrome, Vaporwave and Crystal palette IDs.
Existing Moguri/Ocean/Orchid IDs, saved Custom values and factory Dark are
unchanged. `themePalettes`, `ThemePaletteSchema` and `appearanceColors` expose
one browser-safe catalogue; `sdk.slash(sessionId, "/theme crystal dark")` uses
the existing revision-bound settings API, without inference. `/theme list`
inspects the catalogue and palette-only changes preserve the selected mode.
Desktop and TUI render those same tokens. No new event kind or preference store
is introduced; rollback/restart and strict lineage checks preserve retained data.

Protocol 45 preserves old event/control bytes and explicitly saved retention
values while filling new nested defaults. `settings.update/reset` includes
typed `guidance`, named/custom `appearance`, default `permissions.defaultDecision`,
optional session `verbosity`, `lifecycle` and existing-daemon integration settings.
Global/project guidance is recorded in actual future prompt snapshots.
`git.pushMethod` (`ssh`, `https` or `gh`) picks how agents push; a project's
`repo.pushMethod` overrides it, and `gitPushMethod(settings, projectValues)`
returns the one in effect. A push review carries `remote.transport` with the
method and the exact address ([D108](architecture/decisions.md#d108-ask-moguri-can-look-at-moguri-and-agents-push-over-ssh-by-default)).

`moguri.diagnostics(sections?)` returns redacted facts about this installation
and `moguri.report({ repository, title, happened, expected, steps? })` drafts a
bug report. Both only read. `moguriIssueUrl(draft)` builds the link to GitHub's
new-issue page, or null when the text is too long for a link.
`moguriReportDraft(toolName, result)` finds the draft in an Ask Moguri chat's
tool result, and `isAskMoguriSession(session)` recognises such a chat.

`runtime.status()` reports the encrypted directory and real owned idle-sleep
state; `runtime.retryPower()` retries only that original helper, never a model.

`projects.repositories(id)` is a bounded, explicitly Local, non-link-following
inspection. With one completely verified repository, including a nested root,
its `upstream` is the remote that repository's live Git configuration selects
(`gh repo set-default` choice, then `origin`, then the only remote; never the
checked-out branch's tracking remote), or `null`. Project
settings never store an upstream; a legacy `repo.upstream` is ignored and
dropped. Incomplete/denied/multi-repository layouts do not guess or rebind the
session's workspace.

`integrations.githubConnection()` explicitly verifies the controller GitHub CLI
account without Copilot/update credentials. `linear.connection(false)` reads only
credential presence; `linear.connection(true)` verifies the actual account and
workspace without inventing a project/team. `integrations.sqlStatus()` makes
only the enabled, explicitly configured existing daemon's bounded health read.
These observations do not grant files, tools, repository writes or model access.

## Decision-provider development surface

`decisions.status(sessionId)` reports actual compatible provider readiness,
privacy and output limits without inference. `decisions.list(sessionId?)`
reads independently retained requests; `decisions.read(id)` returns the exact
original rubric/state/policy, real model actor/step, raw result and validated
advice. `decisions.stop(id)` stops only that original one-shot owner, not
another parent turn. There is deliberately no public `evaluate`, `answer`,
`approve`, retry or permission-grant endpoint.

`settings.decisions` defaults disabled with no selected model. Save an explicit
`bounded-model` policy and available canonical model ID, then separately choose
`Autopilot Max` (shown as Autopilot) in session controls. Fixed and kupo Single model selection stays
independent. Hosted inputs require separate consent; the root-less Local worker
uses actual all-role token/USD admission and existing finishing holds.
Protocol85 additionally binds tool-less subcalls to the original SSH/native
parent using version-2 `DecisionRecord`/`DecisionDocument` and
`OwnedModelTransport`. Their `env`, exact execution/worker/peer or guest/root
identity and `owned-role-acknowledged` cleanup cannot become a Local record or
proof of parent exit. An unchanged readiness read starts no inference.
`provider` can also be `jev` or `laya`, for Local chats: `decisions.providers(check?)`
lists each provider with its reason and `decisions.setKey` / `clearKey` manage their
keys. See [Jev and Laya](architecture/owned-decisions.md#jev-and-laya).
Remote/native Autopilot never executes on the Local controller as a fallback.

Existing `scheduledPrompts.create` can perform model-free native source
preparation under the explicitly enabled managed policy before its atomic
ghost/draft admission. `SandboxWorkspace.preparation.version === 2` binds the
original scheduling command/digest and saved draft revision/digest; it never
claims a model turn or restores a failed stage.

Version-2 `WinddownRecord`/`WinddownDocument` keeps planned scope separate from
the actual transport bound once at hold transfer/model start. `winddown.read`
returns its original aggregate-only model input/result. SSH/native reports
cannot acquire Local Git fields or `completed` publication state. A changed
current session Env cannot adopt them through `commitPreview`.
Exact late inspection may fill an admitted partial step's raw observation and
settle its original charge, but cannot change terminal outcome/cleanup, validate
advice or restart the parent. Deleted reports are not reconstructed.

| Error | Meaning and recovery |
| --- | --- |
| `decision_transport` | No exact active pinned parent or qualified provider scope; review the selected Env, never substitute a controller worker. |
| `decision_late_owner` | Original model/role/peer/root or settled owner does not match inspection; preserve the original unknown hold and inspect its actual owner. |
| `winddown_late_owner` | Original complete finishing hold/start/transport is absent or changed; no new hold, model or Git effect is inferred. |

These use the existing authenticated, immutable-profile query/command and
receipt surface; no public paid-evaluate, replay or authority-grant endpoint is
added. See [owned model transports](architecture/owned-model-transports.md).

Shared `/decisions status|list|read ID|stop ID confirm-stop|set POLICY_JSON`
and CLI `moguri decisions status --session ID`, `list`, `read ID`, `stop ID`,
or `set POLICY.json --confirm-review` use the same authority. Configuration
starts no inference and grants no tool authority. Desktop exposes
**Decision providers** settings, service-derived composer readiness and
**Artifacts / Decision-provider history**; TUI edits report metadata only.
Automated technical answers retain actual provider provenance and independent
original evidence even when the decision report/source session is deleted.
Unknown charges stay held; scores/confidence are not calibrated permission.
See [the owned decision contract](architecture/owned-decisions.md).

## Native SDK development surface

The primary managed flow uses `sandbox.setup.status()` and
`sandbox.setup.review(version?)` to inspect the actual supplied runtime/image,
network/workspace policy and exact installer location. After actual user review,
call `sandbox.setup.apply(review)` and observe its original ID with
`sandbox.setup.operation(id)` or `sandbox.setup.wait(id)`. Administrator approval
is requested only when the exact root-owned release is not already installed.
`sandbox.setup.cancel(id)` targets only that owned operation. No setup call
starts a model or silently selects a provider, Env or new runtime version.

`sandbox.setup.check()` observes the fixed public SendBox release feed;
`sandbox.setup.prepare(version)` downloads and verifies that exact eligible
archive (0.2.10 or newer) and prepares a no-script package for a separate review.
The app bundles 0.2.10 and a current-protocol worker OCI archive with Linux
Node/native dependencies.
Source/Node embeddings may pass `platform.sandbox.distribution` explicitly.
An accepted retained distribution is reused only with its original digest;
there is no app-directory scan or mutable image pull.
Factory defaults do not rewrite an explicitly retained older version. Releases
older than 0.2.10 are unsupported: such a saved selection still loads but is
blocked before native execution. `sandbox.setup.status()` says so in its
diagnostic and `sandbox.setup.review()` without a version reviews the bundled
release, disclosing the replacement; `review("0.2.7")` is refused. Nothing
changes until that review is applied, and there is no Local fallback. A changed
bundled vendor or any of its exact pins invalidates the producer cache even when
the worker payload is identical; actual artifact hashes are still reverified.

After managed setup approval and explicit Env selection, ordinary Send prepares
the bound project/worktree privately and automatically. Engine-only qualification
has no dependency on an unselected Copilot account or endpoint; turn admission
resolves only the actual selected provider. Root-less chats require
no empty preview. Complete regular-file snapshots support 20,000 files, 256 MiB
total and 32 MiB per file, including binary/large sources, without expanding
model context or silently choosing a subset. Protected, ignored and denied paths
stay out. Successful private changes persist; verified after-state restoration
creates a new owned stage after rollback. Source publication remains separate.
Selected-provider HTTPS endpoints and bounded public CNAME chains are captured
per original execution; `fetch_page` reads only approved public pages inside the
guest without controller credentials or a Local fetch.

`sandbox.status()` reports actual configuration-bound readiness.
Explicit advanced `sandbox.probe()` verifies the configured root-owned release,
immutable workload and real guest controls/cleanup. Configure `settings.sandbox`
only with independently reviewed executable/bundle/key paths, SHA-256 pins,
release/trust-root/sequence, workload/worker/bridge digests, resource caps and
canonical DNS hosts or explicit `*.domain.com` tool rules. Wildcards match
subdomains at any depth, not the apex or suffix lookalikes; exact entries remain
exact except `github.com`, which delegates GitHub Meta domains and IPv4/IPv6
ranges including shared-cloud addresses. The SendBox host fetches them into one
machine-wide cache, revalidates it at most hourly and seeds each guest before
readiness; guests never contact GitHub Meta. The service binds that broader
delegation into setup review's
diagnostic/digest, and activation requires the existing explicit user/network
acknowledgement. These rules never substitute for actual provider URL/CNAME admission or grant
provider credentials. The captured scope retains literal reviewed rules alongside
exact provider/alias hosts, with a 32-entry limit on Moguri's logical rules.
That limit is not a claim about the size of the upstream Meta expansion.
`configPath` must be null to select the managed deny-first
policy; legacy policies are never silently replaced. Copilot access is opt-in,
with a separate actual cold guest networking check. An observed alias is not
a grant. Automatic aliases require the separately approved managed policy.

For optional advanced exact-file staging after selecting Sandbox, use
`sandbox.preview(sessionId, paths)` to inspect an exact source set, then
`sandbox.prepare(sessionId, paths, preview.digest, session.revision)` only after
user review. A project-free chat uses `[]` and retains a null model root. The
physical stage is private and independent of the source checkout; this review
is not required by managed automatic staging. Ordinary
SDK send/queue/stop/approval APIs retain their shared authority. Qualified native
`read_file` calls can page scoped pasted files through the controller broker.

`sandbox.execution(id)` and `sandbox.result(id)` inspect the independently
retained original owner and bounded signed after-state. `sandbox.reconcile(id)`
explicitly stops/inspects only that original signed guest and reconciles
authenticated late receipts; it never launches a VM, repeats a model/tool call,
adds completed solver context or upgrades a partial turn. Unknown telemetry
continues holding capacity. Private output files are capped at 200/2 MiB;
excluded, protected, binary and oversized paths remain disclosed, not truncated.
`sandbox.stop(executionId)` stops only that exact currently owned native turn;
it cannot cancel a later turn merely sharing a session. Native project-file
capture reads the actual private stage, never the Local source checkout.

`sandbox.publicationPreview(executionId, paths, repository?)` reviews up to 20 selected
text outputs with a 32-KiB patch and 64-KiB complete document against original
Local source bases. Its `limits` exposes both exact byte boundaries. Separately confirmed
`sandbox.publish(executionId, paths, preview.digest, execution.revision, repository?)` starts
an independently owned user copy job. Inspect it with
`sandbox.publication(id)`/`sandbox.waitPublication(id)`; stop its actual job
with `jobs.cancel(jobId)`. This is explicit user text publication, not a Local
agent fallback or a model acceptance/permission decision. Current root, branch,
HEAD, folder rules, hard write denials and leases win races; index/HEAD and
unrelated edits are preserved. Partial writes remain inspectable and cannot be
replayed. Publication snapshots survive original session/report deletion.
There is no implicit commit, branch, source deletion or binary/deleted-file
publication. Native console/MCP/memory/subagent/evolution and plan-write
transports remain unqualified rather than falling back to Local.
For captured groups, `repository` is mandatory and chooses an exact original
ID or unique captured name, never a first member. Paths stay member-relative.
Every original root/policy/HEAD/file set is rechecked and leased. Version-3
input and version-2 result/publication records preserve the map; original v1/v2
single-root inputs and v1 results/publications are not reinterpreted.

CLI `sandbox preview/prepare PATHS.json --session ID` reads an explicit bounded
JSON path array. Preparation needs its exact `--digest`, session `--revision`
and `--confirm-review`. Publication uses `sandbox publish-preview RUN_ID
PATHS.json`, followed separately by `sandbox publish RUN_ID PATHS.json
--digest SHA --revision EXECUTION_REV --confirm-write`; Ctrl+C requests the
original copy job's stop. `publication`, `publication-stop` and
`publication-wait` inspect/cancel that retained owner. Shared CLI/TUI/desktop
`/sandbox` commands print exact `confirm-stage`/`confirm-publish` commands after
preview. No text prefix or model answer is treated as confirmation.
Group CLI publication adds `--repository ID` to preview and publish. Shared
`/sandbox publish-preview RUN_ID {"paths":["file"],"repository":"ID"}` includes
that exact original ID in its generated confirm command; the legacy paths-array
syntax remains valid for single-project results.

This is an alpha API. Qualified **0.29.0-alpha.1 uses protocol 35**. Qualified
**0.28.0-alpha.1 uses protocol 34**; the frozen qualified
**0.27.0-alpha.1 uses protocol 33**. Both deliberately reject incompatible
running services. Remote execution requires
the matching SSH worker for exact user plan operations, reviewed compaction,
model telemetry, explicitly granted MCP and owned user consoles.
The 0.21 delivery implements session-bound Local/SSH memory through the same
SDK. Its exact independently installed archive and actual packaged runtime
pass index/search/MCP/original-intent/restart/CLI/TUI qualification.
The qualified 0.22 delivery uses protocol/database **29** for the shared
[Local reviewed-candidate workflow](architecture/candidate-workflows.md),
following the protocol-28 event/retention foundation and private compound/file
prerequisites. Its exact SDK and actual packaged app are independently
qualified; [setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#current-qualified-0220-alpha1-checkpoint) preserves
immutable delivery identities. Public kupo remains the qualified Single subset.
The qualified 0.23 delivery uses protocol/database **31** for independent planned
capacity and one bounded Local [owned draft](architecture/candidate-generations.md)
with shared generation/review/stop inspection, without enabling public finite kupo.
Its exact installed SDK and actual native runtime pass independent
generation/staging/application/restart qualification, including missing
original receipts; [setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#current-qualified-0230-alpha1-checkpoint)
records its immutable identities.
Qualified 0.25 uses protocol **32** for independently retained
[role observations](architecture/role-sequences.md), read-only SDK/CLI/native
inspection and version-4 history. This adds no model-start, acceptance or
public compound workflow command. Its exact installed archive and actual
bundled runtime pass role inspection, source deletion/reopen, version-4 export
and deletion-intent qualification without inference;
[setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#current-qualified-0250-alpha1-checkpoint) records immutable
identities. Restart old running services explicitly; do not delete their state.
The 0.26 source reuses protocol 32 for an internal actual owned-role executor
over complete source/model/policy/input envelopes. Its Node controller primitive
is privileged and not a public SDK/HTTP/MCP workflow creator. Client
`roleSequences` remains read-only; family/quality/acceptance and finite kupo
stay separately gated. Qualification status is recorded in setup.
Qualified **0.27 uses protocol 33** for canonical final-role proposal
inspection and review-bound candidate origin. `candidates.roleProposal(id)`
reads the exact final proposer without a model/root lookup.
`candidates.preview(session, stage, patch, {roleSequenceId:id})` binds its
origin into the review digest; pass that same reference to `stage` as its
optional fifth argument. Existing generation-ID strings remain compatible.
Candidate copies retain sequence/role input and raw-result grants independently;
their exports use version 5. Editing loses verified attribution, and applying
still needs a separate actual-user review. This does not expose a public
compound workflow creator. Restart incompatible services explicitly, never
delete their state. Its exact installed SDK and bundled runtime are independently
qualified; [setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#current-qualified-0270-alpha1-checkpoint) records
immutable identities. Frozen qualified 0.25 remains protocol 32.
The qualified 0.28 delivery adds explicit `models.evidence(modelId)` inspection. Its
version-1 provider-declared report is ephemeral and does not rewrite ModelInfo,
select a model or grant lineage/quality/approval. The additive schema-34 marker
preserves actual schema-33 candidate origins and independent raw-copy grants.
Its exact installed SDK and actual bundled default Copilot adapter use the
same generated, memory-only keyring/catalogue qualification, not a substituted
adapter or a personal account. [Setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md#current-qualified-0280-alpha1-checkpoint)
records frozen native/SDK identities and limits.
The 0.29 delivery adds optional exact output/context contracts to the
internal owned executor, version-2 retained inputs and immutable input-version
binding. `roleSequences.contract(sequenceId,index)`, CLI `roles contract ID N`,
shared/native TUI `/roles contract ID N` and desktop Artifacts inspect derived
declared checks without inference, approval or public workflow scheduling.
Original version-1 data is not retrofitted. See
[the contract](architecture/owned-role-contracts.md). Its exact installed SDK
executes four actually metered contracted roles; actual native readers derive
their original checks with model preparation forbidden. This does not enable
public conditional pattern scheduling or attest model quality.
Current state migrations preserve schema-1 through schema-33 history, sessions, drafts,
receipts, blobs, indexes and retention compartments. Migration 5 adds optional
model controls without resetting prior defaults. Migration 6 adds nullable project
scope, reviewed configuration and OAuth/attention state. Restart a previously running alpha service explicitly with
`node bin/moguri.mjs service restart`; do not delete its state.

The issue-17 source uses protocol/database **36** for scoped pasted-text file
descriptors and optional queue-edit attachments. Schema 35 upgrades without
rewriting historical events, receipts, encrypted grants or arbitrary legacy
working-window settings. Unsupported legacy windows remain visible and block
inference until explicitly corrected. `modelContextWindows(model)` and
`sessions.context(id).context.windows` share maximum/half or genuine declared
choices. `attachments.paste(id,text,selection?,draftRevision?)` atomically
captures exact pasted text into the current draft; `DraftEditor.paste` does it
in the background and puts the text back if the capture fails. The existing authenticated worker
`read_file` broker exposes bounded pages/search without injecting the whole
file into model context. These are source capabilities, not a claim that any
earlier immutable SDK/app archive was rebuilt or that issue 17 is complete.
The 0.18 source adds [authoritative Remote MCP](architecture/remote-mcp.md).
Explicit peer/resource grants are deny-by-default.
Source SDK model/external calls now use the owned SSH worker, encrypted
intent/result retention and no-replay crash reconciliation; shared native
clients share the same review and inspection APIs. Exact archive identities
and qualification are recorded in [setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md); older immutable
deliveries are not repacked.
The qualified 0.19 delivery extends this with protocol-25 immutable Remote
owner/binding state, schema-preserving migration and original-PTY recovery
across service/SDK/CLI/OpenTUI/Ghostty. Its exact independently installed SDK
and actual packaged runtime pass the same Remote lifecycle, no-replay and
ordinary-stop contracts. Prior qualified archives remain immutable.
Qualified 0.20 adds explicit Remote GitHub repository metadata through the
captured SSH account, with peer/root/build provenance and no controller
account fallback. Its exact installed SDK and actual packaged clients pass
separate account/restart/CLI/TUI and native qualification.

## Build and consume

```bash
npm ci
npm run build
npm pack
```

Install the resulting `moguri-dev-sdk-<version>.tgz` in a Node 26 consumer with
npm. Exact delivered filenames/checksums and qualification records live in
[setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md). A newer development manifest is not another qualified
archive until its exact bytes are independently checked.
Releases are published as the public `@moguri-dev/sdk` package on GitHub
Packages (installs need a token with `read:packages`) and as release tarballs;
nothing is on the npm registry yet. The package includes compiled SDK modules,
declarations, the service and its workers, and the pinned local speech
runtime, but no speech weights. Native dependencies must match the consumer's
platform. Use npm's normal dependency installation, not `--ignore-scripts`, so
its install step prepares the native runtimes.
With npm's script allowlist enabled, review `npm install-scripts ls` and approve
this known Moguri package plus its pinned Node/node-pty native installation
steps. A file-tarball dependency is approved by package name rather than a
registry-version selector. Do not approve unused provider lifecycle scripts.

For an installed file tarball, complete its reviewed native-helper setup with
`npm install-scripts approve @moguri-dev/sdk` then `npm rebuild @moguri-dev/sdk`.
The approval command resolves the package name to that exact file dependency;
an unapproved install notice is not proof that its postinstall ran.

| Import | Surface |
| --- | --- |
| `@moguri-dev/sdk` | Browser-safe `MoguriSdk`, typed protocol, defaults, `DraftEditor`, ASCII identity |
| `@moguri-dev/sdk/node` | `connectMoguri`, `createRuntime`, private service discovery and explicit owned-service shutdown |
| `@moguri-dev/sdk/react` | Renderer-independent `useMoguri` subscription and `useLiveQuery` hooks |
| `@moguri-dev/sdk/mcp` | The single outward native MCP server, bound to one session |

`npm run verify:starter` packs the package, installs the archive into an empty
folder outside the checkout with no registry token and no install-script
approval, copies `examples/starter` out of the installed package, type-checks
it and runs its demo in a real terminal. It types the approval answer and
Ctrl+C, and checks the stream, the proposed diff, a denial that leaves the file
unchanged and a turn that ends `stopped`.

`npm run verify:sdk` packs and installs into a separate temporary consumer,
type-checks all four entrypoints without the repository's tsconfig, and runs an
embedded service with real vector retrieval and native MCP discovery. It also
exercises the packed package's actual PTY transport on macOS after explicit
script approval and an independent consumer audit. It does
not authorize a personal account, record audio or download model weights.

Pass an existing archive to qualify the exact delivered bytes rather than
repacking: `npm run verify:sdk -- release/moguri-0.17.0-alpha.1.tgz`.
Current verification also exercises actual installed-worker SSH files,
Git/plan reads, dated/per-call telemetry and actual metered compaction through
the installed SDK and its `moguri-worker` bridge. The CLI and TUI checks moved
with those clients and are not part of this package's verification. Historical
archives retain their separately
recorded qualification; protocol-16/17/18/19/20/21 SSH receipts remain inspectable without
reattaching or continuing an old worker.

## Paths of the service's computer

Paths in snapshots and events are written the way the service's computer writes
them: `/Users/me/app` on macOS and Linux, `C:\Users\me\app` on Windows. Do not
test them with `startsWith("/")` or split them on `/`. `isHostPath(path)` tells
whether a path is absolute there, and `insideHostPath(path, root)` whether it is
`root` or inside it. Paths relative to a project always use `/`.

## Connect to the shared service

```ts
import { connectMoguri } from "@moguri-dev/sdk/node";

const sdk = await connectMoguri();
try {
  const settings = sdk.settings.get();
  if (!settings) throw new Error("Moguri is not connected.");
  console.log(settings.values.appearance.theme); // dark by default
  const projects = sdk.getState().snapshot?.projects;
  console.log(projects?.map(({ id, name }) => ({ id, name })));
} finally {
  sdk.disconnect();
}
```

Connection metadata contains a private token. Never print it, put it in URLs,
send it to a model or pass it to plugins. Disconnecting a client does not stop
the shared service or its owned work. SDK command IDs are idempotent; a lost
response does not authorize an automatic resend.

A read that its caller aborts rejects with the caller's own reason (an
`AbortError`), never with a Moguri error. A missed deadline is a `ClientError`
with `request_timeout` or `query_timeout`.

`new LiveQuery(read, options?)` follows a changing source with one read. It never
runs two reads at once, joins changes that arrive meanwhile into one follow-up,
and rests between reads (at least 2 seconds, and four times as long as the last
read took). `getState()` returns `{ value, loadedAt, loading, error }`: the last
answer stays through later reads and failures, with the time it arrived. Failed
reads retry by themselves with a growing pause; `retry()` reads at once and
`stop()` cancels without an error. In React, `useLiveQuery(client, key, read,
{ changed, enabled })` starts over for a new `key` and only refreshes for a new
`changed` value. Give each part of a page its own query, so one slow or failed
part does not hide the others.

`getState().snapshot` follows the service through its event stream and short,
debounced refreshes, so it can trail a change another client just committed.
`await sdk.refresh()` resolves only after reading a snapshot requested after the
call, even while an older refresh is still in flight, so the state then reflects
every change committed before it.

A failed snapshot refresh while the authenticated event connection is open is
transient: `status` stays `connected`, the last snapshot stays, and the client
reads again after 300 ms, doubling up to 5 seconds. `error` stays empty until
three reads in a row failed; then it says when the shown state was read, and the
next good read clears it. Only a closed or unauthenticated event
connection, or an incompatible protocol, sets `disconnected`. `command()` waits
up to `commandReconnectWaitMs` (5000 by default; 0 refuses at once) for a
reconnect before refusing with `disconnected`; nothing is sent while it waits,
and a disposed client refuses at once.

`assistant.delta` events arrive batched (up to 100 ms of text per session and
step), not one per model chunk; concatenating them still yields the streamed
text. After startup compaction a completed step may keep only its first
fragment, so render a completed reply from `model.completed`/`agent.message`,
not from retained deltas (D95). Each line of the standalone service's
`service.log` starts with an ISO-8601 UTC timestamp.

Embedding is explicit:

```ts
import { createRuntime, connectMoguri } from "@moguri-dev/sdk/node";

const stateDir = "/absolute/private/moguri-state";
const runtime = await createRuntime({ stateDir });
const sdk = await connectMoguri({ stateDir, autoStart: false });
try {
  console.log((await sdk.voice.status()).voice.diagnostic);
} finally {
  sdk.disconnect();
  await runtime.close();
}
```

Only embed when no other service owns that directory. Importing the SDK alone
does not start a service or read credentials. Node discovery does not load the
provider/MCP/native PTY runtime; `createRuntime` explicitly loads its packaged
`runtime.mjs` entry. Default provider initialization
uses Moguri's OS-keychain backend; generated providers are injected only in tests.

`createRuntime({ stateDir, secrets: "memory" })` never opens the OS keychain.
It generates the store key in the process, keeps every credential namespace
(models, MCP, terminals, remote and sandbox runs, telemetry, integrations,
dependency registries) in memory for each profile, and starts GitHub Copilot
signed out; a Copilot sign-in is refused with `provider_secrets`. Secret
backends and a `retentionKey` you pass yourself are kept. The store key is gone
when the process exits, so the runtime marks the directory and both secrets
modes refuse to open it again without that key: use a new directory per run.
The default is `secrets: "os-keychain"`. When the keychain cannot be opened or
read, startup fails with the platform's cause and names this option.
A `connectMoguri({ stateDir, autoStart: false })` for a directory that no
service owns fails with `No Moguri service is running for <dir>` (code
`ENOENT`). [Build your own app on the SDK](standalone.md) is the contract for
third-party apps, and `examples/starter` in the package is a runnable one.

## Shared capability APIs

| Facade | Operations and boundaries |
| --- | --- |
| `profiles` | Root catalog/create/revisioned name-color update/explicit retry-stop/wait, shared global defaults/caps and `open(id)` returning a new immutable scoped client. No account/data copy or automatic selection. |
| `settings` / `prompt` | Get, revision-checked update/reset, effective prompt preview. Prompt edits require explicit risk acknowledgement; running turns retain their prompt digest. |
| `tools` | Scoped typed catalogue, exact Local user-job admission, public original-result pages, canonical state SQL reads and captured watch inspection. Discovery grants nothing; no model-owner or Env fallback. |
| `coordination` | Exact original-parent/root grant preview, actual sender messages, bounded public context/progress and explicitly owned child tasks/stop. Navigation nesting and read acknowledgement are not authority. |
| `workflows` | Lowercase review/security/performance/debug prompt admission under the existing session controls, with optional exact draft consumption. |
| `memory` | Opt-in index, lexical-vector search, import/symbol graph, explicit project-style facts. Context injection has a separate opt-in. |
| `capabilities` | Import disabled standard skills/plugins, inspect source, toggle with revision, propose, review and decide against an exact SHA-256. |
| `mcp` | Paged tool discovery, non-secret auth status, explicit OAuth begin/status/cancel/clear/registered-client setup, user-only keychain credentials, exact approval-bound call and retained result pages. |
| `subagents` | Explicit opt-in, depth-one tool-less child using the inherited selected model policy and approved parent context. Every role charges its real owner. |
| `voice` | Local status, explicit licensed download, record/transcribe, stop/finalize, bounded session-owned transcript reading and revision-safe draft insertion. |
| `jobs` | Wait or explicitly cancel. A wait timeout/disconnection does not cancel or retry the service's job. |
| `sandbox` | Truthful readiness/configuration diagnostics. Configuration is not proof of a qualified SendBox transport. |
| `issues` | Local feature/bug/misc board, create/update/move/archive, revision-checked phases and read-only linked-PR refresh. |
| `kanban` | One special project chat, shared source/visibility preferences, paged local/GitHub work, one actual-user delegated Local task to its PR, retained read/wait/cancel and exact settled-task inspection. |
| `prices` | Originating-provider API-equivalent references, exact model/name matches and explicit official public refresh; no inference, authentication, historical repricing or billed-cost claim. |
| `cache` | Local plan inspection, explicit metadata-sharing consent, integrity-verified archive preparation and script-free managed install. |
| `linear` | Optional team-scoped read-only page import, status and user-only OS-keychain credential setup. |
| `sessions` | Revisioned controls/modelOptions, local context preview, rename/mode/pin/unread/group/attach/delete, explicit side/agent children and work-item/verified-PR context. Side sessions cannot acquire write authority. `stop(sessionId)` requests cancellation of the running turn; the turn then finishes with outcome `stopped`. |
| `projects` | Configuration, ordered folders/color, atomic reorder, relocation/removal, scoped Git/source reads, reviewed MCP imports and explicit default-file publication. |
| `prompts` / `DraftEditor` | Copy queued/sent text, revisioned editing and explicit held release. `send("queue", true)` returns the admitted queue ID without starting work. |
| `commands` | Service-owned slash intake through `submit`; archived `restore` preserves its saved draft. `read/claim/choose/complete` bind original input, root and private client ownership. `attach` supplies real UI handlers; `detachAll` awaits teardown without replay. |
| `plans` | Digest-checked Local/Remote plan read/save and independent snapshots. Remote writes require the reviewed binding and an owned no-model operation; actual saves/info/exact-stop expose partial/recovery outcomes without replay. |
| `artifacts` | Typed text documents owned by the session that saved them (deleted with it) or by a project/profile, exact source preview/promotion, revisions, optimistic edits/archive/delete and reviewed project retain/export/delete. No automatic instruction or memory promotion. |
| `candidates` | Model-free Local preview/stage/read/wait and separately reviewed apply/reject/stop; optional one-call fixed-model generation has its own cost/source review, actual draft ledger/provenance and retained wait/stop. Neither generation nor staging approves application or Git publication. |
| `roleSequences` | Read exact independently retained role intent, original input and one selected raw role input/result; never start a model, grant acceptance or resume partial work. |
| `compound` | Exact selected-Env source/cost preview/start/read, actual-user stage/test review/deny and exact stop. Local roles remain root-less; non-Local roles retain their actual rooted peer/native parent and zero model tools. Runtime/physical qualification still gates admission. `lineageDraft` is an unpersisted source claim, never provider inspection, quality or permission. Source application stays separate in `candidates`. |
| `winddown` | Canonical readiness and independent selected-boundary finishing holds/input/results/stop. Separate accepted-source/new-branch Git review preserves the original Local or SSH root; native-model work discloses its separately accepted original Local-Git boundary. Exact effect inspection/acknowledgement never completes or replays a partial job. All roles share one ledger; summaries grant no source/Git authority or ordinary continuation. |
| `decisions` | Exact request/model/rubric/raw evidence, actual Local or original SSH/native parent transport, all-role accounting and one-shot stop. No public evaluate, paid retry, answer or approval endpoint. Only separate explicit delegation can use the real decision-provider actor. |
| `questions` | Exact owning-turn/revision-bound actual user answers, choice/freeform validation, optional atomic saved-draft consumption, atomic batch answers and saved unsent batch answers. Question routing never grants tool/Git authority. |
| `budgets` | Cumulative owning-session/profile status, revision-bound hard policy, UTC-filtered/paged role/model/turn dashboard, planned non-call holds, captured rates and retained calls/stream observations. Filters never change admission; unknown usage remains held. |
| `telemetry` | Independently retained, sanitized tool/MCP outcomes with scoped UTC filters and a known-result failure rate; current-profile key-backed ciphertext sizes, never physical/freed disk usage. |
| `activity` | Exact session-scoped operation metadata and lazy original arguments/results; public response copy and original owning-turn information. No private reasoning, terminal buffers or recovery from a deleted source. |
| `agentTerminals` | Original agent `run_command` requests/results and bounded UTF-8 output/tails. No private User/Global console access, stdin, new execution or implicit persistent shell. |
| `repositories` | Explicit actual-root preview/refresh/state/revision-bound clear, with displayed GitHub access and immutable future model/tool attribution. No automatic lookup, backfill or permission grant. |
| `compactions` | Source/model-bound reviewed generation/apply/restore, `compact()` for `/compact`, and default-on smart compaction (`settings.compaction`) through the same worker/ledger. Originals/images remain retained; no history deletion or answer/permission promotion. |
| `routing` | Actual mode/capability/profile readiness, revision-bound policy and original classifier/role/selected-response history. Explicit Single/Compound stays separate. Finite automatic work requires complete selected-boundary holds/finishing; unsupported image/effort/model combinations stay blocked. |
| `workspaces` | Explicit Local create/discover/inspect/bind/remove/reconcile/wait and session-bound Git/files reads. Owned directory identity is not a process-containment claim. |
| `terminal` | Exact Local/pinned-SSH PTY open/read/resize/input/close, one independent Local `openGlobal(root)` per profile, disclosed `defaultRoot()`, terminal/owner reconciliation and explicit inspection acknowledgements. Captured env/peer/root survives restart; input/resize bypass durable receipts. |
| `slash` / `slashCommands` | One browser-safe low-level dispatcher/catalogue. Frontend text uses `commands.submit`, not eager `slash` dispatch. `commands.control(sessionId, name, argument)` queues one session control (`model`, `effort`, `ultracode`, `context-window`, `model-settings`, `kupo-mode`, `env`, `autonomy`, `budget`) as its exact single-line slash command without touching the draft, so clients can change controls during a turn. Results are typed session/native-panel/copy/text actions, not client-owned domain state. |
| `suggestions` | Local scoped preview, exact source digest and explicit generation consent. Analysis uses a normal cancellable/accounted metachat turn. |
| `metachat` / `configuration` | Explicit settings chat, non-secret exact proposals, review and human risk/base-bound apply/reject. No model application or automatic enablement. |
| `attention` | Shared Inbox list/read/delete; questions/approvals remain unresolved until an actual answer/decision, and deleting a notification never deletes its session. |
| `models` | Profile-owned `catalogue()`, `setProviderEnabled`, `setEnabled`, `setOfferingEnabled`, `providerChoices()` and `selectSource` (the preferred source, D125), plus explicit refresh, informational `evidence(modelId)`, always-visible Kupo and resource-bound endpoint keys. Selection and admission use only enabled, available offerings; disabled inventory remains inspectable. No sign-in, inference, host scan, automatic evidence read or substitution. |
| `attachments` | Explicit local text/images, exact folder/reference/session previews and confirmation, private snapshot reads. Unsupported models preserve context rather than silently dropping images. |
| `remote` | Explicit pinned-target probe/status, resource-bound endpoint keys and existing-run reconciliation/inspection acknowledgement. No provisioning, key forwarding, Local fallback or side-effect replay. |

### Native snapshot retries and transport checkpoint review

Protocol86 adds `settings.values.interactions.nativeRetryRestaging`, factory
off. `sessions.retry` still admits only the last exact retained failure;
enabled native retries restore its signed private snapshot and cannot capture
new live-source bytes, change Env/model/profile, replay effects or refund
unknown calls.

`winddown.sourcePreview(id, paths)` reads complete exact SSH source: at most
20 distinct paths, each up to 4,096 characters, subject to the actual host's
filesystem limits and the complete 128-KiB source/Git review bound. It never
uses the shorter artifact-ID bound for file paths or truncates a review.
`acceptSource(id, paths, revision, digest, true)` binds actual-user source
acceptance, not Git permission. `commitPreview`/`commit` use `remoteAccepted:true`
for that peer or exact `nativePublicationIds` for already separately accepted
native output. The former performs Git only on the captured peer; the latter
explicitly uses Local Git at the original source repository and requires current
Local policy. New branch, base, bytes/modes and message are separately reviewed.

`inspectCommit(id)` is read-only and returns exact current source/ref/receipt
review data. `reconcileCommit(id, revision, digest, true)` is separate actual-user
acknowledgement of an ended original writer, never an answer, approval, effect
replay or partial-to-success transition. `read(id).commitInspection` retains that
observation independently of the session. Unknown or changed source/ref/cleanup
cannot release its quarantine or erase its report.

CLI uses `winddown source-preview/source-accept`, `preview/commit`,
`inspect/reconcile`; acceptance/reconciliation require exact `--revision`,
`--digest` and `--confirm-review`, while Git requires `--confirm-git`.
The shared TUI commands are `/winddown source-preview ID PATHS_JSON`, the
returned `source-accept ... confirm-source` command, `commit-preview JSON` and
its exact Git command, then `inspect ID` and its `reconcile ... confirm-inspection`
command when partial. All surfaces use this SDK authority.
See the [retry/checkpoint contract](architecture/native-retry-checkpoints.md).

### Owned Local and Remote user consoles

`terminal.open(sessionId)` is an explicit user action, not an agent tool.
`terminal.defaultRoot()` discloses the canonical home directory without starting
a process. `terminal.openGlobal(root)` explicitly opens one profile-owned Local
console with actual null session/project fields. It does not create a fake chat,
inherit a repository or grant workspace access to a model. Concurrent opens
reuse the same exact live root/intent rather than creating another global PTY.
`terminal.open(sessionId, cols, rows, undefined, root)` supports a project-free
Local user console only when that root is explicitly supplied. A project-bound
console still uses the exact selected project/worktree, never an alternate root.

`terminal.read(id, offset, limit)` returns the exact Local or Remote binding, actual
attachment generation, bounded volatile data and base/next offsets. A missing
prefix or expired buffer is not reconstructed as a transcript.

```ts
const opened = await sdk.terminal.open(sessionId);
if (!opened.id) throw new Error("No terminal was admitted.");
const page = await sdk.terminal.read(opened.id);
console.log(page.terminal.status, page.terminal.binding?.root);
await sdk.terminal.reconcile(opened.id); // Inspect, never launch or resend.
```

`terminal.input(id, text, signal?)` splits bounded input without splitting a
surrogate pair, and checks cancellation/current `attachmentId` between chunks.
An error can mean some bytes arrived: inspect before typing again, never retry
the same input automatically. Neither input nor resize uses durable command
receipts. Reconciliation and input require the original profile/root identity;
policy can block new input in either captured env without preventing inspection
or exact close. Remote metadata never becomes a Local filesystem path or PID.

For Remote, explicitly configure/probe the installed worker and mapped project
before a new `terminal.open`. Probe metadata separates optional console helper
availability from core-agent readiness. The technical owner key is independent
of provider/MCP credentials. The actual SSH host chooses the default shell;
controller-side shell preferences are not substituted. No model is required.
`TerminalOwner.env === "Remote"` and `owner.remote` expose the immutable peer/
helper boundary; `preparing` can retain null paths/PID before remote resources.
Consumers must handle that state, not cast it to a prepared Local owner.
Existing recovered Remote input needs its current allowed peer/root and
authenticated attachment, not another core-agent probe. See the
[Remote lifecycle contract](architecture/remote-user-consoles.md).

`terminal.reconcileOwner(ownerId)` also inspects an empty pending owner.
`acknowledge(id, true)` and `acknowledgeOwner(ownerId, true)` require actual user
process inspection and do not prove historical cleanup or delete an unverified
capability. Owner acknowledgement cannot hide unconfirmed terminals.

`stopMoguriService(stateDir, { preserveTerminals: true })` requests an
authenticated **service-wide** restart detach; ordinary stop/default embedded
`runtime.close()` closes known groups across its loaded/recovered profiles.
An explicit embedded `runtime.close({ preserveTerminals: true })` also preserves
them. Ordinary stop does not wait for a Local owner whose broker process has
exited: its record stays unconfirmed for inspection and the service closes.
Failed private cleanup keeps the registry and writer lock, blocks new
work and permits an explicit cleanup retry. No saved PID is blindly signalled.
See [Local ownership, secret backend and cancellation](architecture/terminal-reattachment.md).

### Smart compaction and `/compact`

Automatic compaction is on by default. Read or change it through
`settings.values.compaction` (absent means `defaultCompactionSettings()`);
`automaticCompactionPolicy(values, isKupo)` and `compactionTrigger(policy,
window)` from the SDK root describe the exact policy the service applies.
Reset it with `sdk.settings.reset("compaction", revision)`.

```ts
// /compact: one explicit metered summary, applied only if complete and smaller.
const { id, preview } = await sdk.compactions.compact(sessionId);
// Kupo chats name a real model: sdk.compactions.compact(sessionId, { modelId })
```

Automatic and `/compact` entries carry their origin: `automatic.actor` is
`default-policy` or `user-policy` (with `automatic.scope: "session-model"` for
fixed-model chats), and `/compact` entries set `applyOnSuccess: true`.

### Build identity and `/about`

`SDK_BUILD` is `{ name: "@moguri-dev/sdk", version, commit }`: the exact
SemVer version and the full 40-character Git commit the package was built
from (`commit` is null when the build had no Git checkout; unbuilt sources
report version `source`). `formatBuild(build)` gives `0.32.1 (0123456789ab)`
and `aboutText(components, protocolVersion)` the block that `/about` and
`moguri about` print. The shared `/about` slash command returns
`{ kind: "client-view", name: "about", text }` with the SDK and protocol; the
desktop opens **Settings > About**, and the TUI prints the text after its own
build. See [D85](architecture/decisions.md#d85-every-merge-ships-a-stable-release).

### Built-in slash precedence

`builtinSlashClash(name)` returns the built-in command (shared or TUI-local)
that a skill name collides with, and `builtinClashNotice(skill, builtin)` the
user-facing rename notice. Gateway skills carry `shadowedBy`, the catalog from
`sdk.commands.list(sessionId)` returns such skills as `kind: "shadowed"`
entries that clients must not select, and `capabilities.importSkill` returns a
`notice` when the imported name clashes.

### Optional Stainless browser

Protocol 111 adds `sdk.stainless.status()`, `check()` and `open(sessionId, url)`,
plus `executeStainlessCommand(sdk, "status|check|open [URL]", sessionId?, fallbackUrl?)`
shared by `/stainless` and `moguri stainless`. Status reports `enabled`,
`availability` (`missing`/`invalid`/`found`), the detected installation, whether
the build is tested, the last in-memory check and `automation`
(`off`/`unavailable`/`needs_check`/`incompatible`/`ready`). The `playwright` tool
accepts `launch: { kind: "stainless", url }` and a `diagnostics` action. While
the integration is on, `chromium` launches also run in Stainless or fail before
launching when it is not ready, and results report `browser` (D61). See the
[Stainless contract](architecture/stainless.md).

### Reviewed context compaction

`sdk.compactions.state(sessionId)` returns actual retained history, active ID,
current source digest and labeled active/original conversation estimates.
Preview is free of inference:

```ts
const { preview } = await sdk.compactions.preview(sessionId, {
  keepRecentTurns: 2,
  modelId: actualAvailableModelId,
});
const requested = await sdk.compactions.generate(sessionId, preview, true);
// Inspect state after actual settlement, then read the exact proposal.
const { compaction, text } = await sdk.compactions.read(sessionId, requested.id!);
// Only after the actual user reviewed text and compaction.status is proposed:
await sdk.compactions.apply(sessionId, compaction.id, compaction.revision);
```

Generation owns one read-only control turn, not a fake user prompt or optional
subagent. It uses an actual selected model, at most 1,024 output tokens (or its
stricter model/budget bound), normal cancellation and all-role admission.
`sdk.compactions.stop(sessionId, compactionId)` targets only that exact running
operation; a stale request cannot stop newer solver work.
Synthetic kupo requires an explicit real compactor. Missing usage stays held;
tools, incomplete/expanding output and changed source/model/policy cannot be
applied. Text-only support rejects image history without dropping it.

Original encrypted history, complete recent turns and drafts remain retained.
The synthetic context-only summary has no usage anchor; it never replaces the
actual compactor report or ledger charges. Read/discard/restoration do not make
paid calls. Restore with the current state's `activeId` and `sourceDigest`:
`sdk.compactions.restore(sessionId, activeId, sourceDigest, true)`.
Restoring may exceed the working window; normal admission still fails closed.
See [the compaction contract](architecture/context-compaction.md).

### Explicit provider-declared metadata

`(await sdk.models.evidence(actualModelId)).evidence` returns a
`ModelEvidenceReport` for one currently available concrete Copilot API ID.
It copies only explicit `capabilities.family`, optional vendor/version, exact
provider/model/source field, observation time, digest and the limitations.
`status:"unknown"` and null claims mean the provider did not declare a family;
no name prefix, model alias or local endpoint is treated as lineage.

CLI `moguri models evidence MODEL_ID`, shared/native TUI
`/model-evidence [MODEL_ID]` and desktop **Model / Provider-declared model
metadata / Read Copilot model declarations** use this same read. Omitting the
slash argument requires the current fixed model; unset/kupo selection is an
explicit error. This never selects/configures a model or changes the draft.

The service uses current profile-scoped short-lived request access and an exact
HTTPS Copilot API root, with no redirect, alternate URL or ambient credential.
Reads are bounded to four concurrent requests, ten seconds, 256 KiB and 512
distinct model IDs. Invalid fields, credential echoes, stale account/model
bindings, logout and cancellation cannot return a successful old report.
Remote sessions disclose that this metadata read is on the local control plane,
not evidence about a different SSH account's model implementation.

Reports are not signed attestations, independent-family proof, cost/quality
measurements, user answers or permission. They add no model call, durable
evidence event, automatic cache, pool widening, compound mode or Autopilot.
Ordinary Copilot login/discovery/inference is unchanged. See
[the exact source/digest and qualification contract](architecture/model-evidence.md).

### Automatic Kupo

`sdk.routing.policy()` defaults to `workflow: "auto"`, enabled, with no explicit
classifier and an empty approved-ID list meaning all eligible configured models.
Selecting `KUPO_MODEL_ID` is still an explicit session action; saving/resetting
policy never starts inference or grants tool permissions. Existing explicit
Single/Compound policies survive upgrade.

`sdk.routing.capabilities(env?)` returns the service-owned declared capability
inventory without inference or extra provider inspection. General, reasoning,
tools, vision and long-context categories describe declared support, not
calibrated quality or billing; absent tool support is `null`. An optional env
filter does not change the service's dispatch authority.

The shared catalogue always includes **Kupo**, even with no eligible environment.
Zero eligible models blocks admission. One uses that model directly with no
classifier step; its retained plan has `basis: "only-model"` and null confidence.
With multiple models the bounded router selects an exact Single, Cascade or
eligible Critique binding based on the task and inventory. Critique needs a
current exact-model reviewed lineage claim; provider names cannot create it.

Set `kupo.decisionModelId` to choose the model that makes this decision, for
example a small hosted model or a local one; null returns the choice to Kupo
(protocol 137, [D115](architecture/decisions.md#d115-kupo-decides-through-moguri-decision-with-a-decision-model-the-user-can-choose)).
`sdk.routing.decisionModels()` returns the saved choice and every profile model
with its `location`, usable `environments`, a `reason` when it cannot decide and
a `warning` to show before saving a local model. After a turn,
`RoutingTurn.decision` holds the deciding model, measured `latencyMs` and
`warnings`; show each `warning.message` as it is. `/kupo decision` lists the
choices, `/kupo decision MODEL_ID` saves one and prints its warning, and
`/kupo decision auto` clears it.

Each response proposal and read-only review is recorded with actual role/model
usage. `routing.response_selected` points to the exact original result before
the normal worker may process its tools. Rejected responses never become
ordinary context or artifact sources. Selected responses preserve their actual
model actor in conversation, activity and artifact promotion, including after
restart. Manual approvals remain separate. Unknown usage, stale state, output
limits, failed receipts and cancellation halt continuation without paid replay.

Finite automatic budgets, images, synthetic tuning and Sandbox remain blocked.
See [the automatic response contract](architecture/automatic-kupo.md).

### Explicit Single routing

Use `defaultSingleKupoSettings()` to construct a disabled explicit Single policy.
Configure exact discovered model IDs
with `sdk.routing.configure(policy, observedSettingsRevision)`; the policy has
`workflow: "single"`, an actual `classifierModelId`, explicit
`approvedModelIds`, separate `allowHosted` data consent and a
`minimumConfidence` threshold. `ModelInfo.endpointBoundary` is derived from
validated configured URLs; network/unknown destinations require consent even
when their provider is named local. Loopback is the execution host's HTTP
boundary, not proof against forwarding by a configured proxy. Configured-model
inference rejects redirects. Copilot metadata retains the maintained model's
actual output bound rather than a fixture-only or invented value.
This is uncalibrated model advice, never an
actual user answer or permission.

Only after saving, explicitly select `modelId: KUPO_MODEL_ID` through normal
session controls, the picker or `/model kupo`. `/kupo status`,
`/kupo decision [MODEL_ID|auto]`, `/kupo set POLICY_JSON` and `/kupo history`
use the same shared dispatcher.
The session stays labeled `kupo`; `snapshot.routings`, `session.usage` and
`budgetEntries` retain actual roles/models, plans, outcomes and charges.
Classifier output never enters solver context. Invalid, stale, unreported or
over-limit classifier results pause without fallback or another paid attempt.

This policy uses the same Local/pinned-SSH worker and exact approvals. Finite
Local admission needs its separately qualified reserved wind-down policy;
images and per-model tuning remain unavailable. Restoring
`settings.reset("kupo", revision)` returns to automatic routing without
deleting retained accounting or provenance or starting inference. See the
[durable routing contract](architecture/routing.md).

In Guided mode `ask_user` may include a bounded offered-choice recommendation.
`UserQuestion.recommendation` contains the exact choice/reason and service-stamped
`model` actor/model/provider/step/call provenance. It is not `question.answer`.
Only an actual `questions.answer`/`answerDraft` user action resolves the wait,
and the user can select a different choice. Approval recommendations similarly
require exact-step `recommendationSource`; no old narration is substituted.
Advice comes from the original metered solver response, not another model
request. Retained documents label model advice separately from the user's
answer. No public command can supply a forged answer actor.

`sessions.create(projectId?, title?, overrides?)` resolves explicit controls
over `project.values.defaults`, `settings.startup.profile`,
`settings.startup.global` and factory values. `session.defaults` records sources
and observed revisions. Existing sessions do not inherit later changes. These
preferences do not weaken policy. Global preferences are intentionally shared;
profile/project/session values remain isolated.

Protocol/database 55 adds a last-selected fallback when no model default is
explicitly set. In **Settings / Startup defaults**, **Global default model**
chooses a fixed model/effort shared across profiles, the last explicitly selected
model/effort within each profile, or no selected model. Omitted `modelId` permits
the remembered fallback; `modelId: null` explicitly prevents it. Higher-priority
profile/project/session model settings still win, and existing chats are not
rewritten.

`sessions.selectModel(sessionId, modelId, revision?)` records an explicit choice
and clears the old working-window override. Since protocol 77 it preserves the
thinking preference, uses an exact/next-higher supported effort or the highest
supported effort if none is higher, and never changes the requested model.
Optional `controls.preferredThinkingEffort` retains the original effort only
when it differs from the actual `modelOptions.thinkingEffort`; switching back
to a supporting model restores it. Kupo and provider-controlled models keep
that informational preference without receiving a fixed-model override.
`sessions.modelOptions` records actual
effort changes; its optional fourth `true` also marks an explicit same-value
effort selection and replaces any retained preference. An explicit default or
`/model-settings reset` clears it. `sessions.configure` normally remembers model/effort deltas;
its fourth `false` performs configuration without recording a new selection.
Raw `session.configure` commands opt in with `rememberModelSelection: true`.
Window-only/autonomy/env changes, session creation and model/role calls do not
become selections.
Resetting tuning on a session with no selected model also preserves the
remembered choice; `sessions.selectModel(sessionId, null)` explicitly clears it.

`snapshot.lastModelSelection` contains the profile's model/effort pair and its
optional retained effort preference, never a provider payload.
The independent profile event survives source-session/project deletion and
restart. Startup provenance labels the fallback `last-used`. Working-window
settings are not copied from the source session; explicit model-option defaults
remain authoritative. An unavailable saved model/effort stays visible and
fails normal admission rather than substituting a provider or dropping context.

### Immutable profiles

```ts
const created = await sdk.profiles.create("Work", "#557799");
const profile = await sdk.profiles.wait(created.id!);
const work = await sdk.profiles.open(profile.id);
try {
  const chat = await work.sessions.create();
  console.log(work.profileId, chat.id);
} finally {
  work.disconnect();
}
```

The original `sdk` and every existing `DraftEditor` keep their original
destination. `profileId` is also non-writable at runtime. Clients switching
scope must flush old draft editors, preserve/block unsaved local forms and
owned dictation, then explicitly dispose the old client. Switching does not
stop service-owned work or move model context, artifacts, accounts or approval
authority.

`connectMoguri({profileId})` selects an explicit scope; omission means actual
Default. HTTP uses `X-Moguri-Profile`; WebSocket authentication carries the same
immutable identity. Unknown/unready profiles fail explicitly, never fall back.
The CLI/TUI accept `--profile ID`, overriding the explicit
`MOGURI_PROFILE_ID` launch environment. One-shot CLI commands do not mutate
another client's active selection.

Global environment policy and configured global caps remain authoritative
across profile switching, source deletion and restart. `profiles.defaults(values, revision)`
and `profiles.globalBudget(limitOrNull, revision, true)` use root revisions from
`profiles.list()`. Profile `settings.reset` preserves shared global preferences
and hard policies. Restore global preferences explicitly with an empty
`profiles.defaults({}, revision)` action. Global accounting invalidation
contains an opaque sequence, never foreign ledger rows or prompt content.
See the [profile contract](architecture/profiles.md).

Writable Remote turns serialize by captured pinned SSH peer plus canonical
workspace, including across profiles with different Local mappings. A
foreign failed-root quarantine survives unloaded-profile restart until the
actual owner explicitly resumes after inspection. Distinct SSH roots remain
independent; pending read-only changes are not acknowledged lease release.

`settings.localModels` contains explicit endpoint IDs/names/URLs/auth methods
and declared model limits. Metadata discovery lists only configured advertised
IDs. Use `models.setToken`/`clearToken` for bearer credentials; no token belongs
in settings. `provider.connections` keeps Copilot and local status independent;
each model/call has actual provider/API-model provenance.

`models.catalogue()` returns the actual profile's provider list plus one model
group per exact upstream `apiModelId`. It includes disabled and configured-but-
unready offerings; `snapshot.provider.models` is the authoritative selectable
set, plus the synthetic Kupo entry with its actual readiness.
`models.setProviderEnabled(providerId, enabled, expectedRevision?)`,
`models.setEnabled(apiModelId, enabled, expectedRevision?)`, and
`models.selectSource(apiModelId, concreteModelId, expectedRevision?)` use the
current profile settings revision when omitted. Concurrent edits fail rather
than overwrite another client.

Protocol 141 (D125) adds starred models. `settings.favoriteModels` holds up to
256 unique `ModelInfo.id` values, oldest first. One ID is one provider's
offering, so the same model from two providers is starred separately.
`models.setFavorite(modelId, favorite, expectedRevision?)` sends
`models.favorite.set`. Starring needs an ID the profile offers now
(`snapshot.provider.models` or any catalogue offering, also a disabled one);
unstarring a stale ID always works, and repeating a choice records nothing. A
star is a display preference: it never changes `permissionRevision`,
invalidates an approval or makes a model selectable.

`starredModelGroups(models, settings.favoriteModels, providerName?)` returns
`{ starred, groups }` for a picker. `groups` has one entry per provider in
first-seen order (`providerId`, `name`, `models`); a starred model is in
`starred` and stays in its provider group. Every list keeps the order of
`models`, so pass it a search result to keep the ranking. `providerName`
receives `(providerId, model)` and labels the group; without it the label is
the provider ID.

Protocol 141 (D125): every usable offering is its own selectable model, also
when two providers offer the same `apiModelId`. Each has its own `ModelInfo.id`
and `providerId`, and offerings of one upstream model are adjacent in
`snapshot.provider.models` with the preferred source first.
`models.selectSource` no longer gates selection. It sets the preferred source:
the provider used when something names the upstream model without a provider
(a default saved as an upstream ID, `/model UPSTREAM_ID`, and a Kupo pool for a
model its policy does not name). `catalogue().models[].sourceModelId` is the
effective preferred source: the stored choice while it is usable, else the
first usable offering in catalogue order, else null with a `diagnostic`. No
entry asks the user to choose a provider any more.
`models.setOfferingEnabled(modelId, enabled, expectedRevision?)` turns one
provider's offering off or on (`models.model.set` with `modelId`, stored in
`modelPreferences.disabledOfferings`, shown as `offerings[].disabled`); the
model stays selectable from its other providers. `models.providerChoices()`
returns, for each model that two or more enabled providers offer,
`{ apiModelId, name, preferredModelId, offerings: [{ modelId, providerId,
providerName, preferred }] }`. Store `modelId` wherever a setting names a
model: session controls, defaults and Kupo's `approvedModelIds`,
`classifierModelId`, `decisionModelId` and Compound route roles. Kupo runs
exactly the offerings its policy names and never replaces one by another
provider's; a model the policy does not name counts once, as its preferred
source. Slash: `/models offering MODEL_ID enable|disable` and
`/models source API_ID MODEL_ID`.

Disabled models, providers and offerings fail raw session selection and every
new model admission, not only `/model`. Disabling preserves credentials, source
choices, current session/default IDs, original results and ledger charges.
Reenabling Copilot explicitly refreshes its configured metadata; a refresh
failure reports that the preference was saved without claiming connection or
inference. Local/SSH changes reuse their exact configured endpoint flags.
`settings.modelPreferences` and protocol-70 migration metadata persist this
contract without rewriting old history. See
[provider/model availability](architecture/model-controls.md#provider-and-model-availability).

`settings.remote` holds a non-secret explicit SSH target, pinned public host key,
selected local identity path, private remote state directory, installed worker
argv, scoped-Copilot grant and remote-local endpoints. Projects separately set
`remotePath`. `remote.probe()` verifies the actual worker digest/runtime;
`remote.status()` reports current qualification. Model IDs carry their eligible
environments. `sessions.env()` preserves an eligible selection and clears an
incompatible model/options, never substitutes another provider.

`snapshot.executions` records owned run/target/root, cancellation, cursor and
actual/unconfirmed cleanup. `remote.reconcile(id)` reads existing receipts and
late accounting without replay. `remote.acknowledge(id, true)` records actual
user inspection, not proof of cleanup. Remote endpoint keys use
`remote.setToken`/`clearToken`, distinct from host-local keys. The installed
`moguri worker --stdio` entrypoint exposes the versioned SSH bridge; it never
starts a second local service. See the [transport contract](architecture/execution-transports.md)
for still-unqualified side-panel/extension capabilities.

`workspaces.files(sessionId, path)`, `workspaces.file(sessionId, path)`,
`workspaces.git(sessionId)` and `plans.read(sessionId)` resolve Remote sessions
through that pinned SSH worker and the project's explicit `remotePath`, not
through any Local path. Protected/denied paths, file bounds and Git filter/hook
suppression apply on the execution host. Target, root, env or policy changes
invalidate pending results; disconnects are errors, not empty views or fallback.
These are explicit user views, not implicit attachments or model context.
Remote `/plan` returns text in CLI/TUI, never a Local file-opener action.
Remote plan writes use the same owned worker without a model request.
Pass the exact reviewed binding as the fourth argument:

```ts
const plan = await sdk.plans.read(sessionId);
const saved = await sdk.plans.save(sessionId, editedText, plan.digest, plan.bindingDigest);
const retained = await sdk.artifacts.read(saved.id!);
```

`plans.saves(sessionId)`, `saveInfo(sessionId, saveId)` and
`stopSave(sessionId, saveId)` inspect/control actual operations. A thrown
partial error can mean bytes already changed; inspect before a new explicit
save. A repeated original command never replays its recorded intent after
restart. Local callers retain the three-argument form. See
[Remote plan saves](architecture/remote-plan-saves.md).

`attachments.file`/`image` capture selected content. `folderPreview`,
`githubPreview` and `sessionPreview` return exact source/size/exclusion/digest
data; the matching `folder`/`github`/`session` method needs the reviewed digest
and literal user confirmation. `attachments.read` checks the destination
session's grant before returning text or private image bytes. Source changes
require new preview; source-session deletion does not erase an independently
approved destination snapshot.

Use `sdk.command` for project/session creation, draft/queue changes, controls,
human approvals, archive/resume and allowed-env policy. These are the same
validated commands used by both clients.

### Project-free chats and reviewed configuration

`sessions.create()` or `sessions.create(null)` creates a real project-free chat.
Raw `session.create` also permits an omitted/null `projectId`. Protocol 72
captures `Session.homeRoot` (canonical path/device/inode) for ordinary Local
chats, matching their private console default without creating a project.
`sessions.home(sessionId, expectedRevision?)` explicitly binds a legacy chat
once; the SDK prepares legacy Home on explicit file/catalogue/MCP use. Reopening,
changing defaults or navigating never moves the binding. Files and commands
use existing scoped executors and approval policy, not another checkout or a
state-directory fallback. Private role owners and non-Local transports do not
adopt controller Home.

`workspaces.home(sessionId)` reads the captured binding and current independently
retained writers; `Snapshot.chatWriters` retains original profile/session/turn,
root, revision, background jobs and actual active/settled/unconfirmed/acknowledged
states. `workspaces.acknowledgeHomeWriter(sessionId, writerId, expectedRevision,
true)` is an actual-user inspection action for that exact original Home.
Acknowledgement is risk acceptance, not process cleanup, a tool grant or queue
resumption. Unknown ownership survives source deletion and unloaded-profile
recovery. Model-only chats stay parallel; actual overlapping writes serialize.

`workspaces.files/file`, `tools.catalog/execute`, `agentTerminals.list/read`
and shared `/home` work across SDK/CLI/TUI/desktop. Commands start fresh PTYs
in Home, never private User-console state. Browser control still needs its
actual attached native host/user toggle and normal exact tool approval.
Explicitly targeted `gh --repo owner/repo` or `git -C /selected/checkout` commands
can perform repository work; native project pickers/publication, repository
memory and project-file capture still require real project ownership.
No account/login or project association is inferred. Home-dependent MCP grants
bind the new exact directory identity and require fresh review rather than
reusing an older null-root resource grant. Explicit automatic approval remains
separate from hard denials, read-only modes, allowed environments and budgets.

Protocol 105 adds chat repository binding (`docs/architecture/chat-repository-binding.md`).
`Session.repositoryProposal` (`{ root, turnId, observedAt, status: "pending" | "dismissed" }`)
records a Git repository nested below Home that this chat tree actually wrote
into. The pure helper `sessionRepositoryProposal(session, snapshot)` returns
`{ root, project, confirm }` only for a pending proposal; `project` is the
existing project at that exact path or `null`, and `confirm` is
`settings.values.interactions.confirmRepositoryImport !== false`.
`sessions.importRepository(sessionId, path, true, expectedRevision?)` imports the
exact proposed root (reusing a matching project) and moves the chat tree
atomically. `sessions.dismissRepository(sessionId, expectedRevision?)` records
"not now"; the same root is not proposed again. `sessions.bindProject(sessionId,
projectId, expectedRevision?)` explicitly moves a Home chat tree into any
existing project. All three require a settled root chat without a parent. The
service moves chats automatically when the project already exists, or when the
profile saved `interactions.confirmRepositoryImport: false`.

Protocol 137 lets a chat bootstrap a project
([D114](architecture/decisions.md#d114-a-chat-that-creates-a-repository-becomes-a-chat-of-that-project),
`docs/architecture/repository-creation.md`). When the user asks a chat for a new
repository, the agent calls the `create_repository` tool. Moguri always asks
first, and the approval states the owner, the name and the visibility. The
repository is private unless the user's own prompt says "public". Moguri then
sets up the local folder, adds it as a project and moves the chat under it when
the turn ends, whether the chat was free or under another project. The other
project is left as it is.

- `Session.repositoryCreation` is the chat's request: what was approved, its
  `status` and `step`, and exactly what exists (`repository`, `prepared`,
  `projectId`).
- `sessionRepositoryCreation(session, snapshot)` returns `{ creation, project,
  facts, needsUser, canRetry }`, or `null` when there is nothing to show.
  `facts` are four plain lines: GitHub, folder, project, chat.
- `sessions.retryRepositoryCreation(sessionId)` runs only the steps that are
  still missing. It never creates a second repository.
- `sessions.dismissRepositoryCreation(sessionId)` closes a stopped request.
  Nothing that exists is deleted.
- `isRepositoryCreationCall(call)` tells a client that a pending approval is
  this tool, from Moguri's own loop or from an agent harness.
- The transcript gets a notice message, "Moved to project NAME.", so a client
  needs no code to show the move. The chat keeps its ID, history, attachments,
  queue, draft and usage.

```ts
const shown = sessionRepositoryCreation(session, snapshot);
if (shown?.needsUser) {
  // Show shown.facts and shown.creation.diagnostic, then let the user choose.
  if (shown.canRetry) await sdk.sessions.retryRepositoryCreation(session.id);
  else await sdk.sessions.dismissRepositoryCreation(session.id);
}
```

```ts
const general = await sdk.sessions.create(null);
const { preview } = await sdk.suggestions.preview(general.id!);
// Present preview.scope, sources and digest. No inference has occurred.
// After explicit source consent and selection of a model:
const analysis = await sdk.suggestions.generate(general.id!, preview.digest, false, true);
const settingsChat = await sdk.metachat.create(null, general.id, "Discuss Moguri settings.");
```

Project-free previews exclude project chats by default. Passing `allProjects:
true` requires an explicitly project-free source and matching reviewed digest;
generation does not silently widen scope. Metachat can read non-secret config
or create proposals through `moguri_config`, never apply, authenticate or grant
permissions. Optional ordinary evolution still starts off.

`configuration.propose(sessionId, spec)` creates a user-authored proposal;
model-created ones retain `actor: model`. Specs identify `global`, `project`,
`policy`, `repo-instructions` or `skill`, section/value/reason and optional
verified evidence IDs. `configuration.review(id)` returns the exact before/
after value and warning. Only after actual human review/risk acknowledgement,
call `configuration.decide(id, true, reviewed.proposal.contentDigest, true)`.
Reject with `false`. Status, base revision/digest and target validity are
rechecked at apply. Skills install disabled; repo writes are local and report
partial effects if their durable decision fails. Proposals survive origin-session
deletion in their independent target compartment.

`attention.list({query?, type?, state?})` returns the actual profile's visible
Inbox notifications using the shared `filterInboxAttention` selector. Queries
are case-insensitive, NFKC-normalized, at most 200 characters and require every
whitespace-separated term to match. Types include `"question"`, `"failed"` and
`"script-review"`; state is `"all"`, `"read"`, `"unread"` or `"snoozed"`, and
every state but the last leaves snoozed entries out. Search resolves
the notification's original public source, never an unrelated latest message.
Filtering neither reads nor resolves items and desktop filter state resets
across profiles. CLI: `inbox list --filters JSON`; TUI: `/inbox list JSON`.
`attention.acknowledge(ids)` marks shared items read; it never answers/approves.
`attention.delete(ids)` atomically removes the exact notifications from Inbox,
not their sessions, questions, approvals or budgets. An inactive deletion
witness prevents replay; session deletion removes its notifications and witnesses.
Stale/foreign/deleted IDs fail without removing a valid prefix.

Protocol 139 (D122) adds triage:

| API | Meaning |
| --- | --- |
| `attention.unacknowledge(ids)` | Back to unread. Nothing is reopened or asked again. |
| `attention.snooze(ids, until)` | Hide until an ISO time at most a year ahead, or until `unsnooze` when `until` is null. The entry returns unread. |
| `attention.unsnooze(ids)` | Bring it back now, unread. Marking it read also ends the snooze. |
| `attentionSnoozeChoices(now?)` | The offered times: 1, 6 and 20 hours, next Monday at 9:00 local time, indefinitely. |
| `inboxAttention`, `snoozedAttention`, `attentionSnoozed`, `nextAttentionWake` | Visible and snoozed entries at a given time, and when to redraw. No event marks the end of a snooze. |
| `attentionTriage(entry, snapshot)`, `compareAttentionTriage(snapshot)` | What an entry asks for (`question`, `approval`, `possible-question`, `failure`, `pr-ready`, `review`, `update`) and the order to skim in. |

Only pending entries can be snoozed or marked unread; a settled one fails with
`attention_settled`. The `pr-ready` reason reports a session's pull request once
GitHub calls it mergeable with clean checks, one entry per head commit, in
`Attention.pullRequest`. It approves and merges nothing. The `review-run` reason
(protocol 147, D132) reports an ended review in `Attention.review`, and
`reviewAttentionText` words it. `possible-question`
comes from the reply's wording and is never a recorded question.
Slash commands: `/inbox read|unread|unsnooze|delete ID` and
`/inbox snooze ID 1h|6h|20h|next-week|indefinitely|ISO_TIME`.

Preferences are `settings.values.notifications`: `inApp: true`, `os: false`,
`previewContent: false` by default. Native OS delivery/navigation is an Electron
binding of service events, not a second notification state store.

Root application configuration is separate from profile settings:
`application.status()` returns the current root `configuration`;
`application.configure({menuBar: false}, observedRevision)` saves only that leaf.
Competing profiles share one revision and do not copy native preferences into
their own configuration.

Protocol 96 also exposes the default-on root preference
`configuration.values.keepServiceOnWindowClose`.
`application.configure({keepServiceOnWindowClose: false}, observedRevision)`
opts out without changing other preferences. It governs desktop window close,
not explicit Quit, tool permissions, held queues or model budgets. Legacy
application flags retain their values through the genuine-95 migration.

### Settings file and main instructions (D102, protocol 134)

The installed service mirrors all settings to `~/.moguri/settings.json` and
restores them from there on a clean install. To move to a new computer, copy
that file to `~/.moguri/` before the first start, or import it later:

```ts
const { preview } = await sdk.application.settingsFile.preview("/path/moguri-settings.json");
await sdk.application.settingsFile.import(preview.digest, true, "/path/moguri-settings.json");
const { settings } = await sdk.application.settingsFile.status(); // path, diagnostic, previousPath, restoration
const { export: file } = await sdk.application.settingsFile.export(); // filename, text, digest
```

Leave out the path to use `~/.moguri/settings.json`. `preview` lists the
profiles and anything this version can't read. An import replaces the settings
of every profile in the file and leaves other profiles alone.
`restoration.attention` says what to redo by hand, and
`restoration.pendingProjects` holds projects whose folder isn't here yet. The
file never contains keys or sign-ins. MCP arguments and commands are saved as
typed, so keep secrets out of them.

`application.configure({ instructionsSource: { repository, ref?, path? } },
revision)` makes `~/.moguri/AGENTS.md` follow a file in a Git repository; `null`
stops and keeps the copy. `application.instructions.status()` returns `state`
(`off`, `syncing`, `current`, `offline`, `missing`), the last synced commit and a
diagnostic. `application.instructions.sync()` checks now and rejects when the
repository can't be read; the local copy stays in use.

TUI and CLI: `/runtime settings-file`, `settings-preview [PATH]`,
`settings-import DIGEST confirm-replace [PATH]`, `instructions`,
`instructions-from URL [REF|-] [PATH]`, `instructions-sync`, `instructions-off`.

Node `ensureConnection` and `connectMoguri` accept an optional
`confirmUpgrade(review)` callback. Discovery validates private loopback metadata
and authenticated health before classifying a responsive older service as
`ServiceProtocolMismatch`, rather than calling every version mismatch corrupt.
The review exposes only root/PID/protocol/fingerprint facts, not its connection
token. A true result allows one exact fingerprint-rechecked authenticated
terminal-preserving restart; a false result raises `ServiceUpgradeCancelled`
without stopping anything. Newer/unverified owners are never offered as an
automatic downgrade/restart. Without a callback, callers receive the actionable
mismatch and may choose an explicit lifecycle operation themselves.
`autoStart: false` stays strict and never invokes upgrade/launch effects.

`restartMoguriService({stateDir, expectedConnection?, runtime?, servicePath?})`
performs an explicit service-wide terminal-preserving restart and returns the
new authenticated ready `Connection`. It captures one root for the whole
operation and verifies the selected service entrypoint/executable **before**
requesting shutdown. Missing/incomplete installations cannot first interrupt a
healthy service. Omit runtime/path overrides to use this SDK's actual installed
layout and current Node executable; no development checkout, different app or
ambient Node is substituted. Ordinary `stopMoguriService` remains separate and
does not launch a replacement.

Cold auto-start waits up to 60 seconds for matching authenticated health rather
than timing out after ten seconds during encrypted-history recovery. A process
that exits without another retained writer reports its exit code/signal and
exact private log path promptly. Competing launch clients may still connect only
to the verified owner; a writer-lock file alone is not authentication. A deadline
leaves the original initializing owner and all state intact, with no automatic
retry, force-stop or replacement. Health reporting stopping/unconfirmed lifecycle
work is not accepted as ready. Lost lifecycle acknowledgement may mean the
original owner is already stopping; it never authorizes another launch.

An unconfirmed readiness deadline now raises Node
`ServiceStartupUnconfirmed`, whose `.review` getter returns an independent
`ServiceStartupReview` copy. The original canonical root/device/inode, private
writer-file fingerprint, PID and available connection fingerprint are captured
before health inspection, not rediscovered as a new owner after failure.
After an explicit user reconnect, `ensureConnection({startupReview: review})`
retries only that captured owner and still requires a matching protocol. It
cannot launch a process, create another root or choose a different installation.
`reviewServiceStartup(stateDir)` is read-only inspection;
`waitForStartupService(review, {signal?})` authenticates that original owner
without the caller-version gate for explicit lifecycle handling. These helpers
do not approve a restart. `ensureConnection` also accepts `signal`; cancellation
ends this caller's wait without stopping the shared service or replaying work.

### Profile-owned metadata-only OTLP export

Protocol 97 adds `sdk.telemetry.export.status()`,
`review({enabled, endpoint, samplingRatio})`, and `apply(originalReview)`.
The Node service owns one bounded sender per enabled loaded profile. Root and
React entrypoints expose only browser-safe DTOs/API calls; official OTLP codecs
load lazily in the service, never in ordinary Node SDK discovery.

Review is offline and binds the actual immutable profile, configuration
revision, collector origin and metadata disclosure. Apply requires that exact
review; it does not select a model, grant tools or alter accounting. An absent
configuration is disabled. OTEL environment configuration and raw content
export are unsupported. Service-owned health counters do not
become retained billing or backend-delivery receipts.

```ts
const reviewed = await sdk.telemetry.export.review({
  enabled: true, endpoint: "http://127.0.0.1:4318", samplingRatio: 1,
});
// Present the exact review and privacy disclosure to the actual user first.
await sdk.telemetry.export.apply(reviewed.review);
const health = await sdk.telemetry.export.status();
```

Protocol 112 adds optional `logs` and `headers` review input, and
`setCredential(endpoint, name, value)` / `removeCredential(endpoint, name)`.
Credential values go only to the profile's secret backend, bound to that origin
and header name; status reports `headers: [{ name, stored }]` and log counters,
never values.

Protocol 129 adds optional `genai` (OpenTelemetry GenAI attributes plus the
agento11y generation marker on model spans of public catalogue models),
`encoding: "json" | "protobuf"` and collector path prefixes such as
`https://gateway.example.test/otlp`. Any of them needs disclosure 3; reviews
report `genai`, `encoding` and `transport` (`otlp-http-json` or
`otlp-http-protobuf`).

The shared `executeOtlpCommand(sdk, argument)` parser implements CLI/TUI
`status`, `review INPUT_JSON`, `apply REVIEW_JSON confirm-reviewed` and
`credential remove ENDPOINT NAME`. It refuses `credential set`, because values
must come from a masked TUI input or piped CLI stdin, never a command line.
The [export contract](architecture/otlp-export.md) defines privacy, traces,
canonical gauge semantics, finite bounds and restart/no-backfill behavior.

`sdk.analytics.overview()` and `sdk.analytics.session(sessionId)` read the
service's in-memory [live session analytics](architecture/session-analytics.md):
lane events for running and recent sessions only. The service never persists
or exports them, and returns `null` for a session that is gone, archived or
quiet for longer than the window.

After accepting a same-connection, exact-profile HTTP snapshot, the client uses
its validated sequence as the event resume cursor. It does not replay the full
retained history from zero before authenticating. Events committed after that
snapshot, including the HTTP-to-WebSocket gap, remain delivered. A late ready
frame cannot roll back newer snapshot data or cursor progress. This avoids
large-history replay/backpressure consuming the unchanged ten-second event
negotiation window; it does not truncate service history or resend a mutation.
`ClientState.events` is the bounded live delivery window, not retained history;
use the authoritative snapshot/activity/source-result APIs for earlier state.
If negotiation still fails, its error retains the observed event close
diagnostic (authentication/protocol/profile or replay recovery), not arbitrary
server-supplied frame contents.

CLI, TUI and desktop builds import the actual `dist/sdk/node.mjs` rather than
inlining its location-sensitive runtime paths. Packed SDKs retain the same
explicit `dist/service.mjs`/`dist/runtime.mjs` layout. Private connection/lock
reads are bounded and inode-checked through no-follow handles. Stale-lock
reclamation is serialized by a private `service.lock.recovery` claim; a retained
unconfirmed claim is not deleted or replayed automatically. Each service that
claims the writer lock rotates a private `service.generation`; a launched
service carries the generation its client observed and exits without becoming
the owner once another service has held the lock since.

Explicit native Quit, and window close with the background opt-out, call `stopMoguriService(capturedStateDir,
{expectedConnection: capturedConnection})`, not a freshly inferred default root.
The private registry fingerprint and authenticated PID/protocol must still match
that captured owner before sending the existing ordinary-stop lifecycle request.
A missing registry is considered already stopped only with no writer lock or
recovery claim and a refused captured endpoint. Without a captured owner,
stopping a never-started/already-stopped root is idempotent only when all three
metadata paths are absent. A missing connection with a retained lock fails
explicitly; it is not permission to signal a PID, delete state or start another
writer. A rotated/new owner is never stopped implicitly.
Those stop paths wait for completed shutdown, not merely request acceptance.
With the default-on preference, accepted last-window close reads the actual
root configuration, verifies the original owner and quits Electron while the
service, agent work and user terminals continue. Unsaved-edit cancellation
does not begin shutdown or latch a later window close into the cancelled Quit
intent. Explicit terminal-preserving restart remains separate.
An established desktop's reconnect after an explicit same-root/store restart
authenticates the new current private connection without launch effects,
preserving its immutable profile and original store identity. Startup timeout
and cancelled-quit continuations keep their stricter captured-owner review.
The current authenticated operational owner, not an obsolete pre-restart
token, is used for a later ordinary Quit.

`application.storage.status()` and `application.storage.preview(path)` expose the
actual runtime authority and exact review. After actual all-profile review,
`application.storage.relocate(path, review.digest, true, optionalOriginalId)`
uses transient authenticated intake, retains intent and closes every writer.
It does not refresh/reconnect a profile after requesting that shutdown. Node
consumers can use `waitForStorageRelocation(actualLocatorDirectory, id, keyId)`;
the directory comes from actual storage status, not a guessed Home path.
`readDefaultStateLocation`, `readStateLocation` and `stateLocationDirectory`
are explicit Node exports. Source receipts, master-key identity, independent
retention grants, unknown budgets and original resource roots remain intact.
No original move ID can redispatch a copy, even after a missing receipt.
Embedded `createRuntime` consumers must explicitly configure `storage` authority
to enable a first move. Once a store records that authority, later views cannot
discard it or substitute another locator to open a stale copy.

`application.disk.status()` returns the optional virtual disk for new session
worktrees (`supported`, the `disk` record with `status` and `pressure`, live
`usage` and the number of worktrees on it).
`application.disk.configure(sizeGiB, expectedRevision)` creates or resizes it;
`configure(null, expectedRevision)` turns it off. Changes finish asynchronously:
read `status()` until `disk.status` is `ready` or `off`. Resizing refuses
running work on the disk and turning off refuses worktrees still on it. See
[virtual disk](architecture/virtual-disk.md).

`application.updates.status()`, `history()`, `read(id)`,
`check(automatic?, optionalOriginalCommandId)` and `cancel(id)` use root-owned
update state. Releases are public and always read anonymously; no credential is
sent. Protocol 130 removed the update token: a token saved by an earlier
version is deleted from the keychain when the service starts. Inspection and
staging do not execute downloaded code, with one exception: reading an
AppImage's version runs its own extractor, after its digest and signature
passed.

Protocol 137 adds what a client needs on Linux and for Homebrew
([D116](architecture/decisions.md#d116-linux-updates-an-appimage-replaces-itself-everything-else-gets-a-command)).
All of it is optional in the response:

- `status().update.package` is `macos`, `appimage`, `deb` or `directory`.
- `status().update.manual` is present while a newer version waits for the user:
  `version`, `method` (`homebrew`, `apt`, `replace` or `download`), `command`
  (null when there is only something to download), `reason` and
  `releaseNotesUrl`. Show the command and let the user run it. It is quoted
  already, so do not change it.
- `installable` is true only when Moguri can replace the app itself, so use
  `installPreview` and `install` only then.
- A verified `.deb` or read-only AppImage has a `ready` operation too. An
  unpacked folder downloads nothing: its operation is `completed` with
  `available` set to the version.
- An app that Homebrew installed updates itself like any other
  ([D117](architecture/decisions.md#d117-an-app-homebrew-installed-updates-itself)).
- `UpdateRelease.manifest` is a `LinuxUpdateManifest` for a Linux package.
  `version` and `arch` are on both kinds.
- An update whose new version did not start has `rolledBack: true`.

After actual human review, `application.updates.installPreview(id)` binds fresh
old/new tree digests and the canonical owned packaged destination/backup.
`install(id, review.digest, actualDesktopPid, true, session)` is a transient shutdown
request. For an AppImage it needs `session`, which is `desktopSession()` from
`@moguri-dev/sdk/node`: the display, language and folder variables the new
version opens with (`DESKTOP_SESSION_VARIABLES`), and no others. Without them it
fails with `update_install_session`. It is not a normal command followed by automatic reconnect. It waits up to
`UPDATE_INSTALL_REQUEST_TIMEOUT_MS` (10 minutes) because the service copies and
verifies the whole bundle first. If its reply never reaches the client, the
service cancels the unarmed installer and records the install as failed, so
later checks are not blocked. Its acknowledgement
identifies one private journal and immutable intent digest. Node
`waitForUpdateInstallArm(journal, id, intentDigest)` waits for the original
durable shutdown/arm acknowledgement before the native owner exits. It never
replaces a missing helper or retries filesystem effects. Root configuration,
update and store-relocation intents remain separate from per-profile settings
and session retention; a pending installation blocks store relocation.
On restart the service settles a retained installation from actual evidence
instead of leaving it pending forever: the reviewed destination running the
target (or a newer) version completes it, and an untouched running app with no
previous-app backup marks it failed so a new check is admitted. Only a live
helper, an unverifiable location or a replaced app with a retained backup stays
unconfirmed. A failed preparation never armed its helper, so it is failed, not
partial. Once an update is completed, failed or cancelled, the service deletes
its download, installer copy and previous app in the background on startup. The
previous app is therefore kept until the new version is confirmed running.
Source/embedded runtimes need explicit `updates` authority to check releases;
production derives the packaged installation root from the actual pinned Node
runtime, never a user-selected arbitrary application path. Updated bundles keep
macOS quarantine, so Gatekeeper still checks them, with the same flag Finder
sets on a moved app so macOS opens them in place. Apps installed another way, or
by an updater from before that flag, may still run from a random read-only App
Translocation mount. The service then reads the mount table to find the
original location and uses it as the installation root once that copy verifies
as the same Moguri version; otherwise it keeps the translocated root, logs why,
and an installed update asks the user to reopen Moguri from the reviewed
location.

`needsInputSound` and `completedSound` each default to
`{enabled: true, id: "default"}`; `soundWhileFocused` defaults true. Saved explicit
mute/focus choices remain unchanged. Attention audio covers actual unanswered
questions, pending approvals and failed/partial work, never a heuristic badge.
Sounds do not depend on the banner flag. `notifications.importSound(name, pcmWav,
optionalCommandId)`, `notifications.list()`, `notifications.sound(id)` and
`notifications.removeSound(id, observedContentDigest, true)` use immutable,
profile-owned encrypted snapshots. Imports require canonical mono 16-kHz PCM16
WAV up to ten seconds and at most 32 retained sounds. Removal rejects currently
selected resources, even when the corresponding alert is disabled. An original
import command cannot recreate removed audio after receipt loss. File loading
is explicit Node client delivery through `loadNotificationSoundFile(path)`;
the browser-safe SDK never gains arbitrary filesystem authority. No TUI/CLI
operation automatically plays audio.

Streaming desktop dictation uses
`voice.startCapture(sessionId, optionalOriginalId, { streaming: true })`,
ordered `voice.appendCapture(sessionId, id, token, sequence, pcmBytes)`,
`voice.readCapture(sessionId, id, token)` and
`voice.finishCapture(sessionId, id, token, finalSequence)`.
The original intake acknowledges frames without waiting for model startup;
read returns the current transcript/revision, and the final capability job
retains the acknowledged complete transcript. Duplicate/out-of-order frames,
late audio after revocation and incomplete flushes are rejected, never replayed.
`startCapture` resolves with the exact service lease acknowledgement, without
waiting for a full conversation snapshot. Observe its job through the shared
event stream or `jobs.wait`; no second capture queue or admission retry is used.
`DraftEditor.startDictation(start, end)` replaces only its original provisional
span, preserving surrounding typing and refusing foreign/overlapping changes.
An ordinary autosave does not delay this local span; pending input intake and
attachment capture are refused rather than arming a later recording.
Insertion never sends a prompt.

The retained batch API uses `voice.startCapture(sessionId, optionalOriginalId)`,
`voice.uploadCapture(sessionId, id, token, wavBytes)` and
`voice.cancelCapture(sessionId, id, token)`. These use transient authenticated
`/v1/voice` requests, not durable commands. The original profile/session/job and
one-use nonce stay bound through cancellation and disconnect. The maximum
normalized clip is 120 seconds / 3,840,044 bytes; malformed rates/channels,
noncanonical base64, duplicate upload and reused job identity are rejected.
Audio and upload nonces are never retained in events/receipts. Actual ASR jobs
and explicit transcript insertion still use existing shared APIs. Root exports
`encodeSpeechPcm`, `encodeSpeechWav`, `validateSpeechWav`, shortcut parsing/matching helpers and
typed preferences without importing native/provider runtime.

`await sdk.voice.transcript(sessionId, jobId)` returns the complete recognized
text from a completed local speech job owned by that exact session/profile.
It reads bounded result pages, including JSON escaping, without truncating them
or opening a microphone. Pending/cancelled/foreign-session results are rejected.
`voice.insert(sessionId, jobId, expectedDraftRevision)` remains a separate
explicit write and never submits a prompt.

`sessions.side(parentSessionId)` atomically opens an existing original side chat
or creates one with the parent's model, thinking/window, autonomy and budget,
capturing its real effective context. It remains permanently read-only.
Navigation attachment alone never grants another parent's context.

### Held prompts, modes and retained plans

```ts
import { DraftEditor } from "@moguri-dev/sdk";

const session = sdk.getState().snapshot?.sessions.find((item) => item.id === sessionId);
if (!session) throw new Error("Choose a session.");
const editor = new DraftEditor(sdk, session.id, session.draft);
try {
  editor.edit("Review the generated change.");
  const held = await editor.send("queue", true); // No model call, even when idle.
  console.log(held.id);
  editor.edit("/read-only");
  await editor.submit((expectedDraftRevision) =>
    sdk.commands.submit(sessionId, { client: "cli", expectedDraftRevision }));
} finally {
  editor.dispose();
}
const side = await sdk.sessions.spawn(sessionId, "side");
const plan = await sdk.plans.read(sessionId);
// A read-only session cannot save a plan or promote a question-only child.
// Actual UI results require a compatible commands.attach handler and acknowledgement.
```

`prompts.sendNow(sessionId, messageId)` steers a queued prompt into the live
solver turn, or runs it next when idle. `prompts.edit(sessionId, messageId,
text, attachments?)` saves a queued prompt; pass the complete attachment list,
using kept entries plus captures from `attachments.queued.file|document|image|
folder|github|session(sessionId, messageId, ...)`, which return `{ id,
attachment }` for the staged capture without touching the draft;
`attachments.queued.list(sessionId, messageId)` lists what's staged. Since
protocol 131 `queue.edit` and `queue.remove` conflict only when that prompt
changed after the client's `expectedRevision` (`Session.queueItemRevisions`,
`queueItemConflict`), so another prompt starting or being steered in while
the editor is open no longer fails the save; `queue.reorder` still needs the
exact `queueRevision`. See
[queued prompt editing](architecture/session-workspace.md#queued-prompt-editing-and-send-now).

`prompts.add(sessionId, text, { held?, client?, expectedRevision? })` (command
`queue.add { sessionId, expectedRevision, text, held?, client? }`, protocol 131)
queues a prompt or slash command directly at the exact `queueRevision` and
returns the new item's `id` as its receipt. It never reads or changes the
composer draft, so a saved draft never blocks it. It has no attachments. A
held item waits like a Cmd/Ctrl+Enter prompt; an unheld one goes through the
usual turn admission. `/stop`, `/approve` and `/yolo` act on the live chat and
are refused (`slash_delivery`); an incomplete slash command is refused
(`slash_input`). The TUI and the phone gateway use it.

Release a held prompt with `prompts.release(sessionId, messageId,
observedQueueRevision)` only after explicit user admission. A selected available
model, ready environment and policy are required then, not when holding text.
`/run ID` uses this same operation. Returning to agent mode is a safe-boundary
request; immediate restriction and model-declared tools are service-enforced.

`DraftEditor.submit(intake)` fences its original acknowledgement and buffers
later input. Only canonical queued-command draft provenance may merge an owned
delayed context capture; foreign draft edits still require explicit conflict
resolution. Submission, context capture and clipboard success are not inferred
from matching text. A lost acknowledgement never triggers a paid retry.

Ordinary `DraftEditor.send` exposes its captured local input through
`getState().pendingInput` while the composer is cleared and the original
request is awaiting acknowledgement. Desktop and TUI label it as Sending,
Holding, Steer or Interrupt, never as a committed message or model start.
It is not a durable event, model context, receipt or permission. Newer edits
remain independent; refusal or unknown acknowledgement restores the existing
draft/conflict recovery without automatically resending. Generic
`submit(intake)` does not turn a question answer or slash action into a
provisional ordinary message.

`DraftEditor.send("auto")` asks the service to choose ordinary Queue when idle
or Steer at the actual active solver's next safe boundary. It does not cancel
the current operation, answer a structured question or target a private control
turn. Held auto input and slash commands remain ordered queue intake. Only a
marked automatic live item can become the next turn if its owning solver
finishes before consuming it; stop/partial recovery never performs that transfer.

`sessions.create(projectId)` records factory-title provenance. Supplying a
title, including an old placeholder string, does not infer automatic naming.
The optional profile setting is `chatTitles: { enabled: true, modelId: null }`;
`null` means the qualified original-Env selection described in
[First-topic chat names](architecture/chat-titles.md). Saving settings does not
send inference. `sessions.titles(id)` reads actual optional `Snapshot.chatTitles`
records, including original source/request/result digests and rejected/partial
outcomes. The extra `title` role appears in shared all-role usage and budget
filters, never ordinary solver context or model-owned acceptance.

`sdk.getRequestTimings()` returns copies of the last 50 settled SDK request
observations: allowlisted operation, connection generation, HTTP status,
headers/body/total milliseconds and whether delivery completed. These are
client transport observations, not server CPU, inference, billing or readiness
proof. They retain no input, identifier, path, endpoint, credential, model name
or request/response payload and are not persisted. Desktop Insights and TUI
`/trace` expose the same diagnostics without issuing new model requests.
Current responses add optional numeric `response` spans: `serviceMs`,
`proxyBodyMs`, `proxyHeadersMs`, and each process's `LoopMs`/`WindowMs`.
Absent headers/samples are null, not zero. Loop maxima describe lag above
nominal 20-ms sampling in the reported window; they are not correlated CPU,
lock or network causes for that request. The copy retains no raw HTTP header.

`commands.attach(client, handlers, {canApply?, onError?})` returns
`{clientId, wake, dispose}`. Handlers receive the original SDK/session, execution,
input/result, private claim and AbortSignal. They return an explicit completed,
cancelled, failed or partial outcome after actual application. A set-state
callback or printed unavailable action is not successful native UI delivery.
`commands.choose(clientId, claim, choice)` atomically binds an actual original
queued continuation choice and its admission; it never consumes a newer draft.
Only cancelled, non-mutating continuation reviews may request `restoreInput`,
and restoration requires an unchanged empty original composer. UI instances
should await their attachment disposal, or `commands.detachAll()`, before
closing their test/runtime resources. Service-capable commands do not depend on
these clients remaining connected.

Project settings use `projects.configuration` and
`projects.configure(projectId, settings, observedRevision)`.
`projects.add(absolutePath)` registers an existing canonical directory.
`projects.clone(repositoryUrl, newAbsolutePath, true)` returns an independently
retained `project.clone` capability job, not a completed project. Wait with
`jobs.wait(id)` and inspect its actual status before using
`job.projectClone.projectId`. Successful project registration and `job.finished`
commit atomically. The intent retains canonical destination/parent identity,
containing-root leases and original command ID/digest. Cancel, restart or a lost
receipt never repeats the original Git operation or deletes partial files.
Cloning does not run hooks/checkout filters/submodules, initiate personal login
or start inference. Existing destinations and embedded URL credentials fail
before effects.

`projects.sources` returns the actual instruction/MCP source and `mcpDigest`;
`projects.importMcp(projectId, observedRevision, true, reviewedDigest)` rejects
file changes after review and installs supported entries disabled.
Project MCP auth/token operations must include their bound session ID.
`projects.initialize` is an explicitly confirmed non-protected-branch push job,
not an implicit effect of reading settings. Inspect its terminal result:
partial or cancelled publication is not success.

Artifacts are independently encrypted in project/profile scope.
`plans.save`/`capture` retain a plan snapshot with unknown file authorship.
Deleting a session permanently deletes every artifact that session saved, with
all revisions and stored text: manual and promoted notes, plan saves and
retained question answers. `plans.artifact` and `artifacts.read` then reject
those IDs. See [Artifacts of a deleted session](#artifacts-of-a-deleted-session).
Source-session deletion requires confirmation and an observed session revision.
Project removal refuses retained managed worktrees; remove them explicitly first.
It requires a reviewed artifact choice before forgetting project content/derived indexes and project
MCP credentials, never source files, external PRs or shared caches/models.
Archived retention is opt-in `settings.values.retention`; `retention.run`
honors that policy. With `retention.deleteArchived` on, an archived session
older than `retention.afterDays` is deleted without a prompt, and its saved
artifacts are deleted with it, the same as a manual deletion. A client that
shows this setting must say so. Production retention uses the explicit OS-keychain backend;
generated embedders/tests may inject a 32-byte `retentionKey`, never hardcode a
real key or silently derive one from a path.

### Independent artifacts

```ts
const created = await sdk.artifacts.create(null, {
  projectId, kind: "decision", name: "Generated decision", text: "Explicit text.",
});
await sdk.artifacts.update(created.id!, { text: "Explicit revised text." }, 0);
const old = await sdk.artifacts.read(created.id!, 0);
const revisions = await sdk.artifacts.history(created.id!, 0, 20);
const source = await sdk.artifacts.source(sessionId, "message", messageId);
const answer = await sdk.artifacts.promote(sessionId, {
  sourceKind: "message", sourceId: messageId, kind: "answer",
  name: "Reviewed answer", expectedDigest: source.preview.digest,
});
const exported = await sdk.artifacts.export(answer.id!);
```

`create(sessionIdOrNull, document)` uses that session's explicit scope, or the
supplied project/profile scope with no invented conversation/filesystem root.
Promotion copies the exact canonical completed user/model message or terminal
tool result, preserving its real actor, source event, digest and outcome.
Later edits set `edited`, never relabel model text as a user answer.
Archive is `update(id, {status: "archived"}, observedRevision)`; restore uses
`active`. `delete(id, observedRevision, true)` forgets that artifact's grants
and all revisions, not other copies or source files. Reads/history reject deleted
IDs even when another artifact contains identical text.

#### Artifacts of a deleted session

An artifact belongs to the session that saved it (`originSessionId`).
`sessions.delete`, a bulk delete and archived retention all delete the
session's artifacts in the same commit: the `artifact.deleted` events, the
revisions and the encryption grants go together, so the text cannot be read
again. This covers manual notes, promoted messages and tool results, plan
saves and retained question answers. It cannot be undone.

What is kept:

- Artifacts made with `create(null, ...)`, which have no session.
- Artifacts of other sessions, including sessions of the same project.
- Artifacts retained by an explicit `projects.remove` choice of `retain`.
- Records of owned work, which share their ID with an artifact: candidate
  generations, role sequences, compound workflows, wind-down checkpoints,
  decision reports, native runs and publications. They stay stored as
  accounting evidence under their own rules and can still be read by ID, but
  `snapshot.artifacts` no longer lists one once its session is gone.

When the service starts it removes artifacts left behind by sessions deleted
before this rule existed. If that removal fails, the error is logged, the
artifacts stay and the next start tries again.

`projectPreview(projectId)` binds the exact current set to a digest.
`projects.remove(projectId, true, observedRevision, choice)` accepts
`{action: "retain"|"delete"|"export", expectedDigest, exportedDigest?}`.
Export requires the exact `projectExport` digest and explicit client saving
before deletion; retain creates a new profile-owned revision. Concurrent edits
invalidate the choice. The explicit Node entrypoint exports
`saveArtifactExport(absoluteNewPath, export)`: private atomic new-file delivery,
digest verification and fsync, no overwrite or automatic app opening.

Text is bounded to 128 KiB UTF-8, history pages to 100 records, JSON exports to
8 MiB with no truncation.

Artifact create/update accepts nullable `folderId` and `workItemId`. Folders
belong to this profile; a work item must belong to the artifact's project.
These are versioned associations, not a filesystem path or model permission.

`artifacts.materializePreview(projectId, {workspaceId?, commitBranch?})` returns
the exact source-set/file/review digests, canonical root identity, destination,
policy revision and optional new local branch/base. Explicit
`artifacts.materialize(projectId, reviewDigest, sameOptions)` durably starts an
owned job before effects. Wait with `jobs.wait`, inspect the typed
`artifacts.materialization(jobId)` and request stop through `jobs.cancel`.
A timeout is not cancellation. Partial/interrupted jobs preserve source grants
and their original destination intent; restart never replays publication.

Copying writes one exact private history bundle under that selected Local
root's `artifacts/`. Optional commit uses a temporary index and a new
non-protected local branch, preserving checkout, index and unrelated edits,
with no push/signing/hooks/filters. `projects.remove` may use
`{action:"materialize", expectedDigest:setDigest, materializationId:completedJobId}`.
The service rechecks real bytes and any requested local commit before
forgetting source grants. Changed source/file/root/branch rejects deletion.
Remote/Sandbox publication is unavailable, not mapped to Local.

### Actual structured answers

`snapshot.questions` contains typed model clarifications and their real
status/provenance; `session.pendingQuestionId` identifies an active owner.
`questions.answer(id, text, observedRevision)` accepts only actual user input
for that live question/turn. It cannot set an actor, approve tools or answer
another turn. `questions.answerDraft(id, observedRevision)` consumes the exact
saved owning-session text atomically; flush a `DraftEditor` first. Attached
context is preserved and stale draft/question revisions reject the entire
operation.

Question routing respects explicit tool denials but does not ask for redundant
permission to ask a clarification. Worker cancellation stays non-blocking;
stop/restart cancels pending questions without manufacturing an answer.
`settings.values.artifacts.retainAnswers` defaults true as requested.
Answer event, an artifact with model-question/user-answer sources,
draft clearing and command receipt commit together; failure rolls back all.
The retained answer belongs to its session and is deleted with it.
Disabling retention preserves canonical source events until their session
retention applies. Model/delegated-decision answers require their own future
policy/call provenance, never this actual-user endpoint.

### Estimated limits and independent accounting

Session controls accept `{kind:"limited", basis:"estimate", tokens?, usd?}` with
at least one positive limit. A finite control without explicit estimate policy
is rejected. `budgets.status(sessionId)` returns actual/held/incomplete totals,
effective session/profile caps and unavailable-unit diagnostics.
`budgets.policy(limitOrNull, observedRevision, true)` is a separate explicit
profile-policy action; settings/default resets never lift it.

USD admission requires either a fresh model-specific
`settings.values.budgets.rates` entry with canonical `modelId`,
`inputUsdPerMillion`, `outputUsdPerMillion`, UTC `effectiveAt` date and
`source:"user-estimate"`, or explicit
`settings.values.budgets.useProviderRatesForLimits: true` consent for fresh
originating-provider references. `providerEstimates` defaults on; finite-limit
consent defaults off. An existing stale manual override is not replaced.
`prices.catalog()` exposes reference dates, canonical source/digest, model
matches and unknown-price diagnostics. `prices.refresh(providers?, revision?)`
returns an original `pricing.refresh` job. Wait/cancel through `jobs`; failed
refresh preserves the prior catalog. Calls capture their historical
`provider-api-equivalent` or `user-estimate` rate. Unknowns remain unpriced;
`providerReportedUsd` and `billedUsd` remain separate/null.

Reference prices deliberately assume the named originating model's API cost
through Copilot/resellers, not their invoices. Known cache subsets are priced
once, long-context thresholds are explicit, and unspecified write TTL uses the
maximum listed write rate. The manual conservative input override still covers
every input category. No provider total is inflated by adding cache twice.

Reservation and `model.started` commit before the real worker is authorized.
The actual reduced output limit reaches maintained pi-ai. Complete reports
settle once; stop, lost frames and restart retain full unknown reservations.
Authenticated late SSH receipts can improve accounting without replaying work
or completing partial turns. Profile-owned entries survive session/project
retention. Historical unknown bounds/prices block affected finite units.

`budgets.dashboard({projectId?,folderId?,sessionId?,turnId?,providerId?,modelId?,role?,env?,range?,bucket?,offset?,limit?})`
returns complete matching totals, UTC periods/captured price history and paged
actual role/model groups. `range` is `{kind:"days",days:7|30|60|90|365}`,
`{kind:"year",year}`, `{kind:"custom",from:"YYYY-MM-DD",to:"YYYY-MM-DD"}`
(inclusive UTC dates), or `{kind:"all"}`/omitted. `bucket` is `day`, `week`
(Monday), `month` or `all`. Unknown historical request times are disclosed and
excluded from dated views, not treated as zero; All time includes them.

`budgets.calls({...sameScopeFilters,offset?,limit?})` returns bounded retained
current-accounting call pages, actual/owning turn, nullable categories, captured
rate and observed stream metadata. New/late reports can reorder pages; do not
sum pages to derive totals. Observed delivery rates exclude unqualified and
non-generative observations and are not GPU benchmarks. Absent cache details or
single-chunk timing stay unknown. Use the same filters via `/dashboard JSON`,
`/dashboard calls JSON` or CLI `budget dashboard|calls --filters JSON`.
Estimates, provider reports and bills are separate; no billed USD is invented.
Input reservation is estimated and provider charges can lag or exceed it.
A provider exceeding its forwarded output bound is partial/unqualified for
finite retry. A blocked request creates a deterministic retained checkpoint,
not a model answer or successful commit. Kupo wind-down and committed checkpoints
remain separate scheduler/Git qualification.

Protocol 30 additionally exposes `budgets.plans({sessionId?,projectId?,folderId?,
turnId?,modelId?,providerId?,role?,env?,range?,status?,offset?,limit?})`.
Read-only held/consumed/released pages are distinct from actual calls:
`plannedHolds`, `plannedHeldTokens` and `plannedHeldUsd` disclose reserved future
capacity in status/dashboard totals. Use `/dashboard plans JSON` or CLI
`budget plans --filters JSON`. Plans have no call-time repository attribution,
so that query rejects repository filters rather than silently ignoring them.
Only still-held plans release on the canonical owner's termination; consumed
or unknown calls stay charged/held through source deletion/restart.
Creation/transfer remain internal prerequisites, not a public finite kupo
feature or client-side refund authority. See [the contract](architecture/budget-plans.md).
The 0.24 internal planner can calculate a complete same-turn batch before one
atomic append, so future roles cannot independently reserve overlapping
capacity. This adds no client write API or finite kupo readiness; existing
inspection still returns the individual version-1 plans.

### Tool outcomes and retained size

`telemetry.operations({...sameScopeFilters,family?,actor?,name?,serverId?,outcome?,offset?,limit?})`
returns all matching totals/groups and a bounded attempt page. Families are
`tool` and `mcp`; actual actors are `model`, `external` or `unknown`.
MCP attempts are not added a second time as gateway/result jobs. The failure
rate denominator is completed + failed; denial, pending/running, stopped,
partial, unconfirmed and unknown outcomes have independent counts. No known
results means a null rate, not zero-percent failure.

The allowlisted ledger retains no arguments, paths, commands, prompts, output
or error text. Source deletion does not erase sanitized metadata. Startup can
import only retained evidence; coverage explicitly discloses unavailable
pre-upgrade deleted history. Missing start time or elapsed samples are unknown,
not zero. A late result does not turn its owning partial session into success.
Explicit user plan saves remain their own control-operation history.

`telemetry.storage()` returns current-profile sealed event-payload, encrypted
blob-grant and encrypted key bytes/counts in one read transaction. One content
digest can have multiple real encrypted grants. Physical/freed disk remain
null, and key presence is not a decryption/integrity audit. Structural payload
copies, metadata/receipts/tombstones, SQLite overhead/WAL, forgotten ciphertext,
worktrees/repositories, caches, weights, memory indexes and terminal buffers
are excluded. It accepts no date/project/model filters.

Use CLI `telemetry operations --filters JSON`, `telemetry storage`, or shared
`/dashboard operations JSON` and `/dashboard storage`. F7 and desktop Dashboard
expose the same SDK projections. See [the exact contract and prerequisite
measurements](architecture/operation-telemetry.md).

### Verified repository filters

`repositories.preview(sessionId)` reads the actual Local/worktree or pinned SSH
origin without GitHub access. Review its root, `lookupBoundary`, repository,
`bindingDigest` and observation `revision`.
`repositories.refresh(sessionId, bindingDigest, revision, true)` starts one
owned job; inspect `jobs.wait(id)` and `repositories.state(sessionId)`.
`repositories.clear(sessionId, revision, true)` affects future attribution,
not historical names, metadata or charges.

Public metadata uses the control-plane API without credentials; Local
`gh-cli` requires explicitly selected project access. Protocol 26
uses the selected SSH account for Remote `gh-cli`, never a Local account
fallback. Review `preview.remote` host/port/login/key fingerprint/root/build
and `lookupBoundary: "remote-gh-cli"` before explicit refresh. The retained
observation keeps that proof across restart. Missing tools/accounts and
unconfirmed cancellation fail visibly without another request. Copilot
credentials are not reused. Exact 0.20 delivery identities are recorded in setup.
No network lookup occurs at model admission: configured calls recheck
their actual Git identity and capture previously verified metadata or remain
unassigned.

Budget/call/tool queries accept `repositoryId`, `organization` and
`visibility:"public"|"private"|"internal"|"open-source"`. Each result discloses
`repositoryCoverage` before those filters. `open-source` is only the documented
public-plus-detected-OSI category; missing license evidence stays unknown.
`entry.repository` is an immutable admission snapshot, not today's GitHub
state. Never sum filtered pages to infer cumulative charges.

CLI `repository` and shared `/repository` review/refresh/state/clear/stop
commands expose the same API; `/dashboard JSON` accepts the new filters.
See [repository attribution](architecture/repository-telemetry.md) for exact
scope, cancellation, privacy, licensing and recovery semantics.

### Managed Local roots

```ts
const intent = await sdk.workspaces.create(projectId, "moguri/generated-work", {
  baseRef: "main",
  // Optional issueId and verified-format prUrl retain change-set association.
});
const workspace = await sdk.workspaces.wait(intent.id!);
const created = await sdk.sessions.create(
  projectId, "Generated isolated work", { env: "Local" }, workspace.id,
);
const files = await sdk.workspaces.files(created.id!);
const file = await sdk.workspaces.file(created.id!, files.entries[0]!);
const changes = await sdk.workspaces.git(created.id!);
const registered = await sdk.workspaces.discover(projectId);
```

`snapshot.managedWorkspaces` and `changeSets` are authoritative projections.
`sessions.create` accepts an optional fourth workspace ID; `sessions.fromWork`
accepts an optional third ID. A fresh idle session may explicitly bind/unbind
with `workspaces.bind(sessionId, workspaceIdOrNull, observedRevision?)`.
No mapping from a Local checkout to a Remote/Sandbox path is inferred.

Worker tools, repository instructions, plans, terminals, context, MCP cwd,
cache installs and memory use the same root. Pass the optional workspace ID to
`memory.index/search/graph` and `cache.inspect/install` when operating outside a
session facade. Ordinary base-project callers retain their existing behavior.
Deletion never removes a worktree or branch. Archiving removes only a clean,
fully pushed worktree and its local branch when `retention.archiveBranchCleanup`
isn't `false`, recording `parked` so restoring recreates it
([D46](architecture/decisions.md#d46-clean-pushed-worktrees-when-archiving)).
Explicit removal requires
a clean, idle, unbound owned root and `remove(id, observedRevision, true)`.
Wait observes its job; aborting a wait is not cancelling the job. Use
`jobs.cancel(workspace.jobId)` for cancellation, then inspect partial outcomes.
`reconcile` verifies existing identity/absence without re-executing Git.
Discovery reports Git registrations, not new ownership or filesystem authority.
External worktree adoption and multi-candidate orchestration remain unavailable.

### Local reviewed repository candidates

Use an explicitly Local agent-mode source session with an explicit **Git-backed
project** and a separate **clean
owned worktree at the same HEAD**. Creating/selecting that worktree is a
separate user action. Optional indexing, models and inference are not needed.
`candidates.eligibility(sessionId)` exposes the service's current eligibility and
diagnostic without creating a job, artifact or model call. It never borrows a
previous project. Direct manual/generated/compound commands enforce this too.

```ts
import type { CandidatePatch } from "@moguri-dev/sdk";

const base = await sdk.workspaces.file(sourceSessionId, "src/example.ts");
const patch: CandidatePatch = {
  kind: "patch", summary: "Explicit reviewed edit",
  edits: [{ path: base.path, baseDigest: base.digest, text: replacementText }],
};
const preview = (await sdk.candidates.preview(sourceSessionId, stageWorkspaceId, patch)).preview;
const created = await sdk.candidates.stage(sourceSessionId, stageWorkspaceId, patch, preview.digest);
const staged = await sdk.candidates.wait(created.id!);
if (staged.candidate.status !== "staged") throw new Error("Inspect the actual retained outcome.");
const review = (await sdk.candidates.applyPreview(created.id!, sourceSessionId)).preview;
await sdk.candidates.apply(created.id!, sourceSessionId, staged.candidate.revision, review.digest);
const result = await sdk.candidates.wait(created.id!);
```

`read(id)` exposes the immutable document, exact roots, real stage/apply jobs
and observed/attempted paths while its session-owned proposal remains retained.
`wait` returns actual settled metadata, not a success-shaped retry. Inspect
`candidate.status` and the original job; stop through `candidates.stop(id)`.
A wait timeout or client abort does not cancel work. A partial result never
rolls back or retries newer user files; explicit existing root recovery is
still required.

Permanent origin-session deletion, including archived-session expiry, deletes
the candidate and its proposal/job/blob grants. Archiving alone preserves it.
Fresh authoritative metadata for its exact first associated repository/PR can
also delete it after a verified merge, including for archived sessions. Current
metadata-access policy applies; no stale observation, closed PR or later session
relink can authorize another candidate's deletion. Pending/failed cleanup is in
`snapshot.candidateCleanups`; owner/PR bindings are in `candidateOwners`.
Ordinary artifacts, shared grants, actual/unknown accounting and Git/filesystem
resources are not erased or reverted. See the [retention contract](architecture/candidate-cleanup.md).

New files use `baseDigest: "absent"` and need existing allowed parent
directories. The slice accepts at most 20 portable distinct paths, 32-KiB
patch JSON and a 64-KiB document. It does not create directories, delete/rename
files, change modes or run code-quality validators. Byte/base checks and critic
advice are not user acceptance or a project-test result. No commit/push occurs.

CLI:
`moguri candidate preview PATCH.json --session SOURCE --workspace STAGE`,
then `stage PATCH.json` with the same selectors, `--digest` and
`--confirm-write`. Use `apply-preview ID --session SOURCE`, then `apply ID`
with `--session`, observed `--revision`, fresh `--digest` and
`--confirm-write`. `read`, `wait`, `stop` and explicitly reviewed `reject`
expose the same SDK data. Shared `/candidate` JSON commands and the desktop
Candidates panel perform the same two separate reviews. Source Env/mode/policy
changes invalidate stale results; no Remote/Sandbox-to-Local fallback.

### Reviewed peer/native staging resources

The [protocol-92 Env contract](architecture/candidate-transports.md) preserves
Local v1 behavior and adds explicit independent resources for selected Remote
and Sandbox sources. Remote creates a detached Git worktree on the actual
pinned peer. Sandbox creates a bounded copy of its original private snapshot,
**not** a Git checkout or the live Local repository. Native physical admission
remains unqualified while the documented pinned SendBox DNS issue blocks the
factory workload. No fallback or automatic upstream repair is attempted.

```ts
const reviewed = (await sdk.candidates.workspacePreview(sessionId, "Reviewed draft")).preview;
// Display reviewed.source, stageParent, diagnostic and digest to the actual user.
const created = await sdk.candidates.createWorkspace(sessionId, reviewed.name, reviewed.digest, true);
const workspace = await sdk.candidates.waitWorkspace(created.id!);
if (workspace.status !== "ready") throw new Error(workspace.diagnostic ?? "Inspect original creation.");
const original = await sdk.candidates.source(sessionId, ["src/example.ts"]);
// Build a bounded patch using only these original path/baseDigest values.
// Existing preview/stage/apply APIs still require their separate exact reviews.
```

`workspaces(sessionId)` lists compatible original resources. `workspace(id)`
reads independent retained metadata, including the planned path when creation
is partial; `stopWorkspace(id)` targets only its original creation.
`waitWorkspace` does not replay or delete resources and never implies success.
Unknown worker cleanup blocks deletion of original ownership and proposal
grants. Read-only source query receipts are scoped to their exact originating
session, not another project/profile-level blob store.

CLI uses `candidate workspace-preview NAME --session ID`, then
`workspace-create NAME --session ID --digest SHA --confirm-write`.
`candidate source PATH... --session ID`, `workspaces --session ID`,
`workspace-read ID` and `workspace-stop ID` inspect the exact selected Env.
Shared native TUI commands use `/candidate workspace-preview {"name":"Draft"}`,
`workspace-create {"name":"Draft","expectedDigest":"SHA"} confirm-create`,
`source PATH`, `workspaces`, `workspace-read ID` and `workspace-stop ID`.
Desktop displays the same root/base/build semantics and readiness errors.
Native private application never supplies the separate native-to-Local
publication/checkpoint acceptance.

For an interrupted standalone transport, `candidates.transports({sessionId?,
ownerId?})` lists up to 100 retained records, `transport(id)` reads its exact
metadata, and `reconcileTransport(id, expectedRevision)` performs bounded
read-only inspection against its original account/root/build/keyed journal.
Reconciliation accepts no force/risk-ack option and never replays files, Git,
VMs, scripts or models. Exact recovered receipts may confirm cleanup and retain
the original result, but the operation/candidate/job/resource stays partial;
original controller ACK and peer ACK evidence remain distinct. Missing or
unverifiable receipts stay quarantined. No unknown charge is refunded.

CLI uses `candidate transport-reconcile ID --revision N`; shared TUI slash
uses `/candidate transport-reconcile ID N`, with `transports` and
`transport-read ID` for original metadata. Desktop exposes the same read-only
receipt action. Attached compound-parent operations are not standalone
recovery targets, and physical native recovery is still gated by the documented
SendBox dependency.

### Owned fixed-model proposal generation

Protocol 31 additionally supports one bounded, tool-less Local draft from
original selected source files, not unsaved client edits. Select an available
fixed model in the source session first. The stage remains an explicitly
created clean managed worktree at the same HEAD.

```ts
const file = await sdk.workspaces.file(sourceSessionId, "src/example.ts");
const input = { task: "Describe the requested change", files: [{ path: file.path, baseDigest: file.digest }] };
const preview = (await sdk.candidates.generatePreview(sourceSessionId, stageWorkspaceId, input)).preview;
// The user reviews source/model/cost and session-owned proposal retention.
const started = await sdk.candidates.generate(sourceSessionId, stageWorkspaceId, input, preview.digest, true);
const generated = await sdk.candidates.waitGeneration(started.id!);
if (generated.generation.status !== "proposed" || !generated.proposal) throw new Error("Inspect the retained partial/stopped/failed outcome.");
const staging = (await sdk.candidates.preview(sourceSessionId, stageWorkspaceId, generated.proposal.patch)).preview;
const staged = await sdk.candidates.stage(sourceSessionId, stageWorkspaceId, generated.proposal.patch, staging.digest, generated.generation.id);
```

Application is still the separate review/application shown above. Inspect
`generation(id)` and stop the owned call with `stopGeneration(id)`.
Wait abort/timeout never cancels inference. Missing usage remains held and
raw invalid/stale output/actual charges remain inspectable. No retries or model
fallbacks. A changed patch cannot retain the `generationId` assertion.

The report has separate encrypted grants for original input, raw output and
canonical model provenance, but its lifecycle is owned by its originating
session and exact first PR association as described above. New candidate and
generation exports use version 10 with exact ownership/PR events; ordinary and
historical exports keep their prior formats. Bytes are immutable; metadata
edits remain available. Deleting the report prevents its
original command from calling a model again, even without its old receipt.
These retained data are not automatically promoted to solver context.

CLI: `candidate generate-preview INPUT.json --session SOURCE --workspace STAGE`,
then `generate INPUT.json` with the same selectors, `--digest` and
`--confirm-cost`. `generated|generation-wait|generation-stop ID` inspect the
same record. Stage accepts `--generation ID` only for unchanged verified model
output. SIGINT stops the exact generation and exits unsuccessfully for a
non-proposed outcome.

Shared examples:

```text
/candidate generate-preview {"stageWorkspaceId":"STAGE","input":{"task":"Requested change","files":[{"path":"src/example.ts","baseDigest":"FILE_SHA"}]}}
/candidate generate {"stageWorkspaceId":"STAGE","input":{"task":"Requested change","files":[{"path":"src/example.ts","baseDigest":"FILE_SHA"}]},"expectedDigest":"REVIEW_SHA"} confirm-cost
/candidate generation GENERATION_ID
/candidate generation-stop GENERATION_ID
```

Use actual IDs/digests. Desktop Candidates exposes source/model review,
independent-retention/cost confirmation, actual usage/stop and local proposal
loading before the two file reviews. TUI uses the same commands and
metadata-only artifact editor. Limits and actual recovery/migration semantics
are in [the generation contract](architecture/candidate-generations.md).
No compound kupo, quality calibration, Remote generation or Sandbox is enabled.

### Model search

Every client's model picker filters with the same function, so a query finds
the same models in the desktop app, the TUI and the phone client:

```ts
import { searchModels } from "@moguri-dev/sdk";

const shown = searchModels(snapshot.provider.models, "opus copilot");
const labelled = searchModels(models, query, (model) => providerLabel(model));
```

A model matches when every query word, in any order and ignoring case and
accents, appears in its name, model ID, API model ID, provider, source
(`GitHub Copilot`, a hosted provider's name, `local`, or an agent harness and
its product such as `Claude Code`) or known AI lab. Results are ranked: a name
that starts with a word, then a word that starts inside the name, then any
other part of the name, then the other fields. Equal matches keep the order of
the list, and a blank query returns the list unchanged. The optional third
argument adds the label a client shows for the model's provider, such as a
local endpoint's own name.

### Model context and thinking

`sessions.modelOptions(sessionId, options, observedRevision?)` stores optional
`contextWindow` and `thinkingEffort` alongside the session controls. Without
provider-declared discrete restrictions, the working window accepts exact
integer token ceilings from 8,192 through the selected model's fixed maximum.
An actual `supportedContextWindows` list remains an exact allowed set.
`supportsModelContextWindow(model, tokens)` is the shared browser-safe validator;
`modelContextWindows(model).values` gives menu presets or the actual declared
set, not an exhaustive list for unrestricted models. The window is enforced against
the maintained library's labeled context estimate and output/headroom sizing,
not represented as exact tokenization or a finite spend cap. Oversized estimates
stop before inference without silently dropping or compacting history.

Use the selected `provider.models[].thinkingLevels`, not a hardcoded effort
list. A transport may have reasoning but not expose configurable effort;
unsupported options fail explicitly. Omitting effort uses the model default.
`supportedThinkingEffort(preferred, supported)` and
`selectModelControls(controls, model)` are shared browser-safe selection helpers.
Fallback applies to an explicit model switch, not an unsupported same-model
effort request or permission to substitute a provider. The control plane
revalidates the resulting actual option before persistence/admission.
Disabling a selected model/provider atomically clears affected session
selections through existing `session.configured` events. Re-enable does not
reselect; drafts, held queues, actual admitted accounting and retained effort
remain independent. Registry availability and the shared
`routingModelReady`/`routingWorkingWindow` capability checks keep unavailable
models out of actual Kupo admissions.
Protocol 77 requires the explicit `model_selection_continuity_schema = '1'`
store marker; missing/corrupt or prematurely retained provenance is not repaired
from a numeric version. Standalone 77 still refuses future state. A separate
themes marker is not evidence that the model migration ran.
`sessions.context(sessionId)` reads an estimate including saved draft,
instructions, tools and conversation without calling a model. The normalized
provider payload stays service-side.

Desktop puts these settings in the model-name popover. TUI uses
`/model-settings` to inspect, `/model-settings JSON` to apply and
`/model-settings reset` to restore defaults. CLI uses
`session model-settings options.json --session ID --revision N` and
`session context --session ID`. Changes require an idle session; running turns
retain their selected settings and every step records effective provenance.

Shared `sdk.slash`, desktop and TUI also accept `/thinking LEVEL` and
`/effort LEVEL`; `default` clears only effort. `/context-window TOKENS|min|half|max`
preserves effort without changing the remembered model choice. `min` is 8,192
for an unrestricted model or its smallest declared window; `max` is its largest
supported window; `half` floors half that maximum and rejects an unsupported
result instead of rounding or clamping. Invalid/stale/running-turn changes
preserve controls and history, never infer or substitute another model, and
use the existing revision-bound `session.configure` transaction. Protocol 69
advances metadata only; no new event format or retained-content rewrite is
required.

To enable memory, clone `sdk.settings.get().values`, set `memory.enabled`, then
call `settings.update` with the observed revision. `memory.index(projectId)`
returns a job ID. Wait for a terminal job, inspect its status, and use
`mcp.readResult(jobId)` for the retained bounded result. Failure, partial work
and cancellation must not be interpreted as completion.

Project/worktree `memory.index/search/graph` are explicitly **Local**, never
an active-session env guess. Protocol 27 adds `memory.indexSession(sessionId)`,
`searchSession(sessionId, text, limit)`, `graphSession(sessionId, path)` and
`state(sessionId)` for the service-resolved actual Local/Remote root.
State/results expose typed env/profile/peer/path/device/inode/build and source
digest; unindexed Remote scope fails `memory_missing`, not a Local substitute.
Source validation uses the actual host's mtime/size/ignore policy; this is cheap
freshness, not a hostile timestamp-preserving content proof. Stale hit text
is empty, stale graph paths are omitted, and retrieved text stays untrusted.
Metadata and vector/chunk/graph rows publish atomically. Original canonical
index intent/receipt is event-first; restart or a missing receipt cannot
recapture the job. A stop/result-retention failure after publication remains
partial and inspectable through `memory.state`.

Optional `memory.useInContext` uses that same session binding and whole bounded
hits, never truncated JSON/history. Direct model search and builtin MCP
`search_memory`/`memory_graph` share current source/policy checks. The expanded
builtin Remote resource needs a new explicit grant; old two-tool grants do not
widen. The worker validates prepared scope/query/tool/root before echoing
approved cache data through its owned connector. No provider/refresh/private
SSH credential is copied for memory. See [the memory contract](architecture/remote-repository-memory.md).

## Repository script assessments

The owning model uses `review_script` to receive the entire exact Local file,
qualified Sandbox private-stage file or approved public raw URL before recording
an explicit safe/unsafe assessment. Native URL reads stay in the actual guest,
behind its approved website scope and enforced proxy, never a controller fetch.
Findings may be descriptive; a nonempty list does not imply an unsafe verdict.
`run_script` still needs the original source/root, owning attempt and normal
execution policy. Model advice never grants permission.

Actual user clients share:

```ts
const { review, text } = await sdk.scriptReviews.read(sessionId, reviewId);
await sdk.scriptReviews.approve(
  sessionId, review.id, review.source.digest, review.revision,
  sdk.sessions.get(sessionId)!.revision,
);
```

Approval accepts only the current exact safe assessment and records
`script.review_approved` with the actual user, command, digest and source
revision. It does not advance the model review revision, execute code, grant
permission or resume inference. Unsafe assessments instead retain the separate
explicit `scriptReviews.force(...)` API and normal execution approvals.
Concurrent/stale decisions and changed source/policy fail explicitly.

Protocol103's native path requires a separately reviewed current worker image;
pre-103 native receipts do not qualify it. A native force uses one new model-free
owned guest over the same verified private stage. It never inherits Local
repository trust, copies a source checkout, changes hard policy or calls a model.
`review.nativeExecution` retains the exact execution/workspace/turn/step and
distinct private/guest root digests. The same read response's optional
`executionResult` exposes a retained original observation, including after
restart; it is not permission, successful VM cleanup or authority to replay.
Missing/interrupted completion remains partial/unknown. Remote and genuinely
root-less native script execution remain unsupported.

Inbox exposes one `script-review` attention entry per pending assessment;
desktop groups entries by their original session. Reading/deleting attention
never approves a source. Restart exposes retained pending assessments without
reinspection or inference. CLI/TUI share `/script-review approve ID REVIEW_REV
SHA SESSION_REV confirm-reviewed`, plus `list`, `read` and explicit unsafe
`force`. See the [source/approval contract](architecture/content-review.md).

## Skills, scripts and plugins

Standard skills are `SKILL.md` files with YAML `name` and `description`, followed
by Markdown instructions. Imports start disabled and grant no permissions.
Enabled skills contribute identified metadata/digests; `use_skill` loads one
selected complete body on demand. Neither metadata nor body grants permission.
Model proposals retain their model actor and base digest. Human approval
installs disabled content; enabling it is a separate explicit action.

A version-1 plugin is a declarative skill bundle:

```json
{
  "schemaVersion": 1,
  "name": "example-conventions",
  "version": "1.0.0",
  "description": "Project conventions",
  "skills": [
    "---\nname: example-style\ndescription: Explicit result types\n---\nPrefer explicit result types at public boundaries."
  ]
}
```

Enable the plugin before any bundled skill. Disabling the owner prevents its
contents from entering context. Arbitrary JavaScript entrypoints, dependency
installation and unattended self-modification are not implemented. Reviewed
repository-backed marketplace updates and complete disabled bundle rollback use
the separate protocol-41 `marketplace`/`capabilities` surface above; the legacy
skill-only `plugins import` format does not silently acquire new capabilities.

Approved custom scripts are Node modules receiving JSON on stdin:
`{"arguments":{},"projectRoot":"/approved/project"}`. They emit bounded stdout,
must exit, and are exposed as `script.CAPABILITY_ID` through the internal MCP.
They are **unsandboxed Local host code**. Review the exact source, enable it,
then approve each call. The source digest is part of the discovered schema
fingerprint; an old approval cannot silently execute changed content.

## One native MCP

```bash
node bin/moguri.mjs mcp --session SESSION_ID
```

Configure that command as a stdio MCP in another client. It exposes only
`moguri_discover_mcps`, `moguri_find_tools`, `moguri_auth_status`,
`moguri_call_tool`, `moguri_read_result`, `moguri_find_skills` and
`moguri_read_skill`. It cannot change settings,
credentials, permissions or answer its own approval. Calls wait for the human
in the bound idle session, then retain a paged result.
Skill discovery/read instead uses freshly checked configured sources, without
a model call or new capability installation. Skill text is untrusted guidance,
not approval for its instructions or bundled scripts.

Protocol-24 development also exposes `mcp.servers(sessionId?)` as authoritative,
non-connecting metadata for the model gateway, outward MCP, CLI and clients.
`configured` is not entitlement or permission; Remote resources separately
report `review-required`, `access-required` or `unready`. Listing reads no
access credential and does not execute a configured MCP.

`mcp.remotePreview(sessionId, serverId)` returns the exact profile-bound
host/port/key/root/resource and revision/digest review without reading a token.
After explicit human review, `grantRemote(sessionId, serverId, digest,
settingsRevision, forwardAccess, true)` saves the peer/resource grant.
`forwardAccess` is independently false unless explicitly selected; an HTTP
bearer can be long-lived and a remote host can retain it. Refresh credentials
are never transferred. Probe the changed target and rediscover the scoped
catalog before `mcp.call`; Local or stale schema digests cannot authorize it.
The external call needs no model and still waits for its own exact approval.

`mcp.remoteCalls(sessionId)` and `remoteCall(sessionId, operationId)` expose
original actor/command/execution and retained result, including unknown access
or partial effects. Results are bounded to 2 MiB; ordinary `readResult` pages
the corresponding job. `revokeRemote(sessionId, serverId, settingsRevision,
true)` needs neither a ready host nor current permission to execute. Explicit
`remote.reconcile(executionId)` can retain an original late result without
re-reading access, replaying a connector or promoting a partial owning turn.
The same user controls are available through `/mcp-remote` and desktop's
**Remote MCP access**, never outward model settings/approval tools.

Backend MCP transports are stdio and Streamable HTTP, using no auth or a scoped
OS-keychain bearer credential or explicit OAuth. HTTPS is required except explicitly configured
loopback HTTP. Discovery
is bounded to 512 tools/64 pages, with 20 tools per SDK response. Tool schemas
and server versions are fingerprinted and rechecked at invocation. Credentials
are not forwarded through environment variables to stdio children.

Set HTTP `transport.auth` to `"oauth"`. `mcp.oauthBegin(serverId, sessionId?)`
returns the authorization ID; `mcp.oauthStatus(id)` exposes its ephemeral URL
and lifecycle. Open that URL only on explicit user action. `oauthCancel(id)`
settles a flow; `oauthClear(serverId, sessionId?)` removes its credential bundle.
`oauthClient(serverId, clientId, issuer, clientSecret?, sessionId?, redirectUri?)`
stores a registered client in the secret backend. Optional `redirectUri` must be
an exact fixed loopback callback registered with the issuer; no silent port
fallback. Do not put client secrets in settings or command-line arguments.

The official SDK performs S256 PKCE, issuer/resource discovery, registration,
exchange and refresh. Resource changes do not reuse another resource's key.
New grants require a durable connected decision before use. Cancel/expiry/
restart never replays a callback; revoked/failed refresh never retries a tool
or changes to anonymous/bearer auth. Project operations must include the bound
session ID, including outward auth-status queries.

The curated internal MCP exposes `grep_logs`, `fetch_page`, `search_memory` and
`memory_graph`. `grep_logs` searches a literal string in one UTF-8 source up to
1 MiB, returning at most 100 matching lines and 1,000 characters per line,
within 12,000 bytes of complete serialized MCP output rather than cut JSON.
Results disclose original byte offsets, clipped excerpts, omitted rows and
coverage; no match is a successful empty result. Native `read_file` pages exact
source, while `search_files` supports regex/larger sources. Selective
`read_file` arguments take precedence over `mode: "full"`: the 128-KiB source
cap applies only to actual unpaged full reads. Protocol 75 also returns
actionable, value-free schema diagnostics for invalid native-tool arguments.
The changed Remote builtin resource requires fresh user review; older resource
grants are preserved, not silently broadened.
Page fetching requires approved HTTPS, pins the resolved public
destination, rejects private networks/unsafe redirects and bounds extraction.
Tool descriptions, annotations, output and model recommendations remain
untrusted data, never permission grants.
Project-free discovery/calls exclude workspace tools and approved project scripts.

## CLI entrypoints

`moguri --help` lists the session/project/queue/plan commands.
Examples: `moguri slash "/read-only" --session ID`,
`moguri session rename NAME --session ID`,
`moguri queue hold prompt.txt --session ID`,
`moguri project get ID`, and
`moguri project set ID settings.json --revision N`.
Project-free/engagement commands include `moguri session create`,
`moguri metachat [REQUEST] --session ID`,
`moguri suggestions preview --session ID`,
`moguri suggestions generate --session ID --digest SHA256`,
`moguri configuration review ID`,
`moguri configuration apply ID --digest SHA256 --acknowledge-config-risk`,
`moguri inbox list`, `moguri inbox read ID` and `moguri inbox delete ID`.
The original `attention` spelling remains compatible.
Use `--all-projects` only after explicitly reviewing that wider source scope.
Destructive removal requires `--confirm-remove`; default publication requires
`--confirm-push`; repo MCP import requires `--confirm-review --digest SHA256`.
Queue mutations use their observed queue revision, not the session revision.

### Dependency cache and project tickets

```ts
const { plan } = await sdk.cache.inspect(projectId, "npm");
// Only after the user reviews the plan and accepts OSV metadata disclosure:
const preparation = await sdk.cache.prepare(projectId, "npm", plan.digest, true);
const result = await sdk.jobs.wait(preparation.id!);
if (result.status !== "completed") throw new Error(result.error ?? result.status);

const ticket = await sdk.issues.create(projectId, {
  title: "Add a generated feature", body: "", kind: "feature",
  phaseId: "backlog", pullRequestUrl: null,
});
await sdk.issues.move(ticket.id!, "in-progress", 0);
```

`cache.install` is a separate explicit action replacing `node_modules`, never
an automatic consequence of inspection/preparation. It repeats advisory checks,
uses private clean staging without project hooks/configuration, and rechecks the
lock before replacing the tree. npm requires an installed npm CLI; pnpm's native
launcher is pinned with Moguri. Only single-project npm lockfile 2/3 and pnpm
lockfile 9/public SHA-512 npm artifacts are qualified. Unsupported managers,
workspaces, Git/custom/private resolutions and required lifecycle scripts fail
explicitly. A clean advisory result is not a malware-free guarantee.

Boards are local, project-scoped and have no assignee. `issues.configure`
accepts `BoardConfig` plus its observed revision; occupied phases cannot be
removed. Linking a canonical GitHub PR permits bounded read-only observation
while Moguri runs, unless the board disables it. Choose the public API or an
explicit signed-in GitHub CLI account. A verified merge advances to
`mergedColumnId`; closed/unknown/failed checks and stale responses never do.

Protocol 62 adds optional
`kanban: {visible, source:"kanban"|"github-issues"|"github-prs", phaseIds}`.
Boards without a saved preference default hidden, with in-progress/backlog
eligible; explicit saved visibility is preserved.
`kanban.open(projectId)` opens/returns the one special idle chat, without
inference. `sessions.organize(id,{workItemId}, revision?)` links only a card from
that same project; set `workItemUrl:null` when replacing a GitHub item.

`kanban.continue(originSessionId, issueId?, expectedDraftRevision?)` is explicit
actual-user delegation for one Local task, isolated worktree, branch push and
draft PR. Optional draft consumption accepts only the exact continuation text
and revision, never unrelated edits/attachments. `kanban.work(runId)` reads the
independent source/report; `kanban.wait(runId)` waits only for preparation to
settle, not for the PR. `kanban.cancel(runId)` requests actual owned stop.
`kanban.inspect(runId,revision,true)` releases a terminal interrupted source
claim only after jobs/turns settle; it neither resumes nor deletes work.
Model/owner/caps, numeric account and source/root bindings are retained. An
exact `continue work` user submission uses this same path; held/recovered or
model-authored text cannot acquire it. Failed/restarted work never replays.
The model-only `project_work` tool reads paged board sources and publishes only
its already retained exact task. Publication ends the turn without another
paid call or executing remaining same-response tools.

Linear is off by default. Enable one team in the board, store the user's
personal API key with `linear.setToken` and explicitly call `linear.import`.
Each page imports at most 50 tickets, preserves provenance and existing local
edits, and returns a retained `nextCursor`. No local issue is exported and no
assignee/person data is requested. OAuth/two-way unattended synchronization is
not implemented. Credentials are never event payloads, draft text or model input.

CLI examples:

```bash
moguri issues list PROJECT_ID
moguri issues create PROJECT_ID issue.json
moguri issues move ISSUE_ID in-progress --revision 0
moguri issues configure PROJECT_ID board.json --revision 0
moguri kanban open PROJECT_ID
moguri kanban items PROJECT_ID github-issues 1
moguri kanban continue ORIGIN_SESSION_ID
moguri kanban work RUN_ID
moguri kanban stop RUN_ID
moguri kanban inspect RUN_ID --revision N --confirm-review
moguri prices
moguri prices refresh anthropic
moguri cache inspect PROJECT_ID npm
moguri cache prepare PROJECT_ID npm PLAN_SHA256 --accept-dependency-metadata
moguri cache install PROJECT_ID npm PLAN_SHA256 --accept-dependency-metadata
moguri linear import PROJECT_ID
```

`issue.json` has exactly `title`, `body`, `kind`, `phaseId` and nullable
`pullRequestUrl`. `board.json` has `columns`, `mergedColumnId`, `autoRefreshPrs`,
`githubAccess`, `linear: { enabled, teamId }` and optional `kanban`.
Update/move/archive/configure
require the observed `--revision`. `linear token` reads piped stdin instead of
shell arguments; TUI `/linear token` uses a dedicated masked editor.

### Client lifecycle

`node bin/moguri.mjs --help` lists supported commands. A normally installed
package also supplies the `moguri` executable. `moguri status` exposes project
and session IDs without printing transcripts or connection credentials.
`config`, `prompt`, `memory`, `skills`, `plugins`, `mcp`, `agents`, `dictate`
and `service` are SDK adapters. A published desktop binary is supplied separately;
starting desktop from source requires the development Electron dependency.

The TUI's **Ctrl+G** exposes shared settings. Its JSON editor includes all
sections and rejects stale revisions. **Ctrl+Enter** explicitly acknowledges
prompt risk and saves; **Ctrl+R** restores; **Esc** discards that local editor.
See [setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md) for terminal commands, dictation and supported limitations.

## External Claude Code sessions (protocol 143, D127)

Moguri can watch and steer Claude Code sessions that were started outside it,
in a terminal or as Claude Code background sessions. They are observed, never
owned: no budget, queue, worktree or Moguri approval rule applies. Contract,
security notes and what is not possible:
[external sessions](architecture/external-sessions.md).

**Setting.** `settings.externalSessions`, off by default:

| Field | Meaning |
|---|---|
| `enabled` | Lists sessions with `claude agents --json --all`. Off starts no process and listens on nothing; turning it off also takes Moguri's hook out of the user's Claude Code settings. |
| `approvalWaitSeconds` | How long a permission request waits for an answer in Moguri: 5 to 120, default 25. Then Claude Code asks in its terminal. |
| `hookPort` | The loopback port of the hook listener, default 47843. A taken port is reported; no other is tried. |
| `followAgents` | Protocol 152 (D156). Agents whose sessions are all followed, so paired phones are notified about them. Today only `"claude-code"`. Absent: only the sessions the user follows. |

**Snapshot.** `snapshot.external` is `{ sessions, approvals, actions, hooks, watch }`.

```ts
interface ExternalSession {
  id: string;                    // Moguri's id, stable across restarts
  agent: "claude-code";
  nativeId: string | null;       // Claude Code's session id
  shortId: string | null;        // a background session's short id
  cwd: string;
  name: string | null;
  state: "working" | "waiting" | "idle" | "done" | "failed" | "stopped" | "gone";
  waitingFor: string | null;     // e.g. "permission prompt"
  background: boolean;           // a Claude Code background session
  source: { listed: boolean; hooked: boolean };
  projectId: string | null;      // the Moguri project that contains cwd
  startedAt: string | null;
  firstSeenAt: string; lastSeenAt: string;
  lastActivityAt: string | null;
  summary: string | null;        // the latest activity as one short line
  transcriptPath: string | null; // Claude Code's file, read on demand only
  notes: { id: string; externalSessionId: string; text: string; queuedAt: string }[];
  adoptedSessionId: string | null;
  follow?: boolean;              // the user's own choice (protocol 152)
  revision: number;
}
```

`approvals` are `ExternalApproval` (`id`, `externalSessionId`, `tool`,
`preview`, `questions?`, `requestedAt`, `expiresAt`, `status`: `waiting`, `allowed`, `denied`
or `expired`, `expiry`, `closedAt`), waiting ones first. `actions` are the
recent prompts and stops (`ExternalAction`: `kind`, `status`: `started`,
`exited` or `unconfirmed`, `exitCode`, `copied`, `diagnostic`). `hooks` is the
install record with digests only. `watch` says whether the listing works. A
chat created by a take-over has `Session.adoptedFrom`.

**SDK.** `sdk.external`:

| Method | Command or query | Notes |
|---|---|---|
| `list()`, `get(id)`, `approvals(id?)` | snapshot | |
| `actions(id, { status?, phone? })` | pure | `externalSessionActions`: what is possible and why not. |
| `status()` | `external.status` | Watcher, listener (`off`, `listening`, `port-taken`, `token-missing`, `failed`), hook record, wait, dropped counts. |
| `activity(id, limit?)` | `external.activity` | Bounded summaries, oldest first: `kind`, `tool`, `preview`, `outcome`. |
| `transcript(id, limit?)` | `external.transcript` | The end of Claude Code's own transcript. Never stored. |
| `chat(id, { before?, from?, known?, limit? })` | `external.chat` | Protocol 148. One page of the transcript as chat turns: prompts, text, thoughts, tool calls with arguments and results, models, usage, tasks, branch and linked pull requests. `before` is an earlier page's `nextBefore`; `from` keeps a refresh starting where the shown page starts; `known` is the `version` already shown, and the answer is null when it is still current. Join pages with `joinExternalChat`, or let `ExternalChatFeed` keep the whole chat current while it is on screen. |
| `git(id, diff?)`, `files(id, path?)`, `file(id, path)` | `external.git`, `external.files`, `external.file` | Protocol 148. Read-only looks into the session's folder, with the denied folders of its project and the same protected files as a chat. |
| `refresh()` | `external.refresh` | Lists now. |
| `respond(requestId, allow)` | `external.approval.respond` | Refused when answered (`external_approval_answered`), expired (`external_approval_expired`) or unknown. |
| `answer(requestId, answers)` | `external.question.answer` | Protocol 152 (D156). For a request with `questions`: one `{ choices, text? }` per question, `choices` being option indexes. Check with `externalAnswerProblem` first. |
| `follow(id, follow)` | `external.follow` | Protocol 152 (D156). Phones are notified about this session, or not. `externalFollowed(session, settings)` is the effect with the agent's setting. |
| `note(id, text)`, `withdrawNote(noteId)` | `external.note.queue`, `external.note.withdraw` | Needs the hook. For a session open in a terminal (D138): wakes an idle one whose `source.wakes` is set (D140; `externalMessageEffect` and `externalMessageHint` say what a message does right now), and a working one reads it after its current step. It stays in `notes` until Claude Code took it. At most 10 waiting, 8 KiB each. |
| `prompt(id, text)` | `external.prompt.send` | Background sessions, and any session that has ended: `claude --resume <id> --bg`. Never replayed. |
| `start(projectId, text)` | `external.start` | D158. Computer only. A new background session in the project's folder: `claude --bg`. The result's `id` is the new external session, absent while Claude Code has not listed it. Never replayed. |
| `stop(id)` | `external.stop` | Background sessions only: `claude stop <id>`. |
| `adopt(id, { projectId?, modelId? })` | `external.adopt` | Computer only. A new Claude Agent chat whose first turn continues a copy (`--fork-session`). Only when the session is not working or waiting and its folder is in a project. |
| `hooks.preview(action)` | `external.hooks.preview` | `{ settingsPath, port, digest, diff, changes, events, warnings }`. `changes` is true for an installed hook that an update extended: offer the install again. The diff holds the listener token: show it on the computer only. |
| `hooks.install(digest)`, `hooks.remove(digest)` | `external.hooks.install`, `external.hooks.remove` | `digest` is the preview's. A file that changed since is refused (`external_hooks_changed`); an entry someone edited is left alone (`external_hooks_edited`). |

**Helpers** (pure, from `@moguri-dev/sdk`): `externalSessionActions`,
`externalActionContext`, `EXTERNAL_ACTIONS`, `externalStateLabel`,
`externalStatusLine`, `externalSessionTitle`, `externalKindLabel`,
`externalApprovalStatusLabel`, `waitingExternalApprovals`,
`sortExternalSessions`, `EXTERNAL_UNMETERED_NOTICE`, `externalSummary`,
`parseClaudeAgents`, `listedSessionState`, `externalProjectMatch`,
`PHONE_EXTERNAL_COMMAND_TYPES`, `PHONE_EXTERNAL_QUERY_TYPES`,
`phoneExternalViolation`, `EXTERNAL_LIMITS`, `EXTERNAL_HOOK_EVENTS`.

**Slash command.** `executeExternalCommand(sdk, argument)` is the shared
`/external` helper: `list`, `show ID`, `allow REQUEST`, `deny REQUEST`,
`answer REQUEST ANSWER` (option numbers or own words, `;` between questions),
`follow ID`, `unfollow ID`, `follow all`, `unfollow all`,
`note ID TEXT`, `prompt ID TEXT`, `start PROJECT TEXT`, `stop ID`, `adopt ID`, `refresh`, `on`,
`off`, `hook status`, `hook install [DIGEST]`, `hook remove [DIGEST]`. A hook
change without a digest prints the diff and the command that consents to it.

**Events:** see the
[event catalog](architecture/event-catalog.md#external-sessions-protocol-143-d127).
**Phone:** see the
[phone gateway](architecture/phone-gateway.md#external-sessions-protocol-143-d127).

## Other computers

`sdk.hosts` works with Moguri on other computers, and `sdk.application.hostAccess`
lets other computers work with this one ([setup](headless-host.md), D150).

```ts
const host = await serveMoguri({ pair: true });              // on the host, from "@moguri-dev/sdk/node"
await sdk.hosts.pair("https://server.example.ts.net:8446", code, { clientName: "Laptop" });
const attic = await sdk.hosts.connect("server");            // a MoguriSdk for that computer
const all = await sdk.hosts.open();                         // this computer and every host, each reconnecting on its own
all.sessions();                                             // one list, what needs you first
await sdk.handoff.toHost(sessionId, "codex", "server");     // continue a task there, from the pushed branch
```

`combinedSessions(views)` is the same list as a pure function. `hosts.list(true)`
asks every host whether it is there and gives the reason when it is not. A command
that belongs to the host itself fails with `host_scope`, an unreachable host with
`host_unreachable`. Slash command: `/hosts`.

## One chat for every project (experimental)

`sdk.oneChat` is one conversation that hands each message to the right project
(D151). It is off by default, and turning it on lets Moguri start work in any
imported project without asking first.

```ts
await sdk.oneChat.setEnabled(true);
await sdk.oneChat.send("Add a menu to the mobile app and fix CI in the tools repo");
sdk.oneChat.view();                 // messages, a card per task and a chat per project
await sdk.oneChat.reply(taskId, "Use the blue icon");   // straight to that agent
const { items, problems } = await sdk.oneChat.inbox();  // pull requests, dependency updates, security alerts
arrangeGithubFeed(items, { group: "project", sort: "severity" });
```

Files, images, pastes and skills are attachments of the chat's own draft, and
reach every task the message starts or continues (D152). The router sees only
their names. Use `DraftEditor` on the chat, or the plain calls:

```ts
const chatId = await sdk.oneChat.open();
await sdk.attachments.upload(chatId, base64, "layout.txt");
// then draft.save and message.send on chatId, as in any chat
```

`sdk.oneChat.commands()` lists the slash commands the box takes, such as
`/review`, `/fix-ci` and `/stop`. `sdk.oneChat.commands(true)` lists those of a
reply. `oneChatCommandProblem(text, reply)` says why a text cannot be sent, so a
client can show it while the user types. Every other command fails with
`one_chat_command` and nothing is sent.

`oneChatView(snapshot)` and `oneChatSuggestions(snapshot)` are pure functions.
`view().waiting` has the messages that were sent and not routed yet.
