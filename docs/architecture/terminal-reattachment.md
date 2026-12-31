# Restart-reattachable user consoles

Protocol/database 23 gives explicitly opened **Local user terminals** an
independent, authenticated Node/Node-PTY owner. One owner process serves a
profile's consoles; the service remains the only durable state writer. This
extends D06's measured Node exception, not general agent background execution,
Remote/Sandbox consoles, Rust supervision or complete descendant containment.
Protocol 25 separately extends this to
[owned pinned SSH consoles](remote-user-consoles.md), preserving the Local
version-1 format and never relabeling an existing Local process.

Protocol/migration 44 adds one independently owned **Global Local terminal**
per profile, with real null session/project identities rather than a synthetic
conversation. The user explicitly opens the disclosed canonical Moguri data root
or another explicit SDK/CLI root. Project-free Local session consoles likewise need
an explicit root; neither grants workspace authority to its model. The same
broker and launch digests bind null scopes, exact root/inode and actual profile.
Remote still requires non-null session/project/peer ownership. Global intent
survives unrelated session/project deletion; concurrent opens cannot start a
second global PTY, and missing receipts cannot resurrect closed original work.
Existing owner metadata/builds are retained, not silently upgraded or replaced.
Version-1 binding digests also retain their original serialized field order;
the independent-scope extension must not invalidate an existing Local or SSH
root merely by reordering equivalent metadata. Null project/session IDs do not
remove the captured root's protection against worktree removal or artifact
publication while that console is still live.

The [prerequisite spike](terminal-reattachment-primitives.md) qualified the real
PTY, process-loss, framing and authentication primitives before integration.
Reuse Node and `node-pty` (MIT), TypeBox (MIT), existing process-group stopping,
the JSON framer, SDK and `ghostty-web` (MIT). No dependency, VT parser, provider
request, plaintext production key file or model capability is added.

## Authority and identities

Retain a profile-root `terminal.owner_changed` event before the owner process,
then a session- or independent profile-scoped `terminal.changed` intent before an actual PTY launch.
The owner records its ID/profile, private protocol/build/scope digests, actual
observed PID, canonical private runtime endpoint, lifecycle and private-resource
cleanup stage. `retained`, `pending` and `removed` distinguish keeping resources
from incomplete or observed credential/runtime cleanup.

The terminal retains the original canonical command ID/digest, exact launch
digest, profile/session/project/workspace, **Local** environment, canonical root
and lossless device/inode identity. Arguments and shell text are not copied
into terminal metadata. The broker validates the binding and launch digest
before spawning. It remembers admitted terminal identities, including expired
closed buffers; losing a successful command receipt cannot authorize a second
launch. A failed publication after the real spawn stays unconfirmed until that
existing process is inspected.

Fresh mutual HMAC proofs bind each socket connection to the retained scope,
build and actual owner PID. There is one authenticated controller lease, not a
takeover operation. Wrong keys, scope, build, endpoint permissions or PID fail
closed. Recovery authenticates and inspects an existing owner only: it never
guesses a PID, adopts an orphan terminal, launches a replacement or replays
input.

The default explicit secret backend is the OS keychain namespace
`dev.moguri.profile.PROFILE_ID.terminal-owners`, with slot
`terminal-owner-OWNER_UUID`. An embedded runtime may explicitly inject
`platform.terminal.vault`; an explicitly supplied scoped platform vault is also
reused. There is no production plaintext fallback. Only owned bootstrap IPC
receives the generated 32-byte key; it is absent from argv, events, receipts,
terminal output and model context. Generated tests use isolated synthetic
backends, including a test-only persistent backend for actual service SIGKILL.

The runtime directory is a canonical owner-only `mo-XXXXXX` temporary directory.
Only its owner-only Unix socket is expected. Cleanup unlinks that exact socket
and removes an empty directory, never recursively deletes unexpected files.

## Lifecycle, races and failure

An explicit `moguri service restart`, `stopMoguriService(stateDir,
{ preserveTerminals: true })` or embedded `runtime.close({
preserveTerminals: true })` detaches without stopping user PTYs. Unexpected
controller loss also leaves the independent owner available for authenticated
inspection. Ordinary service stop, default embedded disposal and an explicit
terminal close retain owned-group stop semantics. Stop refuses while an owner's
broker runs and can't be authenticated. Once that broker has exited (its process
ID is free or belongs to a program without the owner ID in its arguments), nothing
can answer for it, so stop finishes and keeps the owner's unconfirmed record
([D118](decisions.md#d118-a-dead-terminal-broker-does-not-block-quitting)).
Once its consoles are proven gone too, its record closes and a new console can
open ([D141](decisions.md#d141-a-dead-terminal-broker-does-not-block-new-consoles)). Closing or hiding the
desktop panel detaches its view, not the shell.

Explicit **Quit Moguri** is different from hiding its terminal panel or closing
the last window. After unsaved close is actually accepted, Quit fences
reconnects, awaits its original connection admission, and sends ordinary stop
only to its captured private root/connection fingerprint. It waits for service
shutdown before Electron exit. This stops all profile-owned workers and known
terminal groups, not arbitrary named/PID-discovered processes.

Protocol 96's root-owned **Keep agents running when the last window closes**
preference defaults on. Window close reads that actual preference and verifies
the same owner before quitting Electron without stopping the service, active
agent work or user terminal owners. Reopening reconnects to the ready original
service. Saving the opt-out restores the same ordinary-stop path on window close.
Neither path sends local drafts, resumes held queues or grants permissions.
Cancelled unsaved close does not stop the service. Rotated ownership or failed
cleanup blocks successful exit and remains retryable. Unconfirmed startup
retains an explicit exact-owner reconnect rather than a permanently rejected
native-ready fence; see [the startup contract](startup-responsiveness.md#protocol-96-original-owner-readiness-and-background-window-close).
Verified update/storage restart completion retains its separate preserve-terminal
handoff instead of issuing a later ordinary stop.

The authenticated lifecycle endpoint acknowledges **acceptance**, not completed
shutdown. Opposite stopping/unconfirmed stop/restart actions conflict; retry
the original action rather than changing terminal-preservation semantics after
cleanup began. Clients wait for
the private registry to disappear and detect explicit unconfirmed shutdown.
Failed group/private-resource cleanup retains the registry, writer lock and
typed cleanup intent. New work stays blocked; after backend/process inspection,
an explicit stop retry can complete cleanup without spawning a second writer.
Known-stopped resources do not require a fabricated live broker to retry key or
empty-directory removal.

The [packaged service recovery repair](cli-launcher.md#packaged-service-entrypoint-and-ownership-recovery)
keeps protocol 88 and these terminal identities unchanged. A missing registry
is tolerated only at the owned shutdown's final cleanup, after resources have
actually settled and its original writer lock still matches. A replaced
registry/lock is preserved, not unlinked as if it were the old owner. A captured
client waits for absent registry/lock/recovery claim and a refused original
endpoint; lost acceptance or unconfirmed lifecycle health cannot become ready.
An original registry can unlink after `open` but before descriptor inspection.
A zero-link descriptor is classified as `ServiceFileDisappeared`, never read as
accepted metadata or confused with an invalid live file. The same applies if
another registry already occupies that pathname: the replacement is preserved,
and captured-owner endpoint/lock checks still decide whether shutdown completed.
Owner, private mode, hardlink, size, inode and path-race guards remain enforced.
Stale-lock recovery's private exclusive claim is not a terminal credential,
cleanup acknowledgement or permission to replay any original effect.
Failed replacement startup detaches recovered user owners rather than turning
that failure into an ordinary terminal stop. Its unpublished HTTP endpoint and
exact owned staging/lease are cleaned up, while foreign staging is retained.

Pending admission is tracked. Shutdown cancels secret/startup admission and
waits for admitted opens before detach/stop. A newly created broker whose
startup or PID publication fails is stopped through its exact owned child
handle before any PTY request; an unobserved stop remains unconfirmed. A partial
secret write cleans its exact slot. Missing credentials for an existing owner
never select another backend or create a replacement.

### Slow replies, sleep and automatic reconcile

Each control request has a 5-second deadline. A deadline timer that fires much
later than scheduled (wall clock jumped after macOS sleep, or the service event
loop stalled, for example during a large-state startup) re-arms once, because
timers run before Node reads replies that arrived meanwhile. Only a deadline
that really elapsed while the process was awake expires.

An expired request rejects alone with `terminal_request_timeout`. Its effect
(input, resize, open, close) stays uncertain and is never resent; a reply that
arrives later is dropped. The authenticated channel and every other console of
that owner stay attached, so one slow reply no longer marks the whole owner
unconfirmed. An expired `open` or `close` marks only that terminal
unconfirmed until reconciled. Three consecutive unanswered requests prove the
broker unresponsive and tear the channel down (`terminal_unresponsive`).

Rejecting the single request was chosen over "tear down, then reconnect":
the channel lease, owner PID and HMAC authentication are unaffected by a late
reply, and tearing down would turn one uncertain request into uncertainty for
every console of the owner.

Real channel loss (socket closed, unresponsive broker, failed reconcile) still
marks the owner and its live consoles unconfirmed, then the service
automatically reconciles the **same** owner: at most 5 attempts with
exponential backoff from 500 ms (capped at 30 s), reset after any successful
attach. It never runs during service stop/restart (`beginClose`), for stopped or
acknowledged owners, or for an unprepared Remote owner. Reconcile only
authenticates and inspects the retained owner, so it cannot start a shell,
adopt a different PID or replay input. After the bounded attempts an explicit
reconcile (SDK, CLI or desktop) is still required.

Profile recovery includes owners and pending private cleanup in profiles no
client reopened. Owner metadata is independent of session retention; removing
a session first confirms its known groups stopped and forgets its volatile
buffers, without deleting another session's shared owner.

Input and resize recheck the current Local policy, session/root mapping and
captured device/inode, including after asynchronous admission. A changed or
excluded Local environment permits inspection/close, not new input or a Remote
label. An authenticated broker rechecks the actual directory identity too.
Stopping known process groups does **not** prove containment of detached or
reparented descendants.

## Volatile bytes and client behavior

Each PTY keeps a UTF-8-safe **128-KiB** volatile output window. Pages advertise
lost-prefix/base and next offsets in UTF-16 code units, with a
**65,536-code-unit** page ceiling. Reads observe the current live window, not a
frozen multi-page snapshot. New output may advance the base between reads;
concatenating those independent pages can exceed the retained-window bound
without the broker retaining excess bytes. A complete-window inspection retries
when page bases differ, while streaming clients handle the advertised gap.
Private control frames are limited to **512 KiB**; ordinary worker frame
behavior is unchanged. At most four live consoles per session and sixteen per
profile, including at most one independent global console, are admitted. Each broker retains at most 32 closed terminal buffers
and 4,096 seen launch identities; reaching that identity bound requires explicit
ownership shutdown, not silent history reuse.

Input/output never enters events, durable command receipts, model context or
terminal-input hashes. Output survives a control-plane restart only while its
owner/buffer survives. Missing or expired buffers have an explicit diagnostic,
not a persisted transcript or fabricated output.

The shared SDK exposes open/read/input/resize/close, terminal and owner
reconciliation, and explicit process-inspection acknowledgements. Empty owners
remain inspectable even if root authority changed before the first PTY intent.
An owner cannot hide unconfirmed terminals through an owner-level
acknowledgement. Inspection acknowledgement is not proof of historical cleanup;
unverifiable owner metadata/capabilities remain retained.

CLI exposes `terminal list/open/read/input/reconcile/close`,
`owner-reconcile` and explicit `acknowledge`/`owner-acknowledge`. Input comes only
from bounded piped UTF-8 stdin, never command arguments or receipts. Shared
`/terminals` commands let CLI/native TUI inspect/read/reconcile/close existing
consoles. `/terminal` remains the desktop Ghostty action.

### Global Local consoles and pane confirmation

Desktop protocol/database 44 added `terminal.global.open` / `terminal.openGlobal()` as an
explicit user operation. Global consoles bind the canonical Local Moguri data
directory's device/inode and the immutable profile, with null session, project
and workspace IDs. Their intents are profile-retained, not session-retained.
Protocol 53 also preserves main's explicit-root `terminal.open-global` /
`terminal.openGlobal(root)` form and single active Global console per profile,
including deduplicated concurrent opening. Other session consoles retain their
four-per-scope/sixteen-per-profile bounds. Both forms reuse the authenticated
Local broker, input protocol and known-group cleanup. Project/session deletion
cannot close or erase them. Local policy, exact root identity, shutdown
admission checks and owner/build authentication remain mandatory. No selected
project, previous session or SSH mapping supplies a fallback root.

The desktop starts an eligible session console on explicit pane opening.
Protocol 60 removes Global Terminal navigation and CLI/slash creation, without
closing, adopting or relabeling retained independent owners. It waits for actual Remote readiness
for project consoles rather than using Local. Explicitly selecting another
session/project or starting a chat while the Terminal pane is open carries a
new one-shot intent for that actual selected session. It reuses an existing
console or opens the exact qualified root, including disclosed configured HOME for
project-free Local chats. Passive initial selection, profile restoration,
Settings/tab remounts, hidden project selection, or reselecting the same
already-visible X-closed session do not create intent. Hiding a running terminal pane asks
for confirmation by default, then detaches without terminating. The explicit
profile preference suppresses only that dialog. The console's X button closes
the exact console without confirmation, and does not itself trigger another
launch. A later explicit reopening can request a new console; it is a new
canonical command, not replay of the closed intent.
The shell consumes each opening intent when an existing console is shown or a
new launch is requested. A User/Agent tab remount, Settings round trip or X
termination cannot renew that intent or reopen a closed console.
Only the terminal's own admission/action gate disables its plus control.
Unrelated pending session metadata, read acknowledgement or other UI work
cannot prevent a qualified user console from opening. The automatic and manual
open paths claim the same one-shot intent before requesting a launch; actual
pending work prevents duplicates, and a definite failure stays visible without
automatically retrying. Plus can explicitly request a new admitted console.
Remote probing settles its local action gate before consuming pending open
intent. Environment/policy/root/owner checks remain authoritative; unsupported
Sandbox user consoles are labelled unavailable, not replaced by a Local shell.
Navigation through left resources, session selection, Start, native Settings
and profile switching uses the same hide review. Cancelling Start's hide review
creates no chat and leaves the original console and Start chooser intact.

Every actual attachment has a new SDK `attachmentId`. Ghostty reconnects that
generation, labels disabled input, and shows its actual retained Local owner
and root. No retained terminal status triggers automatic replacement. New
consoles require an explicit action. Restoring or reconciling a closed console
does not create another process; only a new explicit opening can do that.

Queued unsent UI input is discarded on detach, error, service/profile/session
change or reconnect. SDK multi-chunk input checks cancellation and the actual
attachment between chunks. An unacknowledged or partly delivered input remains
uncertain; it is not resent. Empty output pages are not passed to Ghostty's
zero-length WASM allocation/write path.

### Separate Agent command view

Desktop protocol 46, retained by protocol 53, adds an Agent tab beside the private User console. It reads original
agent `run_command` requests/results, not a user terminal owner or buffer.
Models execute through the existing approved command worker and can request an
exact, separately authorized `read_agent_terminal` read. No User/Global input
or output enters that model history, and the Agent Ghostty viewer has no stdin
route. Each command owns its existing PTY; no persistent interactive shell,
user-console takeover or PID adoption is introduced. See
[the Agent contract](agent-terminal.md).

## Qualification

Generated integration covers actual service SIGKILL and explicit lifecycle
restart, same owner/PTY PIDs, lost command receipt and metadata publication,
partial secret writes, admission cancellation, missing key restoration, private
endpoint/root changes, shared-owner profile isolation, unloaded-profile stop,
migration-23 rollback and retryable cleanup without recursive removal.
`tests/terminal-channel-resilience.test.ts` uses a generated broker on a private
socket for slow and late replies, simulated sleep/stalled timers, unresponsive
teardown without input replay, detach/drop semantics, and bounded automatic
reconcile back to the same running owner/PID.

Hidden native tests exercise real Ghostty idle pages, queued-input detachment,
closed-console reopening and actual service restart with the same process.
The owned Electron reconnect barrier prevents a generated test's transient
service gap from invoking production auto-start/secret backends.

Exact packed SDK and actual packaged Node/owner/client qualification, including
one-owner multi-console memory measurements, are required before describing a
new development archive as delivered. See [setup](https://github.com/moguri-dev/moguri/blob/main/docs/setup.md) for the currently
qualified source/artifact results. No personal authorization, microphone,
model weights, paid inference or Sandbox probe is used.

The existing 600-MiB development budget is the **Electron-shell process
aggregate** in `scripts/spikes.mjs`, not an invented total-runtime cap. Report
control-plane/broker RSS and the combined application total separately, along
with generated user programs. The initial package verifier incorrectly
applied that shell threshold to all components. Its retained per-process
diagnostic measured 554.08 MiB Electron plus
277.33 MiB control-plane/broker, 831.41 MiB combined. That rejected result is
retained; correcting its scope does not erase or relabel the combined memory.

Import-boundary checks also exposed unnecessary service/provider/MCP/native
loads during SDK discovery. `createRuntime` now explicitly loads its separate
`runtime.mjs` entry only when embedding is requested. The private broker uses
the existing core validation/error helpers and narrow terminal schema, not the
entire application protocol. Public API/class identity and durable schema
semantics are unchanged. These are measured module boundaries, not a Rust
qualification or a claim that the overall application uses less than 600 MiB.

## Shell lines from the composer

A chat message that starts with `!` is a shell line, not a prompt or a context
trigger. `sdk.terminal.run(sessionId, command)` (also used by the TUI) types the
single line followed by Return into the chat's private user console, exactly as
if the user typed it there:

- It reuses the chat's latest running console whose root matches the project
  folder or managed worktree; a project-free chat uses its captured Home console.
  A console that runs a command is skipped (`terminal.foreground`, D142). Only
  when none is free does it open one through the ordinary `terminal.open` path, then waits for the owner to report it running.
- The service applies the usual console checks: exact authenticated owner and
  root, allowed-env policy and input scope. Sandbox chats have no interactive
  console, and multi-repository chats must pick a repository in Terminal first.
- No message, steer, queue item, turn, receipt or model request is created, and
  the line is never replayed. A partial or unacknowledged input fails with the
  existing "never replayed" diagnostics.
- Only one line is accepted; a line break is refused before anything is typed.
- The composer draft holds the line until it runs, like any typed text, and is
  cleared afterwards. Console input and output stay volatile and are not recorded.

Desktop opens the Terminal panel after the line is typed so interactive prompts
(for example `gh auth login --web`) can be answered there.

