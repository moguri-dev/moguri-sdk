# Agent harnesses: Claude Agent, Codex Agent and ACP agents

An agent harness runs the user's own installed coding agent inside a Moguri
session. Claude Agent runs unmodified Claude Code; Codex Agent runs the Codex CLI
through `codex app-server`; Antigravity Agent and Gemini CLI Agent run Google's
`agy acp` and `gemini --acp` over the Agent Client Protocol (ACP). The harness plans, calls its model and runs its own
tools. Moguri keeps the session, queue, event history, approvals, cancellation
records, worktree root and transcript. The design follows how
[T3 Code](https://github.com/pingdotgg/t3code) (MIT) drives Claude Code and Codex;
no T3 Code source was copied.

All harnesses share one worker IPC protocol (`agent-harness-protocol.ts`), one
process-group owner (`agent-worker-runtime.ts`), the same controller lifecycle and
the same `agent.*` events. Sections below describe Claude Agent first, then what
differs for [Codex Agent](#codex-agent) and the [ACP agents](#acp-agents-antigravity-agent-and-gemini-cli-agent).

## Boundary

| Moguri owns | Claude Code owns |
| --- | --- |
| Session, queue, drafts and the append-only event history | Step scheduling, model calls and compaction |
| An exact decision for every tool call, recorded with its actual actor | Tool execution after Moguri allows it |
| Stop requests, acknowledgement and terminal outcome | Its transcript under the user's Claude config directory |
| The Local root (project, managed worktree or bound Home) | `CLAUDE.md`, skills, plugins and settings it loads |

D05's Moguri-owned loop is unchanged. Claude Agent is a separate harness, so the
following stay explicitly unavailable for Claude Agent sessions rather than being
approximated:

- Kupo routing and every helper role (router, critic, decision, title, compaction,
  candidate, wind-down). `ModelRegistry.prepare` rejects Claude Agent IDs, and
  `routingModelReady` excludes them.
- Finite token/USD budgets, including profile and global caps. Claude Code makes
  its own model calls, so Moguri cannot reserve before each dispatch (D25).
- Sandbox and Remote envs, Autopilot, side, subagent, settings and
  multi-repository chats, and images on agents other than Claude Agent. Moguri model options never apply: selecting a harness
  model clears them, and clients show thinking and context as provider defined.
  A steer interrupts the turn (see Steering).
- Remembered grants for Claude Code tools. Each prompt is approved once.

## Authentication and terms

Moguri never installs Claude Code, never runs or ships a Claude binary bundled with
the SDK, and never reads, stores or passes on Claude credentials. The user signs in with Anthropic's own flow (`claude auth login`) in
their own terminal or after **Sign in to Claude Code**, which runs that command, or configures their own API key or cloud provider (Bedrock,
Vertex, Foundry) in their environment. Usage is billed to the user under their own
agreement. This follows Anthropic's
[authentication and credential-use policy](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use),
checked 2027-01-01, which permits an end user signing in to the unmodified Claude
Code binary with their own subscription. The Agent SDK overview separately says
third-party developers may not offer claude.ai login or rate limits without
approval; Moguri therefore has no login of its own. It starts the sign-in of the
user's unmodified Claude Code, which completes on Anthropic's page. Menus say
"Claude Agent", following the Agent SDK branding guidelines.

## Discovery

Claude Agent is off by default (`settings.claudeAgent.enabled`). Enabling it is the
user's consent to run their installed executable. Discovery then:

1. Resolves an explicit absolute `executablePath`, otherwise `claude` on `PATH`,
   then `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin` and `/usr/local/bin`.
2. Runs `claude --version` and requires at least 2.1.0.
3. Runs `claude auth status` and keeps only `authMethod` and the plan name
   (`subscriptionType`). Email and organization are discarded. Exit 1 or `none`
   means not signed in.

4. Reads the account's model list (below).

Probes start no session, MCP server, hook or model call. They have a 10-second
deadline and kill their own process group on timeout. Models become selectable
only after a successful probe against the current settings.

### Model list (protocol 145, D130)

`readClaudeModels` starts the installed `claude` in stream-json mode, sends one
`initialize` control request, takes `models` from the answer and ends the
process. No prompt is sent, so there is no model call and no saved session.
`CLAUDE_CODE_SAFE_MODE=1`, `disableAllHooks`, `--strict-mcp-config`, `--tools ""`
and `--no-session-persistence` keep hooks, plugins, MCP servers and session files
out. Hooks an administrator enforces through managed settings are Claude Code's
own rule and can still apply. The user's own settings are read, because
`availableModels` and similar settings change the list. A project's own
`availableModels` is not seen.

- **When.** On every refresh, at start, after an account change and after an
  update. The list belongs to the selected account.
- **Aliases.** `claude-agent.sonnet`, `.opus`, `.fable` and `.haiku` stay as they
  were: the alias is passed to `claude --model`, so it follows the newest
  version. Its name shows the version it runs now ("Claude Agent / Opus 5.6")
  and `resolvedModel` the exact name. A family the list has nothing for is not
  offered, but its ID stays valid.
- **Exact versions.** `claude-agent.<name>` is passed unchanged. One with a newer
  version in its family has `older: true`.
- **Pinned and gone.** A turn on an exact version the last list does not have is
  refused (`claude_agent_model`) before anything starts. While it runs, Claude
  Code's model fallbacks are off (`CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK`,
  empty `fallbackModel`), and the turn ends with an error if Claude Code reports
  another version.
- **No list.** An old Claude Code, a timeout or an answer that cannot be read
  leaves exactly the four aliases; `installation.modelsDiagnostic` says why.

### Signing in (protocol 151, D153)

`harness.sign_in` runs `claude auth login` with the environment of the selected
account. Claude Code opens the browser, and keeps the credentials itself. Moguri
reads only how the command ended, never keeps its output (it names the sign-in
page), and then runs the probe above again for every profile on this install.

- It waits 10 minutes for the user. `cancel: true` ends it earlier, and so does
  closing Moguri.
- It is refused in a container and on Linux without a desktop session, because no
  browser can open there. The message names the command to run instead.
- A phone may not start it: the browser would open on the computer.

### Updating Claude Code (protocol 145, D130)

The provider's `installation` holds the installed version and the newest release
of its channel, read from
`https://downloads.claude.ai/claude-code-releases/<latest|stable>`. The request
carries nothing about the user. It is not made when `DISABLE_UPDATES` or
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set.

The install type comes from where the resolved executable lies:

| Install | Moguri runs | Channel |
| --- | --- | --- |
| Native installer, npm | `claude update` | `autoUpdatesChannel` in the user's settings |
| Homebrew cask `claude-code` | `brew upgrade --cask claude-code` | stable |
| Homebrew cask `claude-code@latest` | `brew upgrade --cask claude-code@latest` | latest |
| WinGet | `winget upgrade Anthropic.ClaudeCode` | latest |
| apt, dnf, apk | nothing: needs administrator rights, the command is shown | `autoUpdatesChannel` |
| Anything else (pnpm, a custom launcher) | nothing, with the reason | |

The native installer is recognised in both of its layouts: a version file in
`versions/`, and from 2.1.358 a link there into `versions/bundles/`. All its
versions count as one install.

`harness.update` starts it and returns; the snapshot then shows progress and the
result. What else runs matters like this (D139):

| Running | Native installer | npm, Homebrew, WinGet |
| --- | --- | --- |
| A Claude Agent chat of Moguri, in any open profile | waits, then updates (`update.waiting`) | the same |
| Claude Code sessions outside Moguri | never matter, and are not even listed | the user is warned (`claude_update_sessions`) and may update anyway |
| Claude Code cannot list its sessions | never matters | the same warning (`claude_update_unlisted`) |

"Anyway" is `confirmNoSessions: true`. The native installer adds a version beside
the others and moves a link, so an open session keeps the version it started
with. The others replace files, and an open session may miss them until it is
started again. No Claude Agent turn starts during an update. Success is
judged by the version Claude Code reports afterwards, not by the updater's exit
code alone. A failure keeps the end of the updater's output. The version and
models are then read again in every profile on that install, and the sessions
outside Moguri are listed again. An updater still
running when Moguri quits is left to finish.

`settings.claudeAgent.autoUpdate` is off by default. When on, an outdated Claude
Code is updated after a check (every refresh and every 6 hours). It waits for
Moguri's own chats, and never takes the "anyway" by itself: with sessions open on
an install whose files are replaced it logs how many and tries again after 10
minutes. A release that failed is not tried again until Moguri restarts.

An update made outside Moguri is noticed within 30 seconds, by looking at the
program file only, and at once when a pinned model is refused. A saved path to one
version stays on it after every update; `claudeFixedVersion(path)` finds that and
names the launcher to use instead.

## Turn lifecycle

Each Moguri turn runs one owned worker process (`claude-agent-worker`) with one
long-lived streaming session:

1. The controller commits `agent.session_bound` when the harness reports its
   initialized native session, with the native session ID, transport, executable
   path/version, `authMethod` and canonical root. A harness that exits before
   initializing binds nothing, so nothing can be resumed from it. A turn uses
   `--resume` only when an earlier turn proved the same harness started
   that native session (a response or result was recorded) on the same root, and
   no other model turn, rewind, context change, control turn or steer has changed
   Moguri's history since. Otherwise it starts a new native session with
   `--session-id`, so a crashed first turn or a discarded history is never resumed.
2. A new native session in a Moguri session with earlier history receives that
   text transcript (at most 64 KiB, one copy per response) as labelled context. It
   grants no permissions. Every text attachment is written into the prompt, with
   files, folders, sessions and GitHub text marked as untrusted content and
   documents with their page or cell references. A prompt over 900 KiB, or an
   image for an agent that can't read images, is refused when it is sent (D105).
3. The worker spawns Claude Code in its own process group with a curated
   environment: shell basics plus `ANTHROPIC_*`, `CLAUDE_*`, cloud-provider and
   proxy variables. Moguri tokens never reach it. `USER` and `LOGNAME` fall back to
   the service's OS account when the service itself was started without them, because
   Claude Code finds its keychain sign-in by account name.
4. A `PreToolUse` hook answers `ask` for every tool, so the user's Claude allow
   rules cannot bypass Moguri. Each `can_use_tool` request becomes a Moguri
   approval. `AskUserQuestion` is disallowed, so Claude asks in text instead.
5. Assistant text streams as `assistant.delta`; each response is retained as
   `agent.message` (text-only context for later Moguri models). Tool requests,
   decisions, starts and results use the existing `tool.*` events with
   `call.harness = "claude-agent"`. Harness tool results stay out of Moguri model
   context.
6. Claude Code's result becomes `agent.usage`, then the worker closes input,
   confirms the process exited and reports the terminal outcome.
7. Claude Code repeats `system/init` for its own internal follow-up turns. A
   repeated init for the bound native session is ignored; an init for a
   different native session fails the turn.
8. On a chat's first turn, while the title is still the factory title, the
   worker first runs one separate tool-less `claude -p` call with the same model
   (`--tools ""`, `--max-turns 1`, `--no-session-persistence`) and the chat-title
   prompt, and waits up to 20 seconds for it before Claude Code starts on the
   request. A valid title becomes `agent.title_reported` (protocol 128), which
   may land before the native session is bound. It costs a few tokens, which
   join the harness usage estimate. A slower naming call keeps running alongside
   the turn; a failed one is logged with its stderr tail and never fails the
   turn; a user rename always wins.
9. Attached PNG images go to Claude Code as base64 image blocks ahead of the
   prompt text in the same user message.
10. Harness usage (`agent.usage`, `agent.title_reported`) never becomes a chat
   notice. Retained telemetry folds it into the session and turn estimates:
   tokens (cache read/write included), the harness's USD estimate and its model
   calls (`harnessCalls`), which clients show in the pricing panel and turn
   information.
11. Context filling (D96). Each main-agent assistant message carries the API
   call's usage; the last one (input, cache reads, cache writes and output)
   becomes `agent.usage.contextTokens`, and the result's
   `modelUsage[<main model>].contextWindow` becomes `contextWindow`. Subagent
   calls never count. A `system/compact_boundary` message (automatic or
   `/compact`) becomes `agent.compacted { trigger, preTokens }` at once and
   clears the known filling until the next call. Both fold into
   `Session.agentContext`.

### Tool preference

Every harness gets Moguri's work rules with its instructions
(`MOGURI_HARNESS_WORK_RULES`): read, search and list files with the harness's
native tools (Claude Code's Read, Grep and Glob) or tools Moguri exposes, not
shell `cat`, `sed`, `awk`, `grep`, `find` or `ls`; create and change files with
native file tools; keep the shell for builds, tests, git and programs.

### Sessions in other projects (protocol 131, D91)

The rules also say: when work belongs to another repository, start a linked
session there with `start_project_session` and follow its result with
`wait_session`; never edit another repository from this session; ask the user
to import a project only when the tool reports it is not in Moguri.

Each turn the worker serves an MCP server named `moguri_session` on a unix
socket in a private temporary folder and hands the harness a stdio bridge
(`dist/harness-mcp.mjs`, or `harness-mcp.ts` from source): Claude through
`--mcp-config` or the SDK `mcpServers` option (a 60 minute tool timeout), Codex
through the single config key `mcp_servers.moguri_session`, ACP agents through
`mcpServers` in `session/new`. Its tools are `start_project_session`,
`wait_session` (up to 5 minutes per call), `session_context` and
`session_control` (`dispatch` or `stop`). A Local group chat also gets
`open_pull_requests`
([D111](decisions.md#d111-a-group-chat-opens-a-draft-pull-request-per-repository-and-one-chat-can-orchestrate-the-group)). A writable chat outside a group also gets `create_repository`, which
always asks and is the only way a chat creates a repository and moves under it
(protocol 137, [repository-creation.md](repository-creation.md)); the work rules
tell the agent to use it instead of `gh repo create`. An Ask Moguri chat also gets
`moguri_diagnostics`, `moguri_report` and `moguri_github`, even when it is
read-only, and may run commands that only read its folder; no other chat can
(D108, D155).

A call runs only after Moguri approved that exact call through the harness's
normal permission request. The policy subject is the same as for Moguri's own
loop: `start_project_session` asks unless the user's prompt for this turn names
that project (D111), and deny rules win. Codex asks
through an MCP elicitation, which Moguri accepts only for its own server and
only after its own review; other servers' elicitations are declined. An ACP
agent may ask twice in Manual. The calling turn keeps running, and the draft
is never read or changed. If the group session cannot start, the child is a
single-project session and the tool result says so.

### Group chats (D97, D101)

Every harness runs a Local group chat whose members all have their own
worktree, with the chat's folder as its working directory and the repository
list, branches and authorization in its instructions. A path is authorized as
the member it falls in; a command or search without a path is checked as every
member. Codex also gets the members' common Git folders as writable sandbox
roots. A group with a non-Git member stays on Moguri's own loop.

The instructions also list each member's own instruction files (`AGENTS.md` and
the harness's own), because a harness only loads those of its working directory.
In the orchestrator of a project group (D111) they explain what it may do with
the group's other chats. A steered task interrupts a harness turn and continues
in the same harness session, as a user's steer does.

### Usage limits (protocol 131, D92)

Claude Agent reports `rate_limit_event`; Codex Agent ends the turn with
`usageLimitExceeded` and the worker then reads `account/rateLimits/read` (10
second bound). The worker sends `agent.limit` before the result, and the
service records a `limit` interruption that continues the chat after the reset
([interrupted chats](interrupted-sessions.md#usage-limits-protocol-131-d92)).
ACP agents report no structured limit, so their chats wait for the user.

### Plan usage (protocol 134, D104)

Workers forward the limits a harness reports while it works as
`agent.plan_usage`, and `apps/service/src/plan-usage.ts` keeps the latest of
each in memory for `Snapshot.planUsage`. Its 5-hour and weekly account windows
also fill `Snapshot.harnessPlanLimits` for the Budget label.

| Subscription | Source | Read when |
| --- | --- | --- |
| Claude | `rate_limit_event`: 5-hour, weekly, and weekly Opus, Sonnet and Fable (`seven_day_overage_included`) limits. A 0 to 1 fraction is scaled to a percent. Paid overage is ignored. Plan name from `claude auth status`. | During Claude Agent turns |
| Codex | `account/rateLimits/read` and `account/rateLimits/updated`. Limits other than `codex` are for one model. | When Codex Agent becomes ready, during turns, on refresh |
| Antigravity | The text answer to `/usage`, sent only when `available_commands_update` lists it. The account address is removed. | On refresh |
| Gemini CLI, GitHub Copilot, Sign in with ChatGPT | None | Never, shown as unknown |

A refresh uses a separate bounded process, starts no thread and makes no model
call. A failed read keeps the earlier values and records the reason
([D104](decisions.md#d104-plan-usage-comes-from-each-agents-own-supported-report)).

Protocol 144 keeps the values per harness and account. `Snapshot.planUsage` is
the selected account's entry, and `Snapshot.planUsageAccounts` adds the other
accounts of Claude Agent and Codex Agent, each with `accountId`,
`accountLabel`, `checkedAt` and `readBy`. Other Codex accounts are read on
refresh and every 30 minutes; a Claude account only while it runs a turn
([harness accounts](harness-accounts.md), D128).

### Accounts (protocol 144, D128)

| Harness | Several accounts | How |
| --- | --- | --- |
| Claude Agent | Yes | `CLAUDE_CONFIG_DIR` points Claude Code at the account's folder |
| Codex Agent | Yes | `CODEX_HOME`; kept apart for file credential storage, not documented for keyring storage |
| Antigravity CLI, Gemini CLI, GitHub Copilot | No | No documented way; one account, with the reason in the snapshot |

The variable is added to the harness environment for the probe, the turn and
the limit read of that account, and to nothing else
([harness accounts](harness-accounts.md)).

### Steering

A steer on a running harness turn interrupts it and sends the steer as the next
prompt with a note asking the agent to continue the interrupted work afterwards.
The interrupted native session is resumed when the usual resume rules allow it.

### Ultracode (protocol 141, D125)

Ultracode is a Claude Code setting, not an effort level: with it on, Claude
plans a workflow of subagents for each substantive task, at whatever effort the
session runs at. It draws more on the user's plan, because one request runs
many agents.

- **Control.** `controls.ultracode` (optional boolean, absent is off). Only a
  model with `ModelInfo.ultracode` accepts `true`: every Claude Agent alias.
  Any other model is refused with `ultracode_model` (409). Choosing another
  model drops the control, and a saved default never reaches a model that
  lacks it. Clients show the toggle only for a model with the flag. Change it
  with `sessions.ultracode(sessionId, on)`, `/ultracode on|off` (no argument
  shows the state) or the queueable `ultracode` control during a turn. A phone
  may choose it (`PHONE_CONTROL_KEYS`).
- **What Claude Code receives.** The start frame carries `ultracode: true`.
  `claudeFlagSettings(start)` builds one settings object that both transports
  send: `--settings {"ultracode":true}` for `stream-json` and `settings: {
  ultracode: true }` for the Agent SDK, which passes the same argument. A later
  setting joins that object, so there is never a second `--settings`. It sits on
  top of the user's own settings files (`--setting-sources user,project,local`
  is unchanged). With the control off nothing is passed, so a user who set
  `"ultracode": true` in their own Claude settings keeps it.
- **Never a prompt keyword or `--effort ultracode`.** The `ultracode` keyword
  only fires for input a human typed, not for `-p` or SDK messages, and
  `--effort ultracode` also forces `xhigh`.
- **Version floor.** Claude Code 2.1.284 is the first version where the setting
  toggles Ultracode without changing the effort level
  (`ULTRACODE_CLAUDE_CODE_VERSION`). On an older install a turn with Ultracode
  on fails before Claude Code starts (`claude_agent_ultracode`), with a notice
  to update Claude Code or turn Ultracode off. It is never dropped silently.
  Chats without Ultracode run as before on any supported version.
- **Claude Code's own limits.** Ultracode is unavailable when the user turned
  workflows off (`disableWorkflows`, `CLAUDE_CODE_DISABLE_WORKFLOWS=1`) or the
  account's model lacks `xhigh` effort. Moguri cannot see either, so Claude
  Code decides and the turn runs without a workflow.
- **The `Workflow` tool.** In `-p` and SDK sessions a `Workflow` call goes
  through the session's ordinary permission evaluation, so it reaches Moguri
  as any other tool: `can_use_tool` (or `canUseTool`), subject
  `claude:Workflow`, one approval. No allowlist drops it. A read-only session
  denies it, as it denies every tool that is not a read. A tool rule for
  `claude:Workflow` or `*` and a default deny apply first; otherwise Manual
  and Guided ask, and Autonomous approves it like other harness tools. Its subagents' tool
  calls are separate approvals, one at a time. There is no dedicated workflow
  view; the call shows as a generic tool call.
- **Effort is still provider defined.** Claude Agent models keep
  `thinkingLevels: []`; this change does not make effort selectable for them.

Sources checked on 2026-12-26: `code.claude.com/docs/en/model-config`,
`/workflows` and `/agent-sdk/typescript`, plus the `settings` option and
`ultracode` key in `@anthropic-ai/claude-agent-sdk` 0.3.325, rechecked in 0.3.358.

### Approval policy

Claude tools map to the closest Moguri policy subject so existing hard denials,
path scope and explicit delegations apply: `Bash` to `run_command`, edit tools to
`write_file`, `Read` to `read_file`, search tools to `find_files`, todo tools to
`task_progress` and web tools to `web_fetch`/`web_search`. Any other tool
(subagents, MCP, plan exit) uses the subject `claude:<ToolName>`, so tool rules
for that name or `*` and a default deny apply before autonomy.

- Manual and Guided: reads inside the root are allowed by policy. Edits, commands
  and unmapped tools (subagents, MCP, plan exit) need an actual user decision.
  Moguri's native file safeguards do not cover Claude Code edits, so they are
  never auto-allowed by native policy.
- Autonomous: the user's explicit session delegation approves calls, but hard
  denials still win. Commands that run scripts or dynamic executables, which
  Moguri's own tools route through script review, need an actual user decision
  for that one call; this applies only when the script guard is the sole reason,
  never over an explicit, exact-command or default deny.
- A tool result for a call Moguri never approved is recorded as `unconfirmed` and
  settles the turn as partial.
- Permission-only prompts such as `SandboxNetworkAccess` (Claude Code asking to
  let a sandboxed command reach a host) get a fresh id and never a `tool_use` or
  `tool_result`. They go through the same review, and the worker then records
  Moguri's decision as their result: `completed` when allowed, `denied` when not.
  Any effects belong to the command that asked, so an allowed prompt never
  leaves the turn partial or blocks archiving and deleting the chat.
- Read-only sessions run Claude in `plan` mode and deny every non-read tool. A
  switch to read-only during a turn applies to every later approval in it.
- Paths outside the root are denied. Approvals are serialized; a second
  concurrent request waits.
- One exception: Claude may `Read`, `Glob`, `Grep` or `LS` its own output for the
  bound native session, recorded as policy rule `harness-output:<nativeSessionId>`.
  That is exactly `<CLAUDE_CODE_TMPDIR or /tmp>/claude-<uid>/<project slug>/<native session>/tasks/`
  (background task output) and `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<project slug>/<native session>/tool-results/`.
  The slug is the root with every non-alphanumeric character replaced by `-`. The path
  must stay inside both lexically and after symlinks; absolute or `..` glob patterns,
  other sessions' folders, writes and commands keep the normal outside-root denial.

### Stop and recovery

Stop records `turn.stop_requested`, the worker acknowledges, sends Claude Code's
`interrupt` control request and escalates to `SIGTERM`/`SIGKILL` of its process
group at 2.5 and 3.5 seconds. The controller's existing 5-second escalation still
applies. After every turn, including normal exits, the worker terminates any
processes still in Claude Code's process group (`SIGTERM`, then `SIGKILL`); only
`ESRCH` confirms cleanup, otherwise the turn is partial. Processes that detach into
their own process group are outside this boundary. A stopped or failed turn never becomes completed. A tool approved but
without a result settles the turn as partial.

If the service exits, the worker sees its control channel disconnect and kills the
Claude process group. Restart never resumes an interrupted Claude turn
automatically: the next user prompt resumes the native session with a fresh turn.

## Transports

Both transports launch the same user executable, use the same normalizer and
produce identical events. Choose one in Settings / Model providers.

| Transport | Tradeoffs |
| --- | --- |
| `sdk` (default) | Anthropic's `@anthropic-ai/claude-agent-sdk`, as T3 Code uses. Typed, maintained by Anthropic and tracks Claude Code protocol changes. Proprietary terms; Moguri pins it as a devDependency bundled into the worker, and overrides its optional per-platform Claude binaries (about 347 MB each) with an empty stub. `spawnClaudeCodeProcess` keeps process ownership in Moguri. |
| `stream-json` | Moguri speaks Claude Code's `--input-format stream-json` control protocol directly (`initialize`, `can_use_tool`, `hook_callback`, `interrupt`), as Anthropic's SDKs do internally. No SDK code is involved. The wire format is the SDK's internal protocol, not a public stability promise, so a Claude Code upgrade can break it before the SDK path. |

Both transports pass the session tools and settings on Claude Code's command line
(`--mcp-config`, `--settings`). The SDK can send them over stdin instead, and does
so by default for MCP servers since 0.3.333, but a Claude Code older than 2.1.326
(servers) or 2.1.327 (settings) then ends the session at startup. Moguri supports
Claude Code from 2.1.0, so the worker sets `mcpServersDelivery` and
`settingsDelivery` to `argv`. The command line can be read by other users of the
machine, so nothing secret may go into either value: today they hold the bridge
command, a socket path in a private folder, `ultracode` and `fallbackModel`.

## Codex Agent

Codex Agent runs the user's own Codex CLI (`codex app-server`, the
[documented integration surface](https://developers.openai.com/codex/app-server)
for rich clients) with the user's own `codex login`, either Sign in with ChatGPT or
an API key. It follows T3 Code's existing-login path. T3's managed mode, which
installs Codex and brokers its tokens, is not implemented: Moguri never installs
Codex and never reads, stores or refreshes Codex credentials. The same limits as
Claude Agent apply (Local, Unlimited, single-root text chats, no Autopilot,
no steering).

### Discovery

Codex Agent is off by default (`settings.codexAgent.enabled`). Discovery resolves
an explicit absolute `executablePath`, otherwise `codex` on `PATH`, then
`~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. One bounded app-server
session (15 seconds, own process group) runs `initialize`, `account/read` and
paginated `model/list`; it starts no thread and makes no model call. The version
comes from the initialize user agent. Only the login kind is kept (`chatgpt`,
`api_key` or `third_party` for a configured custom provider); the account email is
discarded. No account means not signed in. Every listed, non-hidden model
becomes `codex-agent.<model>`.

Codex Agent is blocked when the profile's default tool decision is deny, because
Codex can run some commands without asking (see below) and that policy could not
be enforced beforehand.

### Turn lifecycle

1. The worker spawns `codex app-server` in its own process group with a curated
   environment (shell basics plus `CODEX_*`, `OPENAI_*`, `AZURE_OPENAI_*` and proxy
   variables), then performs the `initialize`/`initialized` handshake.
2. A new thread uses `thread/start`; a resumable earlier thread uses `thread/resume`
   with the same rules as Claude Agent. Both set `approvalPolicy: "untrusted"`,
   `approvalsReviewer: "user"`, the `workspace-write` sandbox (`read-only` for
   read-only sessions) and the config override `web_search: "disabled"`. Codex
   assigns the thread ID; the worker reports it once the thread is open, and only
   then is `agent.session_bound` committed.
3. `turn/start` sends the prompt with `sandboxPolicy` `workspaceWrite` or `readOnly`,
   both without network access.
4. Codex items become Moguri steps: agent text and reasoning accumulate until a
   tool item (command, file change, MCP call, web search) closes the step with its
   tool call. A command approval can arrive before its `item/started`, so the
   approval itself can introduce the call.
5. `item/commandExecution/requestApproval` and `item/fileChange/requestApproval`
   become Moguri approvals and are answered `accept`, `decline` or (when stopping)
   `cancel`, never `acceptForSession`. Permission requests are answered with no
   permissions, MCP elicitations are declined, and every other server request is
   refused.
6. `thread/tokenUsage/updated` totals become `agent.usage` (no cost estimate).
   Stop sends `turn/interrupt`, then the same process-group escalation as Claude.

### Approval policy

Codex calls map to Moguri subjects: `command` to `run_command`, `file_change` to
`write_file` for every changed path, `web_search` to `web_search` and anything
else (MCP tools, subagents) to `codex:<name>`. A file change whose paths Codex did
not disclose always needs a review. The Claude rules for native file safeguards,
script commands, Autonomous and read-only sessions apply unchanged.

The app-server protocol still accepts `untrusted` after Codex 0.149.0 retired it
as a `config.toml` value ([openai/codex#39630](https://github.com/openai/codex/pull/39630),
checked 2026-11-16). Since 0.149.0 it asks for every command unless the user's own
Codex exec-policy rules allow it; earlier versions also ran a built-in known-safe,
read-only command list (for example `cat`, `ls`, `rg`) without asking. Moguri
cannot pre-empt either. When such a result arrives, Moguri adopts it as completed
only if every command action is a recognized read, list or search inside the root
that Moguri's own read policy allows without review, and no exact-command denial
matches; the record says Codex ran it without asking. Any other tool Codex ran
without asking (an exec-policy-allowed command, an MCP call) is recorded as
`unconfirmed` and settles the turn as partial.

## ACP agents: Antigravity Agent and Gemini CLI Agent

Antigravity Agent runs the user's own Antigravity CLI (`agy acp`, which Google
[documents for ACP clients](https://antigravity.google/docs/cli/acp/)) and Gemini
CLI Agent runs the user's own Gemini CLI (`gemini --acp`, Apache-2.0). Both speak
the stable ACP version 1 over one Moguri-owned client: newline-delimited JSON-RPC
2.0, reusing the Codex app-server line client with the `jsonrpc` field (D79). The
`@agentclientprotocol/sdk` package is not used, so nothing new is bundled. The
design follows T3 Code's Antigravity driver and its ACP registry entry for Gemini
CLI; no T3 Code source was copied.

### Authentication and terms

Moguri never installs either CLI, never calls ACP `authenticate`, never starts or
relays a Google sign-in and never reads, copies or refreshes their tokens. The
user signs in with Google's own flow by running `agy` or `gemini` in their own
terminal (a Gemini API key can live in the CLI's own `~/.gemini/.env`). Moguri
never calls Antigravity or Cloud Code Assist endpoints and identifies itself as
`moguri` in `clientInfo`, never as another editor. This follows the
[Antigravity Additional Terms](https://antigravity.google/terms) §6, checked
2026-11-25, which forbids third-party software accessing the service with
Antigravity OAuth: Moguri only launches Google's unmodified CLI, which owns its
sign-in, as Google's ACP documentation describes for editors.

The agent's environment is an allowlist: shell basics plus proxy and certificate
variables, and `NO_BROWSER=true`. Ambient Google credentials (`GEMINI_API_KEY`,
`GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT` and the
like) never reach it, so a variable can't silently change the signed-in account.

### Discovery

Both are off by default (`settings.antigravityAgent.enabled`,
`settings.geminiAgent.enabled`). Discovery resolves an explicit absolute
`executablePath`, otherwise `agy` or `gemini` on `PATH`, then `~/.local/bin`,
`/opt/homebrew/bin` and `/usr/local/bin`. One bounded probe (30 seconds, own process
group, an empty temporary directory) runs `initialize` and `session/new`; it sends
no prompt. The version comes from `initialize`'s `agentInfo`; Antigravity CLI must
be 1.5.0 or newer, the first version T3 Code supports. ACP's `auth_required`
(`-32000`) means not signed in. Models come from the session's `model` config
option or the legacy `models` block and become `antigravity-agent.<model>` or
`gemini-agent.<model>`; an agent that lists none offers its own default.
Antigravity can serve other labs' models, which keep their own lab (D56).

Both are blocked when the profile's default tool decision is deny, because the
agent decides which tools ask for permission and typically reads files without
asking.

### Turn lifecycle

1. The worker spawns the CLI in the session root in its own process group and
   sends `initialize` with no file-system or terminal capabilities, so the agent
   uses its own tools and asks permission for them.
2. A resumable earlier session uses `session/load` when the agent advertises
   `loadSession`, with the same resume rules as Claude Agent; the history it
   replays is ignored. Otherwise `session/new` starts a session whose ID the agent
   assigns, and `agent.session_bound` is committed once it exists.
3. A model other than the session's current one is selected with
   `session/set_model`, or `session/set_config_option` where that is missing. If
   selection fails, nothing is sent and no other model is substituted.
4. ACP has no system prompt, so a new session's first `session/prompt` carries
   Moguri's instructions in a `<moguri-instructions>` block before the request.
5. `agent_message_chunk` and `agent_thought_chunk` updates become text and
   reasoning; a `tool_call` closes the step with its call. Each
   `session/request_permission` becomes a Moguri approval answered with the
   agent's `allow_once` or `reject_once` option, or `cancelled` while stopping.
   Moguri never selects an `allow_always` option. Every other client method
   (file system, terminals, elicitation) is refused.
6. `PromptResponse.usage` becomes `agent.usage` for that prompt, with a
   `usage_update` USD cost as the agent's own estimate. Stop sends `session/cancel`,
   then the same process-group escalation as Claude.

### Approval policy

ACP tool kinds map to Moguri subjects: `read` to `read_file`, `search` to
`find_files`, `edit`, `delete` and `move` to `write_file` for each disclosed
location, `execute` to `run_command` with the raw command and `fetch` to
`web_fetch`. Any other kind becomes `acp:<kind>`. An edit or read without
disclosed locations, or a command without its command line, always needs a
review. The Claude rules for native file safeguards, script commands, Autonomous
and read-only sessions apply unchanged; read-only sessions allow only `read`,
`search` and `think`.

A tool the agent ran without asking is adopted as completed only when it is a
`read` or `search` whose every disclosed path Moguri's read policy allows without
review, or a `think` step; the record says so. Any other unrequested tool is
`unconfirmed` and settles the turn as partial.

## Events and migration

Migration 108 adds `claude_agent_harness_schema` (its name predates Codex) and new
events `agent.session_bound`, `agent.step_started`, `agent.message` and
`agent.usage`, each carrying `harness: "claude-agent" | "codex-agent"`.
`agent.message` retains a context blob through the normal encrypted retention
grants. Pre-108 lineages cannot contain these events, harness settings or harness
tool calls. Claude Code and Codex usage totals are the harness's cumulative session
values; a harness's USD figure is its own estimate and never enters the Moguri
budget ledger or a billed field.

Migration 124 (D79) adds `antigravity-agent` and `gemini-agent` to `harness`, the
`acp` transport and the `hosted_cloud_acp_schema` marker; pre-124 lineages cannot
contain ACP sessions, ACP tool calls or ACP harness settings. ACP usage is the
prompt's own usage, not native-session totals.

## Tests

`tests/claude-agent.test.ts` drives both transports against a generated
`tests/fixtures/fake-claude.mjs` that speaks the control protocol. It never
contacts Anthropic or reads credentials. Coverage includes stream normalization,
policy mapping, environment curation, approval and denial, resume, stop and
process-group cleanup, hard denials over the script exception, unapproved
results, allowed and denied sandbox network prompts followed by archive, resume safety, transcript handoff, pasted text, missing sign-in, the oldest supported
Claude Code on the SDK transport and the 108 migration.

`tests/claude-models.test.ts` and `tests/claude-model-list.test.ts` cover the model
list, pinned versions and updates with a generated `claude` whose list, version
and updater change. `tests/claude-ultracode.test.ts` covers Ultracode: the settings argument with
and without it on both transports, the start frame from the chat's controls,
the version floor, refusal on other models, `/ultracode`, the queued control and
the phone control key. No real Claude Code session runs in any test.

`tests/codex-agent.test.ts` drives a generated `tests/fixtures/fake-codex.mjs`
that speaks the app-server protocol without contacting OpenAI. Coverage includes
item grouping, approval-first commands, autonomous read reconciliation, policy
mapping, environment curation, thread start and resume parameters, decline,
unapproved MCP results, failure, stop with process-group cleanup, missing sign-in
and default-deny blocking.

`tests/acp-agent.test.ts` drives a generated `tests/fixtures/fake-acp.mjs` that
speaks ACP without contacting Google or reading credentials. Coverage includes
update grouping, permission-first calls, policy mapping, the environment
allowlist (ambient Google credentials are dropped), model discovery and
selection, session load with ignored replay, once-only permission options,
rejection, unrequested tools, stop with process-group cleanup, missing sign-in
without `authenticate`, the Antigravity minimum version, default-deny blocking
and the 124 migration and restart.
