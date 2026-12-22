# Creating a repository from a chat

Protocol 137, [D114](decisions.md#d114-a-chat-that-creates-a-repository-becomes-a-chat-of-that-project).

The owner asked that Moguri can bootstrap a new project: when a chat, free or
under a project, creates a repository because the user asked for one, the
repository becomes a project and the chat moves under it.

## How to ask

Say it in the chat, for example "create a new private repository
my-org/price-tool for this". The agent calls one tool, `create_repository`, and
Moguri asks before anything is created. The question always states the owner,
the name and the visibility. After you allow it:

1. Moguri creates the empty repository on GitHub.
2. It makes the local folder a Git repository with `origin` set. Nothing is
   committed or pushed.
3. It adds the folder as a project, with the same checks as adding one by hand.
4. When the running turn ends, the chat moves under the new project. The
   transcript shows "Moved to project NAME."

The repository is **private** unless your own prompt for that turn says
"public".

## The trigger

The only trigger is an approved `create_repository` call. It is a tool of
Moguri's own loop and of the `moguri_session` MCP server that agent harnesses
get, so every agent reaches the same code in the service
(`apps/service/src/repository-creation.ts`).

Nothing is inferred from model text or command output:

- `git clone`, a fork made for a pull request and `git init` in a scratch folder
  never start a move.
- `gh repo create` through `run_command` still asks like every other GitHub
  write (D90), but it does not add a project or move the chat. The tool
  description and the harness work rules tell agents to use `create_repository`.
- Writing code into an existing repository below Home is the older, separate
  proposal in `chat-repository-binding.md`.

The tool is offered to a writable, top-level, Local chat that works in Home or
in one project. These chats are refused before the user is asked: child chats,
side chats, group and multi-repository chats, Sandbox and Remote chats,
read-only chats, Ask Moguri, a group orchestrator, a board task's work run, and
a chat that is linked to a pull request or a task of its project.

| Argument | Meaning |
| --- | --- |
| `owner` | GitHub user or organization. Always explicit. |
| `name` | Repository name. |
| `visibility` | `private` or `public`. Always explicit. |
| `folder` | Optional local folder, absolute or relative to the base folder. Defaults to `name` in the base folder. |
| `description` | Optional, at most 350 characters. |

The base folder is Home for a free chat, and the folder that holds the current
project for a project chat (so the new repository becomes a sibling of that
project). A free chat must stay inside Home. The folder is refused when it is or
overlaps an existing project, Moguri's state or a managed worktree, when it is
not a directory, or when it already has an `origin` remote.

## Approval

Creating a repository is outward-facing, so the policy in `permissions.ts`
answers `ask` for every call:

- Autonomy levels, automatic approvals, allow rules and remembered approvals
  never skip it. The approval cannot be remembered.
- Deny rules and a default of deny still win.
- `visibility: "public"` is denied by policy unless the user's own text for the
  running turn contains the word "public" and does not negate it. Text from
  automations, other chats, files and tools never counts. A board task's work
  run never counts.
- The approval's call carries `owner`, `name` and `visibility` as required
  arguments, and its reason reads "Create the private GitHub repository
  OWNER/NAME? Moguri then adds it as a project and moves this chat under it."
  (or "the PUBLIC GitHub repository").
- A paired phone can deny the approval but cannot allow it, also not by typing
  `/approve`; see
  `phone-gateway.md`.

## The record

`Session.repositoryCreation` is the chat's one request. Every change is a
`repository.creation_recorded` event that carries the whole record with its next
`revision`.

| Field | Meaning |
| --- | --- |
| `id`, `turnId` | The tool call and its turn. |
| `owner`, `name`, `visibility`, `path` | What the user approved and the canonical local folder. Never change. |
| `status` | `creating`, `preparing`, `moving`, `moved`, `failed`, `unconfirmed` or `dismissed`. |
| `step` | Where a `failed` or `unconfirmed` record stopped: `create`, `prepare`, `register` or `move`. |
| `repository` | What GitHub confirmed (`fullName`, `url`, `remoteUrl`, `private`), or `null`. Set once. |
| `prepared` | The local folder is a Git repository with `origin` set. |
| `projectId` | The project the folder became, or `null`. Set once. |
| `fromProjectId` | The project the chat was in, or `null` for a free chat. |
| `diagnostic` | The last problem in plain words, or `null`. |

A chat takes no second request while one is unfinished.

## Steps and failure

1. **Create.** The record is written as `creating` before GitHub is called. The
   service reads the signed-in account and sends one request: `POST /user/repos`
   when the owner is that account, `POST /orgs/OWNER/repos` otherwise. It uses
   the GitHub CLI's credentials, like every other GitHub write.
2. **Prepare.** `git init` if the folder has no `.git`, then `git remote add
   origin`. The remote uses SSH when the GitHub CLI's `git_protocol` is `ssh`,
   HTTPS otherwise. An existing different origin is never replaced.
3. **Register.** The folder becomes a project through the code `project.add`
   uses.
4. **Move.** At the next queue pump, once the chat's tree is settled.

Nothing is deleted automatically, at any step.

| What happened | Record | What the user can do |
| --- | --- | --- |
| GitHub refused (name taken, no permission, not signed in) | `failed` at `create`, `repository: null` | Nothing exists. Ask again in the chat, or dismiss. Retry is refused. |
| GitHub did not answer, or answered 5xx | `unconfirmed` at `create` | Retry looks the repository up. It is never requested twice. |
| The service stopped during the request | `unconfirmed` at `create` after the restart | The same. |
| GitHub created it with another visibility than approved | `failed` at `prepare`, with `repository` | Change it on GitHub or dismiss. Retry continues with it as it is. |
| The folder, the project or the move failed | `failed` at that step | Retry runs only the missing steps. |

An unconfirmed lookup uses the repository only when GitHub says it was created
at or after the request (with two minutes of clock tolerance). An older
repository with the same name is not ours and is not used.

The tool result, and `sessionRepositoryCreation(session, snapshot).facts`, state
what exists in four lines: GitHub, folder, project, chat.

`session.repository.creation { sessionId, creationId, expectedRevision, action }`
is the user's command. `retry` runs the remaining steps. `dismiss` closes the
request and leaves the repository, the folder and the project as they are.

## What moves

The same chat, with the same ID, changes project. Its history, attachments,
queue, draft, usage and session budget stay with it.

| Subject | Result |
| --- | --- |
| Running turn | Finishes where it started. The move happens between turns. |
| Queued prompts | Stay queued and run after the move, in the new folder. |
| Working directory | The next turn works in the new repository's folder, as an explicit checkout. No worktree is created. |
| Free chat | Leaves Home, exactly like the move in `chat-repository-binding.md`. Its whole tree moves. |
| Chat under project X | Moves to the new project. X, its configuration, its branch and its worktree are not touched. The worktree stays listed under X. |
| Child and side chats | Ordinary Local children in the same project move along. Children in other projects, group chats and Sandbox chats stay. |
| Session group | The chat leaves a group of X. |
| Agent harness | Its next turn starts in the new folder. |
| Spend | Budget entries already recorded keep their project. New ones count for the new project. |
| Consoles and checkpoints | As in `chat-repository-binding.md`: earlier consoles keep their root, earlier checkpoints do not restore into the new folder. |

The move waits while any chat of the tree has an active turn, a pending approval
or question, a running process or unconfirmed effects. It is retried at each
pump and never throws out of it.

`session.project_bound` records the move. For a chat that leaves a project it
also carries `previousProjectId` and `previousWorkspaceId`; with `creationId`
set, the projection adds the notice message to the transcript, so every client
shows it without new code.

## Later removal

- Removing the **new** project removes the chat with it, as for any project.
  The GitHub repository and the folder stay.
- Removing project **X** is refused while a chat that moved out of it still
  exists (`project_moved_chats`), because that chat's earlier history is stored
  as X's. Delete the chat first.

## Migration

Protocol 137 adds the retention marker `repository_creation_schema` in one
atomic step, together with the markers of D113 and D115. A marker on older state, a missing marker on 137 state, or a
repository request or a move out of a project relabelled as older history are
refused and the original state is preserved.

## Tests

`tests/repository-creation.test.ts` runs against a GitHub that exists only in
the test process and Git without the user's configuration. No test creates a
real repository. It covers the policy, the approval, both kinds of chat, both
agent paths, every failure in the table above, restart, the phone and the
migration.
