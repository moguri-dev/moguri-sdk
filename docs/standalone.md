# Build your own app on the SDK

This page is the contract for apps that are not Moguri's own desktop app or
terminal UI: which calls you may rely on, who starts and stops the service,
what happens across versions, and what the errors mean.
[`examples/starter`](../examples/starter/README.md) is a working CLI that uses
exactly these calls; the [README](../README.md#quick-start) installs and runs
it. The full API is in the [SDK reference](sdk.md).

Use only the package entrypoints `@moguri-dev/sdk`, `@moguri-dev/sdk/node`,
`@moguri-dev/sdk/react` and `@moguri-dev/sdk/mcp`. `@moguri-dev/sdk/testing` is
unstable and for tests only, and files under `dist/` are not an API.

## What you need

- Node.js 26.4 or newer (below 27). npm warns with `EBADENGINE` on other
  versions.
- Git on `PATH`. Sessions work in Git repositories.
- macOS on Apple silicon or Linux to run Local sessions. On other systems the
  runtime starts, but `snapshot.capabilities` reports Local as not ready and
  says why. [Platform support](platform-support.md) lists what Linux needs and
  what it lacks. With `secrets: "memory"` it needs no Secret Service keyring.
- No registry token or `.npmrc`. `@moguri-dev/decision`, which Kupo uses, is
  published only on GitHub Packages, so the SDK package carries it in its own
  `node_modules`. Do not add it to your own dependencies.
- ripgrep (`rg`) on `PATH` only if the model uses the search tools.

npm may list install scripts it did not run. The starter works without them.
If terminals or commands fail to start, do the reviewed native-helper setup in
the [SDK reference](sdk.md#build-and-consume).

## Connect to a service, or embed one

| | Connect: `connectMoguri()` | Embed: `createRuntime()` then `connectMoguri({ stateDir, autoStart: false })` |
| --- | --- | --- |
| What runs | The shared Moguri service of this OS user, the one the desktop app and terminal UI use | A runtime inside your process |
| State | The shared state directory (`stateDirectory()`), with the user's projects, sessions and settings | A directory you choose. Use one that no other service owns |
| Startup | Started for you as a background process when none is running | You call `createRuntime` |
| Shutdown | `sdk.disconnect()` leaves the service and its work running. `stopMoguriService()` stops it for every client | You call `sdk.disconnect()`, then `runtime.close()`. Nothing is left running |
| Secrets | The OS keychain | The OS keychain, or memory with `secrets: "memory"` |
| Fits | Tools that add to the user's Moguri | Products with their own state and lifecycle |

A state directory is private to its service: sessions, settings and history
are not shared with other directories. The OS keychain is not. Every Moguri
runtime of one OS user reads the same entries (services named
`dev.moguri.profile.<profile>...`), so an embedded runtime with the default
secrets sees the provider sign-in and keys the user saved in Moguri, and a key
you save is visible to Moguri.

```ts
import { connectMoguri, createRuntime } from "@moguri-dev/sdk/node";

const runtime = await createRuntime({ stateDir, secrets: "memory" });
const sdk = await connectMoguri({ stateDir, autoStart: false });
try {
  // use sdk
} finally {
  sdk.disconnect();
  await runtime.close();
}
```

`secrets: "memory"` keeps the runtime out of the OS keychain. The key that
encrypts the store and every credential (`sdk.models.setToken`, hosted provider
keys, MCP and terminal secrets) live in the process and are gone when it exits.
Because the store key is gone, that state cannot be opened again: use a new
state directory for each run and delete it afterwards. GitHub Copilot sign-in
needs the keychain and is refused in this mode; local endpoints and hosted
provider keys work. Use the default (`secrets: "os-keychain"`) when state must
survive a restart.

## Supported calls for a session

| Step | Call | Notes |
| --- | --- | --- |
| Register a model endpoint | `sdk.settings.update({ ...values, localModels: [endpoint] }, revision)`, then `sdk.models.refresh()` | Any OpenAI-compatible chat completions API. Find the model in `snapshot.provider.models` by `source === "local"` and `apiModelId`. A bearer key goes through `sdk.models.setToken(endpointId, token)`, never through settings |
| Open a repository | `sdk.projects.add(path)` | Returns `{ id }` |
| Start a session | `sdk.sessions.create(projectId, title, { modelId, env: "Local", autonomy: "Manual" }, undefined, workspaceMode)` | Returns `{ id }`. `workspaceMode` is `"worktree"` (default, a Moguri-managed worktree and branch) or `"checkout"` (edit the repository itself) |
| Send a prompt | `sdk.prompts.add(sessionId, text)` | Runs at once when the session is idle, otherwise after the running turn |
| Stream the reply | `sdk.subscribe(listener)` and `sdk.getState().events` | `events` is a live window of the last 200 events, not history. Track the highest `seq` you handled. `assistant.delta` carries `payload.text` in batches of up to 100 ms; `tool.started` carries `payload.call`; `turn.finished` carries `payload.outcome` |
| See an approval | `sdk.sessions.get(sessionId).pendingApproval` | `{ id, call: { name, arguments } }`: the exact tool call that waits |
| Answer it | `sdk.approvals.respond(sessionId, approvalId, allow)` | A denied call is not run and the model is told |
| Show a proposed write | `sdk.workspaces.file(sessionId, path)` for the current text; the proposed text is in the approval | `write_file` carries `text`, `edit_file` carries `edits` of `oldText` and `newText` |
| Show what changed | `sdk.workspaces.git(sessionId, true)` | `{ branch, status, diff }` of the session's workspace |
| Cancel a turn | `sdk.sessions.stop(sessionId)` | Resolves when the request is recorded. The turn then ends with `turn.finished` and outcome `stopped` |
| Questions from the model | `snapshot.questions`, `sdk.questions.answer`, `skip` and `answerBatch` | Questions asked together must be answered together with `answerBatch` |

A turn ends with outcome `completed`, `stopped`, `failed` or `partial`.
`partial` means work was interrupted without a clean stop, for example a worker
process that died.

### Rules that stay in force

- Manual autonomy asks before commands and other risky tools. Reading and
  writing files inside the session's workspace is allowed without a question.
  To review writes, add rules to `settings.permissions.tools`, for example
  `{ id, tool: "write_file", decision: "ask", pathPrefix: "" }`. Your rules
  are checked before that built-in allowance.
- File tools work inside the session's workspace root and its mode
  (a read-only session cannot write).
- An approval belongs to one tool call of one turn. After a stop it is stale,
  and answering it is refused.
- Stopping is cooperative. Do not let the terminal's Ctrl+C reach the whole
  process group: the service's workers are in it, and killing them ends the
  turn as `partial` instead of `stopped`. Read the key yourself and call
  `sdk.sessions.stop`, as the starter does.

### Defaults made for the desktop app

A small app usually turns these off in the same `settings.update`:

- `chatTitles`: `{ enabled: false, modelId: null }` avoids one extra model call
  that names the chat.
- `wrapUp`: `{ enabled: false, followUps: false }` stops the automatic turn
  that commits, pushes and opens a pull request after an edit.

## Versions and upgrades

`PROTOCOL_VERSION` is the compatibility contract. A client and a service work
together only when their protocol numbers are equal. Every service API or
stored-data change raises it, so treat each SDK release as possibly raising it,
and pin an exact SDK version.

- **Embedding** has no mismatch: the runtime and the client come from the same
  installed package. State written by an older SDK is migrated in place when a
  newer runtime opens it. A runtime refuses state written by a newer SDK.
- **Connecting** can meet a service started by another app with another SDK
  version:
  - The service is older. `connectMoguri({ confirmUpgrade })` calls your
    function with a review (`observedProtocol`, `requiredProtocol`, `pid`).
    Return `true` to restart the service on your version with user terminals
    preserved; `false` throws `ServiceUpgradeCancelled` and changes nothing.
    Without `confirmUpgrade` it throws `ServiceProtocolMismatch`.
  - The service is newer. `ServiceProtocolMismatch` is thrown and nothing is
    restarted. Update your SDK.
- A turn that was running when its service stopped or restarted is listed by
  `sdk.sessions.interrupted()`. `sdk.sessions.continueInterrupted(sessionId)`
  picks it up without replaying earlier effects.

## Errors and what to do

| Error | Meaning | What to do |
| --- | --- | --- |
| `ServiceProtocolMismatch` (`error.review`) | The shared service speaks another protocol | Older service: pass `confirmUpgrade`, or call `restartMoguriService()`. Newer service: update `@moguri-dev/sdk` in your app |
| `ServiceUpgradeCancelled` | Your `confirmUpgrade` returned `false` | Nothing changed. Ask again later |
| `ClientError` with code `protocol_incompatible` | A connected client read a snapshot of another protocol or profile | Run the service and every client from the same SDK release. The message names both protocol numbers |
| `No Moguri service is running for <dir>` (code `ENOENT`) | `autoStart: false` and no service owns that directory | Call `createRuntime({ stateDir })` first, or drop `autoStart: false` |
| `Moguri could not use the OS keychain for its store key` | The keychain is locked or missing, for example Linux without a Secret Service | Unlock it or start a Secret Service provider, or embed with `secrets: "memory"` |
| `<dir> holds Moguri state ...` | State written with `secrets: "memory"` was opened again, or memory secrets were asked for an existing directory | Use a new state directory per run, or the OS keychain for both runs |
| `This state uses a newer schema` | The state directory was written by a newer SDK | Update the SDK. Do not delete the state |
| `Moguri's retention key is missing` | The state exists but its keychain entry does not | Unlock or restore the keychain. Do not delete the state |
| `ClientError` with code `approval_stale` | The approval was already answered or its turn stopped | Read `pendingApproval` again |
| `snapshot.capabilities` entry with `ready: false` | This computer cannot run that environment | Show `reason` to the user |

Messages say what was left untouched. None of them is fixed by deleting the
state directory of the shared service.
