# Phone gateway

Protocol 127, decision D86. The phone gateway lets the Moguri mobile client
(moguri-dev/moguri-mobile-client) steer sessions from a phone without ever
holding the main service token.

## Topology

```
phone (PWA) --HTTPS--> Tailscale Serve (https://<device>.<tailnet>.ts.net)
                          --> 127.0.0.1:<port>  phone gateway (off by default)
                                 --> same command, receipt, snapshot and event paths as the main listener
```

The user turns it on, allows their Tailscale login and runs the command the
status shows, for example `tailscale serve --bg --https=443 http://127.0.0.1:47821`.
Moguri never runs it and never uses Funnel.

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

Everything else is refused, including settings, permissions, policy,
credentials, provider login, autonomy or Env changes, session deletion and
terminal input.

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
