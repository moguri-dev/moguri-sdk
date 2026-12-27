# Harness accounts (protocol 144, D128)

A profile can hold several signed-in accounts of one agent harness, show each
account's own plan usage, and switch between them without signing out.

## What an account is

An account is a name plus a folder that Moguri owns:
`<profile state>/harness-accounts/<harness>/<account id>`, mode 0700. Moguri
creates it empty and passes its path to the harness through the variable the
harness documents. The harness signs in to that folder by itself and reads it
by itself. Moguri never reads, copies, moves or parses a credential file, and
never collects a password, token or code.

The location a harness uses when Moguri sets nothing is the `default` account.
It is never moved, renamed on disk or removed, and Moguri sets no variable for
it.

| Harness | Several accounts | Mechanism | Checked against |
| --- | --- | --- | --- |
| Claude Agent (`claude-agent`) | Yes | `CLAUDE_CONFIG_DIR`. Sign in with `claude auth login`. | Claude Code docs, Authentication: "Log in with multiple accounts" and "Credential management" (each directory has its own settings, history and sign-in; the macOS Keychain entry is keyed to the directory). `claude auth --help` of Claude Code 2.1.334. |
| Codex Agent (`codex-agent`) | Yes, with a limit | `CODEX_HOME`. Sign in with `codex login`. | Codex docs, Authentication and Advanced configuration: local state lives under `CODEX_HOME`, and `auth.json` too when `cli_auth_credentials_store = "file"`. The docs do not say that an OS keyring entry is kept per `CODEX_HOME`, so with `keyring` storage two accounts may share one sign-in. |
| Antigravity CLI (`antigravity-agent`) | No | None | Its CLI, authentication and troubleshooting docs name no configuration directory variable and no second sign-in. |
| Gemini CLI (`gemini-agent`) | No | None | `GEMINI_CLI_HOME` is documented for configuration and storage, but not that a Google sign-in stays apart per directory. One table entry in `HARNESS_ACCOUNT_SUPPORT` turns it on once that is documented. |
| GitHub Copilot (`github-copilot`) | No | None | Moguri keeps its own Copilot sign-in, one entry per profile in the secret backend. A second entry is possible but not built. |

A single-account harness still appears in `snapshot.harnessAccounts` with its
`default` account, `multiple: false` and the `reason`. Adding an account to it
is refused with `harness_account_single` (409).

Two Console sign-ins of Claude Code without an API key are not kept apart by
separate directories; that is Claude Code's own documented limit.

## Stored state

One event, `harness.accounts_changed { state, change }`, holds the whole list
per profile: `state.revision`, `state.accounts` (`id`, `harness`, `label`,
`createdAt`), `state.active` (harness to account ID, absent is `default`) and
`state.defaultLabels`. `change` is `{ kind: added | renamed | removed |
selected, harness, accountId }`. The event carries no path, address or
credential. Sign-in state and the plan name are read from the harness and kept
in memory only.

Events of another profile are never projected, and the folders live under the
profile's own state folder, so another profile cannot see, select, remove or use
an account. Nothing is copied between profiles.

`agent.session_bound.binding.accountId` records the account each harness turn
ran on (absent is `default`).

## Commands

| Command | Behaviour |
| --- | --- |
| `harness.account.add { harness, label, expectedRevision }` | Creates the empty folder, records the account and returns its `id` (`acct-` plus 8 hex digits). At most 8 accounts per harness, the default included. Names are unique per harness. |
| `harness.account.rename { harness, accountId, label, expectedRevision }` | Also renames the default account's label. |
| `harness.account.remove { harness, accountId, confirmAccountId, expectedRevision }` | `confirmAccountId` must repeat the ID. Refused for the default (`harness_account_default`), for the selected account (`harness_account_selected`) and while a running turn uses it (`harness_account_busy`). Deletes only that account's folder, after checking it is still Moguri's own private folder and not a link. |
| `harness.account.select { harness, accountId, expectedRevision }` | The account new turns of that harness use. A managed account must report signed in (`harness_account_signed_out`). A running turn keeps the account it started with. A chat resumes the harness's native session only on the account that created it. |
| `harness.account.refresh { harness? }` | Asks each account's harness for its sign-in state again. No model call. |
| `session.limit.switch { sessionId, alternative }` | See "At a limit". |

A chat taken over from an external Claude Code session
([external sessions](external-sessions.md)) is the one exception to "new turns
use the selected account": it runs on the default account, where Claude Code
keeps that session and the copy the first turn makes, until the user selects an
account after the takeover. From then on it follows the selection like any
chat.

Moguri does not start a sign-in. A managed account that is not signed in has
`signIn { command, variable, directory }` in the snapshot, and the user runs
that in their own terminal, as Moguri already asks for the default account.
The account's `identity` is the plan name the harness reports. The account
address is not kept, as before.

## Snapshot

- `harnessAccounts { revision, harnesses[] }`. A harness entry has `harness`,
  `name`, `multiple`, `variable`, `signIn`, `reason`, `activeAccountId` and
  `accounts[]`. An account has `id`, `harness`, `label`, `kind` (`default` or
  `managed`), `signedIn` (`signed_in`, `signed_out`, `checking`, `unknown`),
  `identity`, `createdAt`, `active`, `checkedAt`, `diagnostic` and, while not
  signed in, `signIn`.
- `planUsageAccounts`: plan usage per harness and account. Every entry has
  `accountId`, `accountLabel`, `checkedAt` and `readBy` (`turn` or `refresh`)
  beside the existing `source`.
- `planUsage` is unchanged for old clients: one entry per subscription, which
  is the selected account's. It gains the same four optional fields.

## Usage per account

The selected account is read as before (D104). Other accounts are read on
`plan.usage.refresh` and every 30 minutes, only when the account is signed in
with a subscription, and only where the harness answers without a model call:
Codex (`account/rateLimits/read` with that account's `CODEX_HOME`). Claude
Code reports limits only during a turn, so an account that has not run a turn
since the service started shows no windows. Values are in memory only.

`accountUsageRows(snapshot, now, threshold)` gives one row per account with its
own usage, source, freshness and the windows at or past the warning threshold.

## At a limit

`limitAlternatives(snapshot, session, now)` lists, for a chat stopped at a
usage limit: the other accounts of the same harness and the other models, each
with `offered` and the `reason` when it is not offered (the account that
reached the limit, not signed in, state unknown, reached its own limit, model
on the same account, model not in this Env). It returns null for any other
chat. It only lists.

`session.limit.switch` takes one offered alternative and continues the chat:

- `{ kind: "account", accountId }` selects that account for the harness, as the
  user's own selection would, then continues.
- `{ kind: "model", modelId }` changes this chat's model, then continues. No
  account is selected.

Anything not offered is refused with the reason and changes nothing. Nothing
selects an account or a model by itself: continue at reset, "continue all" and
"continue all at reset" run on the account and model the chat already has.
`limitResetFor` reads the windows of the account the stopped turn ran on.

## Phone

A phone reads `harnessAccounts` and `planUsageAccounts` in its snapshot and may
send `session.limit.switch`. It may not add, rename, remove, select or refresh
an account ([phone gateway](phone-gateway.md#phone-command-scope)).

## Tests

`tests/harness-accounts.test.ts` runs every case for Claude Agent and Codex
Agent with generated stand-in programs and a temporary home folder;
`tests/protocol-144.test.ts` covers the marker, the migration and the lineage.
