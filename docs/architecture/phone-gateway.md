# Phone gateway

Protocol 127, decision D86; terminals and notifications in D99, session panes
and notification content in D109, session options, Ask Moguri and attachments
in D113 (protocol 137). The phone gateway lets the Moguri mobile client
(moguri-dev/moguri-mobile-client) steer sessions from a phone without ever
holding the main service token.

## Topology

```
phone (PWA) --HTTPS--> Tailscale Serve (https://<device>.<tailnet>.ts.net)
                          --> 127.0.0.1:<port>  phone gateway (off by default)
                                 --> same command, receipt, snapshot and event paths as the main listener
```

The user turns it on, allows their Tailscale login and runs the command the
status shows, for example `tailscale serve --bg --https=443 http://127.0.0.1:47831`.
Moguri never runs it and never uses Funnel.

The default port is 47831. It was 47821 until 0.35.1, which Fire Tools also uses
by default. macOS lets both listen (Moguri on loopback, Fire Tools on every
interface), so the Tailscale address showed Fire Tools whenever Moguri was not
running. A port that was already saved stays as it
is; to change it, set another port and run the new command.

## SDK and clients

| Surface | Contract |
|---|---|
| `application.phone.status()` | Query `application.phone.status`: settings, live listener or bind diagnostic, this profile's devices (no token digests), pending code expiry and the `tailscale serve` command. |
| `application.phone.configure(changes, expectedRevision)` | Command `application.phone.configure` with `enabled`, `port` and/or `allowedLogins`. Turning it on needs at least one login. Turning it off, or removing a login, closes the affected phone sockets. |
| `application.phone.pair()` | Command `application.phone.pair`: a one-time `ABCD-2345` code for this profile, valid five minutes. Only the live reply has the code. |
| `application.phone.revoke(deviceId)` | Command `application.phone.revoke`; closes that phone's sockets at once. |
| `/phone [status\|on\|off\|allow LOGIN\|disallow LOGIN\|port NUMBER\|pair\|devices\|revoke DEVICE_ID]` | The same actions for the TUI and desktop command box. |

The phone itself never uses these commands; they are refused by its scope.

## Phone routes

All `/phone/v1/*` requests need an allowed `Tailscale-User-Login`. After pairing
they also need `Authorization: Bearer <device token>` and
`X-Moguri-Profile: <paired profile>`.

| Route | Purpose |
|---|---|
| `POST /phone/v1/pair` | `{ code, deviceName, protocolVersion }` → `{ deviceId, token, profileId, protocolVersion }` |
| `GET /phone/v1/snapshot` | The paired profile's whole snapshot, unfiltered (see "Snapshot") |
| `POST /phone/v1/commands` | A `CommandEnvelope` within the phone scope (`PHONE_COMMAND_TYPES`, below); anything else is refused with `phone_scope` before schema validation. The body is at most 1 MiB, or 12 MiB plus 64 KiB for `attachment.image.add` and `attachment.upload.add` (`body_limit`, 413) |
| `POST /phone/v1/command-receipt` | The exact receipt of a phone-scope command |
| `POST /phone/v1/device/revoke` | The phone unpairs itself |
| `POST /phone/v1/query` | One allowlisted read (`PHONE_QUERY_TYPES`, below); anything else is refused with `phone_scope` before schema validation |
| `POST /phone/v1/query-cancel` | `{ requestId }` of a read this phone sent with `X-Moguri-Query-Id`; a closed connection cancels it too |
| `POST /phone/v1/terminal` | Keystrokes or a resize for a terminal of the paired profile |
| `WS /phone/v1/notifications` | Notifications for a native app, with catch-up after a reconnect |
| `WS /phone/v1/events` | `authenticate` frame, then replayed events, `ready`, `event` and `invalidate` frames |
| `GET /*` | The built mobile client from `ServiceOptions.phone.staticDir` (`MOGURI_PHONE_CLIENT_DIR`, which the client launcher passes to a service it starts, or `Contents/Resources/moguri-phone` in the app); unknown paths fall back to `index.html`, and nothing outside that folder is served |

### Phone command scope

The list matches the mobile client's `src/gateway/scope.ts` and is enforced on
both sides with the same per-field refusals (`phone_scope`, 403):

| Command | Allowed fields and refusals |
|---|---|
| `session.create` | `projectId`: an existing project ID or `null` for a free chat. `overrides` with the session options below. `reference: "moguri"` with `projectId: null` starts Ask Moguri. Any other field (title, workspace mode, groups, folders) is refused. |
| `session.configure` | The session options below, at the session's exact `expectedRevision`. `rememberModelSelection` is refused. |
| `draft.save` | As on the computer, with attachments the service captured (see "Attachments"). |
| `message.send` | As on the computer. A draft that is a refused slash command (see "Slash commands") is refused. |
| `queue.add` | Queue a prompt or slash command without the shared draft. `client` is refused; the gateway records the device as provenance. Refused slash commands: see "Slash commands". |
| `queue.send-now`, `queue.reorder`, `queue.remove` | As on the computer, at the exact queue revision. |
| `queue.edit` | Text and `attachments` the service captured for that prompt. Refused slash commands: see "Slash commands". |
| `attachment.image.add`, `attachment.paste.add`, `attachment.upload.add`, `attachment.document.cancel` | Content only; see "Attachments". |
| `session.stop`, `question.answer`, `question.answer_batch`, `attention.acknowledge` | As on the computer. |
| `session.archive`, `session.restore`, `session.continue` | As on the computer (protocol 140, D124). An archived session stays in the phone's snapshot, so it can be restored. `session.continue` resumes a chat that a usage limit or a restart interrupted. Any field the computer's own dialogs do not send is refused. |
| `session.delete` | Needs `confirm: true` and the session's exact `expectedRevision`, so a client asks first (protocol 140, D124). `children` and `confirmRunning` as on the computer. `skipCleanup` is refused: a phone never skips the project's cleanup script. |
| `session.interruption.dismiss`, `session.limit.continue_at_reset` | As on the computer (protocol 141, D125): forget an interruption, or save the chat's own choice to continue when its usage limit resets (`automatic`). Any other field is refused. |
| `session.limit.switch` | Protocol 144, D128: continue a chat stopped at a usage limit on one alternative the service offers, `{ kind: "account", accountId }` or `{ kind: "model", modelId }`. Any other field is refused, and so is an alternative that is not offered. A phone reads `harnessAccounts` and `planUsageAccounts`, but `harness.account.add`, `rename`, `remove`, `select` and `refresh` are refused: an account is added and signed in on the computer. |
| `harness.update` | Refused (protocol 145, D130): Claude Code is updated on the computer. A phone reads its model list and `installation` in the snapshot, and chooses a model, also an exact older version, with `session.create` or `session.configure`. |
| `models.favorite.set` | Star or unstar one model ID at the settings' exact `expectedRevision` (protocol 141, D125). It is the only settings write a phone may send: a star changes no permission, no default and no model's availability. Any other field is refused. |
| `review.note.add`, `review.note.resolve`, `review.notes.send` | Review notes of one session (protocol 142, D126): add a note on a line of its change, resolve or reopen one, and send chosen notes to the agent as one prompt at the exact queue revision. `review.note.edit`, `review.note.remove` and `review.notes.from_pr` are refused, and so is any other field. |
| `review.run.start`, `review.run.stop` | Start the review agent on the session's change or stop its run (protocol 142, D126). A start needs `confirmCost: true` and the `expectedDigest` of a `review.run.preview`, so the phone shows the size and the estimated cost first. The reviewer's model is the computer's `review.model` setting; a phone cannot choose it. Any other field is refused. |
| `approval.respond` | One call only; `remember` is refused, so a phone never writes a permission rule. Allowing a `create_repository` call is refused too (protocol 137, D114): a phone can deny it, and the user allows it on the computer. |
| `one_chat.open` | Opens the one chat when the mode is on (D152). Turning the mode on is a setting and a standing permission to start work, so a phone cannot do it. |
| `terminal.open`, `terminal.close` | Only with `terminals` on; the session's own folder. |
| The pane commands | See "Session panes". |
| `external.approval.respond`, `external.question.answer`, `external.follow`, `external.note.queue`, `external.note.withdraw`, `external.prompt.send`, `external.stop` | Only their own fields (protocol 143, D127). See "External sessions". |

Everything else is refused, including every other settings write, the settings file's export and
import, permissions, policy, credentials, provider login, autonomy changes
(`session.autonomy`, `session.yolo`), the model remembered for new chats,
`session.resume`, bulk session changes, project removal and `session.repository.creation` (retrying or dismissing a
repository request). A phone sees Kupo's decision model and each
turn's decision warning in its snapshot, but cannot change the model or run
`routing.decision-models` (D115).

Error codes: `identity_not_allowed`, `origin_denied`, `device_unknown`,
`device_revoked`, `device_identity`, `device_profile`, `pairing_code`,
`protocol_mismatch`, `phone_scope`, `phone_device_limit`, `body_limit`. A
command inside the scope fails with the same codes as on the computer.

### Session options (protocol 137, D113)

A phone may choose these controls for a new session (`session.create`
`overrides`) and change them on a running one (`session.configure`
`controls`):

| Control | Checked by the service |
|---|---|
| `modelId` | Must be in `snapshot.provider.models` and offered in the session's Env, else `model_unavailable` or `model_env` (409). A disabled or missing model is never replaced by another one. `null` clears the model. |
| `modelOptions.thinkingEffort`, `modelOptions.contextWindow`, `preferredThinkingEffort` | Must fit the selected model, else `model_thinking` or `model_context` (400). Choosing another model without an effort keeps the session's preferred effort where the new model supports it. |
| `ultracode` | Only `true` with a Claude Agent model (`ModelInfo.ultracode`), else `ultracode_model` (409). Protocol 141, D125. |
| `kupoMode` | Only with the `kupo` model. |
| `env` | Must be in the profile's allowed-Env policy (`env_denied`, 403) and ready (`env_unavailable`, 409). |
| `budget` | `{ kind: "unlimited" }`, or `{ kind: "limited", tokens?, usd?, basis: "estimate" }` with at least one limit (`budget_policy`, 409; `budget_limit`, 400). The profile's own budgets still apply on top. |

`autonomy`, `automaticApprovals` and `verbosity` are refused in `overrides`.
`session.configure` carries the whole controls, so the phone sends the
session's current values for those three; a different value is refused with
`phone_scope`. Autonomous and Autopilot approve tools without asking, so
autonomy stays a choice made on the computer. For the same reason a phone
cannot send `/yolo` or `/autonomy` as prompt text.

### Slash commands

The service runs slash text that a phone sends, so text may not do what the
phone's own commands cannot. `phoneSlashViolation` refuses:

| Text | Why |
|---|---|
| `/yolo`, `/autonomy` | Autonomy is chosen on the computer. |
| `/approve`, with or without a scope | A scope would remember the approval, and creating a repository is approved on the computer (D114). The phone answers an approval with `approval.respond`. |
| `/kupo set ...`, `/kupo decision MODEL_ID` and `/kupo decision auto` | They save profile settings (D115). `/kupo`, `/kupo status`, `/kupo history` and `/kupo decision` only read and are allowed. |

`session.create` with `overrides` is checked before the session exists: a
refused choice creates nothing. `session.configure` is refused with
`turn_active` (409) while a turn runs and with `revision_conflict` (409) when
`expectedRevision` is not the session's revision. The gateway compares the
controls with the session at that revision, and the service applies the command
only at the same revision.

`rememberModelSelection` is refused on purpose. It saves the profile's
last-used model, which new chats on the computer start with, so a phone's choice
stays in its own session.

**Where the choices come from.** `snapshot.provider.models` lists the models
that are enabled and available now. `modelsForEnv(models, env)` keeps those a
session in that Env can select. A model's `thinkingLevels` are its valid
efforts and `modelContextWindows(model)` its valid context windows.
`snapshot.provider.catalogue` also lists disabled and unavailable models, which
cannot be selected. `snapshot.policy.allowedEnvs` and `snapshot.capabilities`
say which Envs are allowed and ready. The synthetic `kupo` model has no fixed
effort or window list: for a session that selected it, the reads
`routing.options` and `routing.modes` return the pool's efforts, context
windows and modes. For any other session the `routing.options` report has
`available: false` and a diagnostic. `selectModelControls` and `supportedThinkingEffort` from
the protocol package do the same clamping as the service.

### Ask Moguri (protocol 137, D113)

`session.create` with `projectId: null` and `reference: "moguri"` starts the
same chat as the desktop's Ask Moguri: a free chat in the bundled Moguri docs
and code. `overrides` may carry the session options above. It needs the Local
Env (`moguri_reference_env`, 409) and a build that bundles the docs
(`moguri_reference_missing`, 409). After that it is an ordinary session, used
with the commands above. `isAskMoguriSession(session)` recognizes it, and
`moguriReportDraft` and `moguriIssueUrl` turn a bug report the chat drafted
into an issue link, as on the desktop.

Nothing else was added for it. The `moguri.diagnostics` and `moguri.report`
reads are the chat's own tools and stay refused for the phone, like every
settings, permission and policy command.

### Attachments (protocol 137, D113)

A phone attaches content, never a path on the computer:

| Command | Content and limits |
|---|---|
| `attachment.image.add` | `data` (canonical base64) and `name`. A single-frame PNG, JPEG or WebP up to 8 MiB and 16 million pixels, stored as PNG (`attachment_image`, `attachment_image_limit`). |
| `attachment.upload.add` | `data` (canonical base64) and `name`, the file's own name without a folder (`attachment_upload`). The extension selects the kind: `.png`, `.jpg`, `.jpeg` and `.webp` are images with the limits above; `.pdf`, `.docx` and `.xlsx` are parsed documents up to 8 MiB, with an optional `captureId` for `attachment.document.cancel`; anything else is UTF-8 text without NUL up to 128 KiB (`file_limit`). Videos are refused. |
| `attachment.paste.add` | `text` of more than 50 lines and up to 128 KiB, kept as a file. |
| `attachment.document.cancel` | Stops a document capture by its `captureId`. |

Each takes `sessionId`, `expectedRevision` and either `stage: "draft"` (the
composer; `expectedRevision` is not checked) or `queueItemId` (a queued prompt;
`expectedRevision` is the queue revision). The reply's `id` is the capture. The
read `attachment.staged { sessionId, captureId, queueItemId? }` returns its
attachments, and a `draft.save` or `queue.edit` that lists them keeps them.
The service accepts only attachments it captured for that draft or prompt or
that the session already holds (`attachment_denied`, 403). A message holds at
most 16 attachments and 12 MiB (`attachment_limit`). The draft's attachments
are in `snapshot.sessions[].draft.attachments`; saving the draft without one
removes it. `message.send` then sends the draft with its attachments, and
answers `document_pending` (409) while a document is still being parsed.

Refused: `attachment.add` (a project path), `attachment.file.add` (a path on
the computer), `attachment.folder.add`, `attachment.github.add`,
`attachment.session.add`, their previews and path reads, and `attachment.read`
and the document reads, which would return the content of attachments made on
the computer.

### Snapshot

`GET /phone/v1/snapshot` and the event stream return what the main listener
returns for the paired profile. Nothing is trimmed for a phone: it receives
every session with its controls and transcript, the saved defaults, the provider
state and model catalogue, the policy, the Env capabilities and the settings.
The mobile client needs most of it to draw sessions and pickers, and a phone
that can prompt an agent can read the same data through it. Credentials are
never in a snapshot. Trimming it to a phone view is an open decision (D113).

The gateway adds one field, on the route and on the event stream's `ready`
frame, so a phone can show which Moguri the computer runs:

```ts
snapshot.hostVersions: { sdk: string; app: string | null }
```

`sdk` is the service's SDK version (`source` when it runs from unbuilt
sources). `app` is the installed Moguri app's version, or null when the service
does not run inside the app. Anything that is not a SemVer version is withheld,
and the computer's own snapshot does not carry the field. No path, host name,
commit or operating system detail is included.

## Events

All root-owned (`_global` profile):

| Event | Payload |
|---|---|
| `application.phone_configured` | `{ revision, settings: { enabled, port, allowedLogins } }` |
| `application.phone_device_paired` | `{ device }` with `id`, `profileId`, `name`, `login`, `pairedAt` and the token's SHA-256 `tokenDigest` |
| `application.phone_device_revoked` | `{ deviceId, revokedAt, revokedBy: "computer" \| "device" }` |
| `application.phone_command_admitted` | `{ deviceId, profileId, commandId, commandType, commandDigest }`, written before the command runs |

## Failure and restart behavior

- A port that cannot be bound leaves the gateway off with a diagnostic in
  status; the service still starts.
- Devices, revocations and settings come back after a restart; open pairing
  codes do not.
- A lost command reply is resolved through its receipt; nothing is replayed.
- Tests use generated logins (`*@generated.invalid`), an ephemeral port and a
  generated client folder; no real tailnet or account is involved
  (`tests/phone-gateway.test.ts`).

## Terminals (protocol 132, D99)

Off by default, switched on per gateway with
`application.phone.configure { terminals: true }`. A paired phone may then send
`terminal.open` (only `sessionId`, `cols`, `rows`: the session's own folder,
never another root or a project script) and `terminal.close`, post keystrokes
and resizes to `POST /phone/v1/terminal` (`TerminalInputSchema`) and read output
with `terminal.read`, plus `activity.list` and `activity.read` limited to
`toolName: "run_command"`, the agent's commands.

## Session panes (protocol 134, D109)

The mobile client shows a session's Code change, Files, Plan, Work item, Side
chat and Insights panes. Their reads and changes are listed one by one in
`packages/protocol/src/phone-panes.ts`. They do not need the `terminals` switch:
pairing a phone already lets it prompt the agent in the same workspace. The
reads `attachment.staged`, `routing.options` and `routing.modes` (protocol 137)
do not need it either; see "Attachments" and "Session options".

Every read runs in the paired profile through the same service path as on the
computer, with the same root containment, denied folders, size limits and
deadlines.

| Read | Limits |
|---|---|
| `session.git`, `session.files`, `session.file`, `plan.read` | One session's own workspace |
| `session.pr_status` | A pull request linked to that session |
| `github.project`, `github.source` | `scope` must be Local with a `sessionId` |
| `github.feed` | The one chat's inbox (D152): open pull requests, dependency updates and security alerts of up to 20 projects of the paired profile, read only |
| `github.browse` | The same scope, the project's own repository, and only `issues`, `pulls`, `search`, `files`, `contents`, `timeline`, `threads`, `commits`, `checks`, `runs`, `labels`, `assignees` |
| `github.preview` | The same scope and repository, and only the actions below |
| `github.read` | Only an operation of this profile whose action is listed below |

| Command | Limits |
|---|---|
| `github.execute` | The same scope and repository, with the reviewed digest and every confirmation of the preview, as on the computer. Actions: `github.pr.create`, `.update`, `.draft`, `.merge`, `.revert`, `.reviewers`, `github.issue.create`, `.labels`, `.assignees`, `github.review.comment`, `github.branch.delete`, `github.ci.watch`, and for a new branch `git.branch.create`, `git.branch.rename` and `git.push` to the project's own remote without force |
| `workflow.start` | Only `address-review`, `fix-conflicts`, `fix-ci` and the read-only `pr-tour`, without `consumeDraft` |
| `session.organize` | Only `workItemUrl` and `workItemId` |
| `session.pr.associate`, `session.side` | As on the computer |
| `session.from-work` | Only a reviewed issue or pull request of the project's own repository |
| `job.cancel` | Only the job of a Git or GitHub operation whose action is listed above |

The gateway compares the repository with the one `github.project` reports for
that scope (kept for five minutes), because the computer's GitHub account
usually reaches many more. Each command writes
`application.phone_command_admitted` before it runs.

Refused on purpose: every other local Git write (stage, commit, force push,
rebase, tags, remotes), confirming an unclear Git result
(`github.acknowledge`), releases, repository settings, CI logs,
`github.history`, `github.repositories`, `session.media`, `plan.save`, the
GitHub inbox, Kanban and Linear changes.

**Browser pane.** Not available on a phone. The page lives in a native view of
the desktop window, one at a time and only while that window shows it. The
service has no picture or input stream of it, only the agent's own tools, and
those act under the agent's grant for one session. Showing it on a phone needs a
new desktop feature with its own consent: streamed frames of pages that may be
signed in, and input from outside the computer.

## Review notes and the review agent (protocol 142, D126)

The snapshot a phone reads carries `reviewNotes` and `reviewRuns`, so notes,
the requirement checklist and the findings of the last runs need no extra
read. Three reads are in scope (`PHONE_REVIEW_QUERY_TYPES`) and none needs the
`terminals` switch:

| Read | Use |
|---|---|
| `review.notes` | One session's notes and runs, after re-anchoring its open notes on the current files |
| `session.review_diff` | The session's change against its base branch, to show a note on its line and to pick a line for a new one |
| `review.run.preview` | What a review would send (sizes, missing parts, the files left out), its model and estimated cost, and the `inputDigest` a start must repeat. It calls no model |

The commands are in "Phone command scope". A phone never sets `review.model`,
never posts a note to GitHub, and a review it starts is counted against the
session's budget like one started on the computer.

Protocol 146 (D131) allows the same on a pull request of a project with no chat:
`review.notes`, `review.run.preview` and the new read `review.diff` with
`projectId` and `pullRequest`, and `review.run.start`, `review.note.resolve` and
`review.notes.send` with the fields listed in
[review-agent.md](review-agent.md#reviews-of-a-pull-request-without-a-chat-protocol-146).
The service resolves the number in the project's own repository; a phone cannot
name another one. `review.note.remove` is refused. Such a review counts against
the profile's and the global budget.

## Notifications (protocols 132 and 134, D99 and D109)

Off by default, switched on with
`application.phone.configure { notifications: true }`. The gateway tells the
profile's phones when a session needs the user or reached a final state:

| `kind` | Raised by |
|---|---|
| `needs-input` | A question, a tool approval, a script review |
| `finished` | A completed turn with nothing queued after it, a CI watch that passed, an automation run without a chat |
| `failed` | A failed or partial turn, a CI watch that did not pass, a blocked or failed automation run |
| `stopped` | A stopped turn, except on the phone that stopped it |

An automation run with a chat is reported by that chat's turns only, so nothing
arrives twice. Subagents, the GitHub inbox and tool suggestions stay in the
Inbox.

**Content.** `{ id, kind, sessionId, at }` is always sent. `title` (the session
name, up to 100 characters) and `body` (the start of the response, question or
error as one plain line, up to 240 characters) are added only while the
profile's `notifications.previewContent` setting is on, the same setting that
controls the desktop's banners. It is off by default. Content only travels over
the user's tailnet or encrypted for the one browser that subscribed; a push
service sees the recipient, the size and the time. What a locked phone shows is
the client's job: the Android app gives the lock screen a version without
content.

**Native apps.** `WS /phone/v1/notifications` takes the same first
`authenticate` message as the event stream. `after` is the last `seq` the app
handled, or 0 to start from now.

| Frame | Meaning |
|---|---|
| `{ type: "notification", seq, notification }` | Show it. The same `id` replaces an earlier one. |
| `{ type: "dismiss", seq, ids }` | Answered, read or deleted elsewhere, or the session moved on: take it down. |
| `{ type: "ready", seq }` | Caught up. Keep this `seq` as the next `after`. |

After a reconnect the gateway first sends what was missed and still applies, at
most 50 and no older than a day. An unknown `after` starts over.

**Web Push.** `GET /phone/v1/push/key` returns the gateway's VAPID public key,
`POST /phone/v1/push/subscribe { subscription }` stores the browser's
subscription for that device, `POST /phone/v1/push/unsubscribe` removes it.
Messages are encrypted with `aes128gcm` (RFC 8291), signed with VAPID
(RFC 8292), urgent and kept for a day, so a sleeping phone still gets them. Only
the push services of Chrome, Firefox, Safari and Edge are contacted, over HTTPS.
A subscription the browser dropped (404/410) is forgotten. Revoking a phone
drops its subscription. A shown Web Push notification cannot be withdrawn.

## External sessions (protocol 143, D127)

A phone can watch and steer the Claude Code sessions Moguri did not start
([contract](external-sessions.md)). They are in the snapshot as
`snapshot.external` (`sessions`, `approvals`, `actions`, `hooks`, `watch`).
The snapshot and the events never hold the hook listener's token.

| Command | Fields | What it does |
|---|---|---|
| `external.approval.respond` | `requestId`, `allow` | Answers one waiting permission request. Refused once it was answered, expired, or Claude Code stopped waiting. |
| `external.question.answer` | `requestId`, `answers` | Protocol 152 (D156). Answers a waiting request that has `questions`. |
| `external.follow` | `id`, `follow` | Protocol 152 (D156). Notifies phones about this session, or stops. Following every session of an agent is a setting on the computer. |
| `external.note.queue` | `id`, `text` | Sends a message to a session open in a terminal: wakes an idle one, and a working one reads it after its current step (D138). |
| `external.note.withdraw` | `noteId` | Takes a waiting note back. |
| `external.prompt.send` | `id`, `text` | Continues a Claude Code background session. A terminal session refuses it with the reason. |
| `external.stop` | `id` | Stops a Claude Code background session. |

Any other field is refused (`phone_scope`). So are `external.hooks.install`,
`external.hooks.remove`, `external.refresh` and `external.adopt`: changing a
file on the computer and creating a chat with repository access stay on the
computer. `externalSessionActions(session, { ..., phone: true })` gives a
client the same answers before it sends anything.

Reads: `external.status`, `external.activity { id, limit? }`,
`external.transcript { id, limit? }` and, since protocol 148 (D136), the chat and
its folder: `external.chat`, `external.git`, `external.files` and `external.file`. `external.hooks.preview` is refused: its
diff holds the listener's token.

Only followed sessions notify (protocol 152, D156), and following is off by default.
The end of a followed session's turn raises `finished`, `failed` or `stopped` with the
ID `external-state:<id>`. A waiting request raises a `needs-input` notification with the ID
`external:<requestId>`, `sessionId: null` and `externalSessionId`. Its title
(the session's name) and body (the tool and one bounded preview) are present
only while `notifications.previewContent` is on. An answer or an expiry
dismisses it.

The mobile client's `src/gateway/scope.ts` must list the same five commands and
three reads.
