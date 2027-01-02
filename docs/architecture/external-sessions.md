# External sessions: watch and steer agents started outside Moguri

**Status: implemented in the SDK and service with protocol 143 (D127), all
four phases.** Tracks
[moguri-dev/moguri#176](https://github.com/moguri-dev/moguri/issues/176). The
desktop app, the TUI and the phone client still need their views. Where the
design below and [Implementation status](#implementation-status) disagree, the
status section is what the code does: Claude Code's documentation settled a
few points differently from the design.

Scope of this document: Claude Code sessions started in a terminal or as Claude
Code background sessions, seen and steered from the desktop, the TUI and a
paired phone. The model list part of the same issue is separate work and is not
covered here.

## What the user gets

1. A list of the Claude Code sessions running on this computer that Moguri did
   not start, with their folder, name and state (working, waiting for you,
   done, failed).
2. A live view of each one: prompts, tool calls and results as they happen.
3. Answering a permission request from Moguri, including from the phone, while
   the terminal prompt keeps working.
4. Sending a note to a running session, and a new prompt to an idle background
   session.
5. Taking a finished or idle session over into a normal Moguri session.

## Facts this design rests on

Checked in the issue on 2026-12-19 with Claude Code 2.1.334. Each must be
checked again against the current Claude Code docs when its phase is built.

| Need | Claude Code surface | Limit |
| --- | --- | --- |
| Find sessions | `claude agents --json` | Polling only |
| Live events | A global `http` hook in `~/.claude/settings.json` | Fires for every local session, also Moguri's own |
| Transcript | `transcript_path` in hook payloads | File format is internal; display only |
| Answer permissions | `PermissionRequest` and `PreToolUse` hook decisions | The payload has no request id |
| Note to a running turn | `Stop` hook `decision: "block"` with a reason, `UserPromptSubmit` `additionalContext` | Cannot rewrite the user's prompt |
| New prompt | `claude --resume <id> "prompt"` | Background sessions only |
| Stop | `claude stop <id>` | Background sessions only |
| Take over | `--resume` with `--fork-session` in the Claude Agent harness | Only once the external session is idle |

What Moguri has today (main at 0.36.6, protocol 139):

- The harness starts `claude` in a process group Moguri owns
  (`apps/service/src/claude-agent-stream.ts`, D36). It does not pass
  `--fork-session` yet.
- No `MOGURI_*` variable reaches the `claude` process: `harnessEnvironment`
  rebuilds the environment from an allowlist (`apps/service/src/claude-agent.ts`).
- The service listens on `127.0.0.1` with a random port and one bearer token
  per start, stored in `<stateDir>/connection.json`
  (`apps/service/src/server.ts`). That token grants the whole API.
- Session kinds are `agent`, `side`, `subagent` and `metachat`
  (`packages/protocol/src/sessions.ts`). There is no observed kind.
- No service code writes to `~/.claude`.

## Rules

These follow from `AGENTS.md` and D36 and are not up for trade.

- **Observed, not owned.** Moguri owns no process, cleanup or tool run of an
  external session. It never records such a call as approved, completed or
  stopped unless Moguri itself decided it or saw the confirmation.
- **One request, one answer.** An approval answers only the hook call that
  created it.
- **Never hang the terminal.** With Moguri down, slow or refusing, Claude Code
  behaves as if Moguri were not installed.
- **Opt in.** Off by default. Turning it on shows the exact change to the
  user's Claude Code settings, and turning it off removes exactly that.
- **The user decides.** Scripts, plugins, policy, Autopilot and Kupo never
  answer an external permission request. The recorded actor is the user.
- **No budgets.** As in D36, Moguri does not meter or cap an external session,
  and says so in the view.
- **No credentials.** Moguri uses the user's own unmodified `claude`, its
  documented commands and hooks. It reads no Claude Code credential.

## Design

### Data model

External sessions are **not** `Session` records. A `Session` carries a queue,
controls, a worktree and approvals that Moguri owns, and every client assumes
so. A new record keeps the two apart:

```ts
interface ExternalSession {
  id: string;                 // Moguri's id, stable across restarts
  agent: "claude-code";
  nativeId: string;           // Claude Code session id
  cwd: string;
  name: string | null;
  state: "working" | "waiting" | "idle" | "done" | "failed" | "gone";
  waitingFor: string | null;
  background: boolean;        // can take a new prompt and a stop
  source: { listed: boolean; hooked: boolean };
  firstSeenAt: string; lastSeenAt: string;
  adoptedSessionId: string | null;   // set after a take-over
}
```

New event family, all append only, none of them reusing `tool.*` or `agent.*`:

| Event | Meaning |
| --- | --- |
| `external.session_observed` | First sight, or a change of state, name or folder |
| `external.activity_observed` | One hook payload, bounded and redacted |
| `external.approval_requested` | A permission hook call is waiting; carries Moguri's request id |
| `external.approval_answered` | The user's answer was written to that call's open connection |
| `external.approval_expired` | The call closed, timed out, was answered in the terminal, or the service restarted |
| `external.note_queued`, `external.note_delivered` | A note waiting for, or handed to, a `Stop` or `UserPromptSubmit` hook |
| `external.prompt_sent` | `claude --resume` was run for a background session, with its exit status |
| `external.session_adopted` | Taken over into a Moguri session |

`external.activity_observed` stores a bounded summary (tool name, a short
argument preview, outcome), not the transcript. The transcript stays in Claude
Code's file and is read on demand for display, so Moguri never becomes a second
copy of the user's history. A parse failure shows "This Claude Code version
writes a transcript Moguri cannot read" and keeps the summaries.

Protocol bump with a store marker (`external_sessions_schema`) and the usual
"older lineage" refusal, as in the Inbox migration.

### Finding sessions

A watcher in the service runs `claude agents --json` every 5 seconds while any
client is connected and the feature is on, every 60 seconds otherwise, with a
3 second timeout and no retry storm: three failures in a row switch to the slow
rate and show the reason once. It uses the same `claude` binary the harness
found.

Sessions Moguri started are left out by their native id, which Moguri already
records in `agent.session_bound`.

### Live events and the hook

Turning the feature on adds one `http` hook entry per event to
`~/.claude/settings.json`, pointing at a new, separate listener:

- **Own port and token.** The hook gets a token that can only post to
  `/v1/external/hooks/*`. It never gets the bearer token from
  `connection.json`, which would hand the whole API to anything that can read
  the user's Claude Code settings.
- **Stable address.** The hook URL must survive a service restart, so this
  listener uses a fixed loopback port chosen at opt-in (and shown in the
  review), not the random API port. If the port is taken at start, the feature
  reports it and stays off. Nothing else is tried.
- **Own runs skipped.** The harness sets `MOGURI_HARNESS=1` on its `claude`
  child (added to the allowlist in `harnessEnvironment`). The hook entry is
  written so that it does nothing when that variable is set. As a second
  check, the listener drops payloads whose session id is one Moguri bound.
  Without both, Moguri's own turns would ask twice.
- **Bounded.** 16 MiB per payload, since a tool result carries whole files and
  images; only previews are kept. Loopback only, exact Host check, constant
  time token compare, unknown fields ignored, unknown hook events counted and
  dropped.

### Consent and the settings file

There is no precedent in the service for writing a user file outside Moguri's
state, so this adds one, modelled on `configuration.decide` (digest bound,
explicit acknowledgement) and on the CLI launcher contract (never overwrite,
remove only what was written):

1. `external.hooks.preview` returns the exact unified diff of
   `~/.claude/settings.json`, the file's digest and the port.
2. `external.hooks.install { expectedDigest, acknowledge: true }` rechecks the
   digest, writes atomically, and records the inserted block and its digest.
3. `external.hooks.remove` removes exactly that block if it is still
   byte-identical. If the user edited it, Moguri shows the lines and asks,
   and changes nothing by itself.
4. A settings file that is not valid JSON, is a symlink out of the home
   folder, or is managed by an organization policy is refused with the reason.

The feature works without the hook too: the list and states come from
`claude agents --json`. The hook adds live activity, approvals and notes.

### Approvals

The `PermissionRequest` hook call stays open while the user decides.

- The listener creates a request id per hook call and emits
  `external.approval_requested`. Claude Code's payload has no id of its own,
  so two identical requests are two different cards.
- `external.approval.respond { requestId, allow }` writes the decision to that
  call's open connection and nothing else. If the connection is gone, the
  command fails with "This request was already answered or timed out" and
  records nothing as approved.
- The call is answered with "no decision" after 25 seconds without an answer,
  or sooner when the hook's own timeout is shorter, so the terminal prompt
  takes over. The card then expires.
- On service start every open request is expired before anything else, so a
  card from before a restart can never answer a later request.
- No "remember" option. Lasting rules belong to Claude Code's own settings.

### Questions (protocol 152, D156)

When Claude Code asks the user something, its question tool (`AskUserQuestion`)
raises a `PermissionRequest` whose input holds the questions. The installed hook
already receives it, so nothing has to be installed again.

- The request carries `questions`: text, short header, options, and whether several
  may be chosen. Clients show them as a question box with buttons.
- `external.question.answer { requestId, answers }` has one answer per question, in
  their order: option indexes, own words, or neither to skip it. At least one is
  answered. The reply is `allow` with `updatedInput`: Claude Code's own input again
  plus `answers`, the chosen labels by question text. Several are joined with `, `.
- `external.approval.respond` with `allow: false` declines. `allow: true` is refused,
  because it would answer nothing.
- Questions in another shape, beyond the limits, or twice the same are left to the
  terminal at once. The full input stays in memory until the answer; what is stored is
  bounded, and likely secrets are masked.
- Checked against Claude Code's hook documentation on 2027-01-02. It does not say
  whether the terminal shows its own box while the hook is pending.

### Following a session (protocol 152, D156)

Phones are told about an external session only when the user follows it. Off by default.

- `external.follow { id, follow }` is the choice for one session. It wins over
  `settings.externalSessions.followAgents`, which follows every session of an agent.
- A followed session notifies when it asks for permission or asks a question, when its
  turn ends, and when a background session finishes, fails or is stopped. Without the
  hook only the changes of state that the listing shows are known.
- While a paired phone gets notifications, a followed session's request is held even
  with no client connected, for 120 seconds unless the user set another wait.

The wait is one setting, 25 seconds by default. It is short for someone
answering on a phone, and a longer wait delays the terminal prompt for someone
at the computer. Moguri cannot tell which is the case, so the user chooses.

### Steering

The first two points are the original design. [Waking and steering](#waking-and-steering-d138)
is what the code does.

- **Note to a running session.** `external.note.queue { id, text }` stores a
  note. The next `Stop` hook for that session returns `decision: "block"` with
  the note as the reason, so the agent continues with it. A
  `UserPromptSubmit` hook delivers it as additional context instead when the
  user types first. The view says "Delivered when the agent next stops" until
  `external.note_delivered`. Notes are bounded (8 KiB, 10 per session) and can
  be withdrawn while queued.
- **New prompt.** Only for an idle background session:
  `external.prompt.send` runs `claude --resume <id> "<prompt>"` detached from
  Moguri's process groups, records the exit status, and never treats a zero
  exit as "the work succeeded".
- **Stop.** Only for a background session, through `claude stop <id>`. Moguri
  never signals an interactive session by pid: that would be guessing who owns
  the process.
- **Interactive terminal sessions** can be watched, answered and given notes.
  They cannot be given a new prompt or stopped from Moguri. The view says so.

### Take over

`external.adopt { id, projectId? }` creates a normal Claude Agent session that
starts with `--resume <nativeId> --fork-session`, so the external session's own
history is untouched. Allowed only while the external session is idle, done or
gone. From then on it is an ordinary Moguri session with Moguri's approvals,
queue and worktree rules, and the external record links to it.

### Clients and the phone

All clients use the same SDK API: `sdk.external.list()`, `activity(id)`,
`respond`, `note`, `prompt`, `stop`, `adopt`, plus `hooks.preview/install/remove`.

- **Desktop:** an "External sessions" group in the sidebar and a read-mostly
  session view with the note box, the approval card and Take over.
- **TUI:** `/external` list and the same actions.
- **Phone:** the list, the live view, approvals, notes, prompt and stop for
  background sessions. The phone scope gains
  `PHONE_EXTERNAL_COMMAND_TYPES`: `external.approval.respond`,
  `external.note.queue`, `external.note.withdraw`, `external.prompt.send`,
  `external.stop`, and since protocol 152 `external.question.answer` and
  `external.follow`. It does **not** gain `external.hooks.*` or `external.adopt`:
  editing files on the computer and creating sessions with repository access
  stay on the computer. A waiting request of a followed session raises the same
  `needs-input` notification as a Moguri approval, without the tool arguments unless the
  preview setting allows them.

## Phases

Each phase is one SDK release plus client releases, and is useful by itself.

1. **Watch.** Record, events, watcher, hook listener, consent flow, list and
   live view on desktop, TUI and phone. No way to act.
2. **Approvals.** Request ids, the open-call answer, expiry, phone scope.
3. **Steering.** Notes, prompt and stop for background sessions.
4. **Take over.** `--fork-session` in the harness and `external.adopt`.

## Tests

Only a generated fake `claude` (a script that answers `agents --json`,
`--resume` and `stop`) and generated hook payloads. No real Claude Code, no
user settings file: the tests use a temporary home.

- Install, edit by hand, remove: Moguri removes only its own block; a changed
  block is reported and left.
- Hook token cannot call `/v1/commands` or `/v1/query`.
- A payload from a Moguri harness run is dropped by the marker and by the id.
- Two identical permission requests with a restart between them: the first
  card is expired and its answer is refused; the second is answered once.
- Answer after the timeout, and after the terminal answered: refused, nothing
  recorded as approved.
- Service down: the fake hook call returns within its timeout and the fake
  `claude` continues.
- Migration from 139 and refusal of an older build on newer state.
- Phone scope: the five commands pass, `external.hooks.install` and
  `external.adopt` are refused.

## Risks and what is deliberately left out

- **Claude Code changes.** Hooks, `agents --json` and the transcript format can
  change. Each surface is version checked at start; an unknown version turns
  that part off with a message and never guesses.
- **A local process that can read `~/.claude/settings.json` can post fake
  events** with the hook token. It can make a fake card appear, but an answer
  only ever goes back to the connection that asked, so it cannot approve
  anything in a real session. Fake activity is labelled as observed, never as
  Moguri's own record.
- **Not included:** Channels and Remote Control (not usable by a third party
  today), Codex and ACP agents (no live observation surface found), budgets,
  Kupo and Autopilot for external sessions, and any remembered permission.

## Decisions taken

1. The hook listener uses one fixed loopback port, chosen at opt-in, and its
   own token that can only post hook events. A relay command on the user's
   PATH was rejected: one more program to install, update and remove.
2. A permission request waits 25 seconds for Moguri by default, then the
   terminal prompt takes over. The user can change the wait.
3. The phone can answer approvals, send notes and prompts, and stop background
   sessions. It cannot install the hook or take a session over.
4. Activity is stored as bounded summaries. The transcript is read from Claude
   Code's file on demand and never copied.

## Implementation status

Built against Claude Code 2.1.334 and https://code.claude.com/docs on
2026-12-26. No test starts Claude Code or touches the real `~/.claude`: they
use a generated `claude` and a temporary home.

### What is implemented

| Phase | State | Where |
|---|---|---|
| Watch | Done | `packages/protocol/src/external-sessions.ts`, `apps/service/src/external-sessions.ts`, `apps/service/src/external-hooks.ts` |
| Approvals | Done | `requestApproval`, `respond` and `expire` in `apps/service/src/external-sessions.ts` |
| Steering | Done: a message for open sessions, a prompt for background and ended ones, stop for background ones | `deliver`, `hold`, `wake`, `act`, `sendPrompt`, `stopSession` |
| Take over | Done, not run against a real Claude Code | `adoptExternal` in `apps/service/src/controller.ts`, `forkFrom` in the Claude Agent worker |
| Phone scope | Done in the SDK | `PHONE_EXTERNAL_COMMAND_TYPES`, `phoneExternalViolation`, [phone gateway](phone-gateway.md#external-sessions-protocol-143-d127) |
| Chat view | Done in the SDK (protocol 148, D136) | `apps/service/src/external-chat.ts`, `packages/protocol/src/external-chat.ts` |
| Clients | Not done | Desktop view, TUI `/external` wiring, phone client scope and view |

Names: [SDK](../sdk.md#external-claude-code-sessions-protocol-143-d127).

### Where Claude Code's documentation changed the design

- **The hook cannot be conditioned on an environment variable.** A hook's `if`
  takes permission rule syntax only. Moguri's own runs are told apart another
  way: the `http` hook sends the header `X-Managed-By-Moguri: $MANAGED_BY_MOGURI`
  with `allowedEnvVars: ["MANAGED_BY_MOGURI"]`, the Claude Agent harness sets
  that variable to `1`, and the listener drops a call whose header is `1` or
  whose session id Moguri bound. So the hook does fire for Moguri's own turns
  and costs them one local request each. The variable is not named
  `MOGURI_HARNESS` because no `MOGURI_*` variable reaches a harness.
- **A prompt goes through `claude --resume <id> --bg "<prompt>"`,** not
  `claude --resume <id> "prompt"`. Without a terminal the documented plain form
  sends nothing and exits with status 1. `--bg` continues a background session
  under the same id, or starts a copy and prints a `note:` line; Moguri records
  that as `copied`.
- **`claude agents --json --all`** is what the watcher runs, so finished
  background sessions keep their final state. `stopped` is a state of its own.
- **`PermissionRequest` carries no request id** (as the design assumed) and no
  `tool_use_id`. Moguri's id names the one open hook call.
- **A fork is named by Claude Code.** `--session-id` together with
  `--fork-session` is not documented, so the first turn of a taken-over chat
  starts with `--resume <id> --fork-session` and Moguri binds the id Claude
  Code reports.

### What is not possible, and what the code does instead

- **A stop for a session running in a terminal.** Claude Code documents no way
  in. `externalSessionActions` says so and the command is refused with the same
  words. A message works, see [Waking and steering](#waking-and-steering-d138).
- **Knowing that the terminal already answered.** Claude Code does not tell a
  pending hook that its request was answered elsewhere, other than by closing
  the connection. When it closes, the request expires as `closed`. Whether the
  terminal dialog is shown while the hook is pending is not documented, so
  with nobody connected to Moguri a request is not held at all.
- **Reading an organization's MDM or server-managed policy.** Only the
  file-based managed settings are checked before an install
  (`allowManagedHooksOnly`, `disableAllHooks`, `allowedHttpHookUrls`).
- **A version table.** There is no check of the Claude Code version at start.
  Each part turns itself off by what it sees: a listing that is not a JSON
  list, a transcript with no readable line, a command that exits non-zero.
  The reason is in `external.status` and in the command's error.
- **Editing the settings file without changing its layout.** A file written by
  a standard JSON tool keeps every byte outside Moguri's entries. A file with
  hand-made layout (inline objects, comments are refused) is rewritten with its
  own indentation and a warning in the preview; every key and value is kept.
  Removing the hook from a file nobody touched since restores its exact
  earlier bytes.

### Waking and steering (D138)

What a text sent from Moguri does depends on the session's state:

| Session | How it arrives | Command |
|---|---|---|
| Working | As `additionalContext` of the next `PostToolUse` or `PostToolUseFailure`, else at the next `Stop` | `external.note.queue` |
| Waiting for a permission | After the answer, as for a working one | `external.note.queue` |
| Idle, open in a terminal | The waiting hook ends with code 2, and Claude Code starts a turn with the text | `external.note.queue` |
| Background, or ended | `claude --resume <id> --bg "<text>"` | `external.prompt.send` |

**The waiting hook.** Next to the `http` handler, `SessionStart` and `Stop` get
a `command` handler with `asyncRewake: true`. Claude Code runs it in the
background and, when it exits with code 2, wakes the idle session and shows
Claude its stderr. The command is a few lines of `sh` in the settings file, so
the reviewed diff shows all of it. It calls the listener's `Wake` route with
`curl` and is held there for up to four minutes per call:

- `200` carries the text: print it to stderr and exit 2.
- `202` means nothing yet: ask again.
- No connection means Moguri is closed: try again after 15 seconds.
- Anything else ends it. A newer waiting hook of the same session gets the older
  one a `204`.

It also ends when the session's process is gone, when Moguri's header file is
gone (the hook was removed or the feature turned off), or after 24 hours. It
does nothing in Moguri's own runs. The token is read from a `0600` file in
Moguri's state folder, so it never shows in a process list.

### Starting a session (D158)

`external.start { projectId, text }` runs `claude --bg "<text>"` in the project's
folder. Claude Code owns the session from then on, like one started in a terminal: its
permissions, its worktree under `.claude/worktrees/` and its history.

- **Nothing is written first.** There is no record yet to attach an intent to. Moguri
  lists the sessions right after, finds the new one by the short id Claude Code
  printed, and returns its `id`. Without a match the result has no `id`.
- **A timeout is unknown, not failed.** The error says to look under External first.
- **The folder must be trusted.** Outside a terminal Claude Code can't ask, so it
  refuses; the error says to run `claude` there once.
- **Computer only,** like taking a session over: a phone is refused.
- **Codex** documents no way to start a detached session or to list running ones
  (checked 2027-01-02). A Codex session is started as a Moguri chat on
  [Codex Agent](agent-harnesses.md#codex-agent).

**Limits of waking.**

- **Only a session whose waiting hook is connected can be woken (D140).**
  `source.wakes` says so, and `externalMessageEffect` / `externalMessageHint`
  turn it into `continue`, `steer`, `wake` or `wait` for every client. A session
  that has not stopped since the hook was installed has no waiting hook yet: its
  message waits for the next prompt typed there.
- The Claude chat does not show a message that came through a hook, so Claude is
  asked to quote it at the start of its reply.
- A hook installed before this has no waiting part. `hooks.preview("install")`
  then reports `changes: true`; installing again adds it. Until the session's
  next stop after that, a message stays queued.
- A session idle for more than 24 hours is not woken. The message waits for its
  next prompt.
- Not installed on Windows, where the command would need Git Bash. A message
  there waits for the next prompt, tool call or stop.
- A subagent's tool call never takes the message: it is for the main session.
- Claude Code also has an inbox socket per session. Its documentation gives the
  sign-in line but not the format of a message, so Moguri does not use it.

### Not verified by running

No real Claude Code session was started, so these rest on the documentation
alone: that an unset variable listed in `allowedEnvVars` becomes an empty
header value, the deny answer of `PermissionRequest`
(`decision: { behavior: "deny", message }`, taken from the field table), the
`session_id: ""` of the first stream-json user message of a forked session,
that `--resume <id> --fork-session` finds a session from another folder, and
that a waiting hook that exits with code 2 wakes a real idle session. The tests
run that hook's own command from the settings file, without Claude Code.

### How the listener keeps others out

- **A web page.** The listener answers only `POST` to
  `/v1/external/hooks/<Event>` with `Content-Type: application/json`, the exact
  `Host: 127.0.0.1:<port>`, and the bearer token. Any `Origin` or
  `Sec-Fetch-Site` header is refused, there is no CORS answer and no
  `OPTIONS`, so a page cannot send the token header across origins, and a DNS
  rebinding name fails the Host check. Above all, no route on the listener
  answers an approval.
- **Another user's process.** It can reach the loopback port but needs the
  token, which is in the user's own Claude Code settings (a warning is shown
  when that file is readable by others) and in a `0600` file in Moguri's state
  folder. With the token it could post made-up activity or a made-up request.
  It still cannot approve anything: an answer is accepted only through the
  authenticated service API or a paired phone, and is written to the
  connection that asked.
- **The token itself** opens nothing else: the service API and the phone
  gateway refuse it.

### Known limits

- One fixed port per computer account: a second profile that installs the hook
  gets "port taken" and no live events until it uses another `hookPort`.
- Phones count as connected clients for the fast poll and for holding
  approvals only while their event socket is open.
- Activity is kept as events (at most 600 a minute), so a very busy external
  session grows the store like a busy Moguri session.
