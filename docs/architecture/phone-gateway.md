# Phone gateway

Protocol 127, decision D86; terminals and notifications in D99, session panes
and notification content in D109. The phone gateway lets the Moguri mobile client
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
| `GET /phone/v1/snapshot` | The paired profile's snapshot |
| `POST /phone/v1/commands` | A `CommandEnvelope` within the phone scope (`PHONE_COMMAND_TYPES`, below); anything else is refused with `phone_scope` before schema validation |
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
| `session.create` | Only `projectId`: an existing project ID or `null` for a free chat. Any other field (title, workspace mode, overrides, groups, folders, `reference`) is refused, so the session gets the defaults set on the computer. |
| `draft.save`, `message.send` | As on the computer. |
| `queue.add` | Queue a prompt or slash command without the shared draft. `client` is refused; the gateway records the device as provenance. |
| `queue.send-now`, `queue.reorder`, `queue.remove` | As on the computer, at the exact queue revision. |
| `queue.edit` | Text only; `attachments` is refused. |
| `session.stop`, `question.answer`, `question.answer_batch`, `attention.acknowledge` | As on the computer. |
| `approval.respond` | One call only; `remember` is refused, so a phone never writes a permission rule. |

| `terminal.open`, `terminal.close` | Only with `terminals` on; the session's own folder. |
| The pane commands | See "Session panes". |

Everything else is refused, including settings, the settings file's export and
import, permissions, policy, credentials, provider login, autonomy or Env
changes and session deletion.

Error codes: `identity_not_allowed`, `origin_denied`, `device_unknown`,
`device_revoked`, `device_identity`, `device_profile`, `pairing_code`,
`protocol_mismatch`, `phone_scope`, `phone_device_limit`.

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
pairing a phone already lets it prompt the agent in the same workspace.

Every read runs in the paired profile through the same service path as on the
computer, with the same root containment, denied folders, size limits and
deadlines.

| Read | Limits |
|---|---|
| `session.git`, `session.files`, `session.file`, `plan.read` | One session's own workspace |
| `session.pr_status` | A pull request linked to that session |
| `github.project`, `github.source` | `scope` must be Local with a `sessionId` |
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
