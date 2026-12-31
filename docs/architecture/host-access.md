# Host access

Decision [D150](decisions.md#d150-moguri-on-another-computer), protocol 149.
Setup for users: [headless-host.md](../headless-host.md).

```
desktop, TUI, IDE -> own service (127.0.0.1, service token)
                       /v1/hosts/<id>/v1/*  adds the host's token from the keyring
                         -> HTTPS (Tailscale Serve) or an SSH tunnel
                              -> 127.0.0.1:47841  host access listener (off by default)
                                   -> the same command, receipt, snapshot, query and event paths
```

## On the host (`host-access.ts`)

| Route | Purpose |
| --- | --- |
| `POST /v1/pair` | `{ code, name, protocolVersion }` gives `{ clientId, token, profileId }` |
| `POST /v1/leave` | The computer ends its own access |
| `GET /v1/health` | The protocol version, for a paired computer |
| `/v1/snapshot`, `/v1/commands`, `/v1/command-receipt`, `/v1/query`, `/v1/query-cancel`, `/v1/terminal`, `WS /v1/events` | As on the main listener, within the scope below |

`/v1/lifecycle`, `/v1/application`, `/v1/voice` and `/v1/hosts/*` are refused.

`hostScopeViolation` decides by type, before the body's schema. It lists the
groups a paired computer may use and takes out what belongs to the host:
credentials, sign-ins, trust, profiles, access, updates, storage, the microphone
and the browser. A test walks every command and query, so a new group has to be put
in or out on purpose.

## On the client (`paired-hosts.ts`)

The service keeps each host's address and name in its store and the token in the
OS keyring. `application.hosts.status` never returns it. A relayed request keeps
only the body, the query ID and the profile; the client's own token stops at the
local service. Redirects are refused, so a token cannot be sent elsewhere.

Each host has its own connection and backoff. One that is gone answers
`host_unreachable` (503), which clients treat as temporary: they keep its last
chats and try again.

## Threat model

| Threat | Answer |
| --- | --- |
| Someone on the network | The listener is on loopback. Tailscale or SSH encrypts, and plain HTTP to another computer is refused. |
| Another program on the host | It can reach the port, but needs a token or a live code. Ten wrong codes use up every open one. |
| A web page in a browser | Any request with an `Origin` is refused, which also stops DNS rebinding. |
| A stolen token | Revoke it: open connections and requests end at once. If it was paired through Tailscale, it also needs the same Tailscale login. That header is checked, not trusted alone, since a program on the host can write it. |
| A stolen store | It has only the SHA-256 digest of each token. |
| A paired computer that is taken over | It can run code on the host as Moguri's user until it is revoked. It cannot take provider credentials through Moguri, but code it runs can read what that user can read. Each command is on record with the computer that sent it. |
| A false host | HTTPS certificates name the host. A wrong app at the address is recognised and gets no token, only the one-time code. |
| A container opened to the network | It listens on all of the container's interfaces, because port mapping needs it. The user decides with `-p 127.0.0.1:...`; the documents and the startup message say so. |

## Not covered

- One paired profile per code. Pair again for another profile.
- Attachments from the laptop go by content, like on a phone. A path means a path
  on the host.
- No discovery, no relay server and no start at login.
