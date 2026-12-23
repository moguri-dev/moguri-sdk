# Single chat

Experimental, protocol 138,
[D117](decisions.md#d117-the-single-chat-routes-each-request-to-an-ordinary-session).
Off unless `settings.experiments.singleChat` is `true`.

The user writes in one chat. Moguri finds the project, starts or continues a
session there, and shows only each agent's last reply and its pull requests.

## Parts

| Part | Where | What it does |
| --- | --- | --- |
| Feed chat | `Session.singleChat` with role `feed` | One project-free Local chat per profile. Its turns can only call `route_work`. |
| Task | `Session.singleChat` with role `task` | An ordinary top-level session, in its own worktree when the project uses worktrees. |
| Router | `apps/service/src/single-chat.ts` | Runs `route_work`, card replies and the overlap check. |
| View | `singleChatFeed(snapshot)` in the protocol package | A pure function every client can use. It returns the messages, task cards and open pull requests. |

## A request

1. The user's message starts a turn in the feed chat. The model gets the
   project list (ID, name and a one-line description from `package.json` or the
   README) and the latest 20 tasks. It gets no transcript and no file content
   of a task. The lists shrink to fit a harness's 16 KiB of instructions.
2. It calls `route_work` with one to four routes, or answers in one sentence, or
   asks which project is meant.
3. For each route the service creates a session or queues a follow-up. The
   session, its first prompt and the `single_chat.routed` event are one commit,
   so no task exists without its card. One refused route does not stop the
   others.
4. The agent works as in any chat. It is also told that the user sees only its
   last reply.

At most four tasks run at once. More wait in their queues. A message sent while
tasks run is routed at once.

An agent harness gets a new native session for each routing turn, so its lists
are always current. Every tool except `route_work` is refused there.

## What the user sees

- A task has one card, placed at its newest request. States: `working`,
  `waiting` (a `session_watch` is active, for example for CI), `needs-you`
  (approval or question), `done`, `failed` with the reason, and `stopped`.
- The router's own text shows only when it handed nothing over.
- A task raises its "completed" notification when it is really finished: not
  when the request was routed and not while the task waits for CI.
- `single_chat.reply` sends a reply on a card straight to that task. A task
  whose last turn failed is resumed by it.

## Overlapping work

Every 30 seconds Moguri compares the changed files of unfinished tasks in the
same project: commits since the branch left the default branch, uncommitted
changes and new files. Lockfiles do not count. When two tasks share a file:

- The agent that started later is told in its running turn which files, which
  session and which branch. It adapts.
- The agent that started first hears about it at its next model step and
  continues. Agent harnesses do not receive this second message.
- Both may read and message each other through a peer link, unless the user
  already decided about that link.
- The chat shows one line. Each pair is reported once.

Tasks that work directly in the project folder are not compared, because
Moguri lets only one of them write at a time.

## Turning it off

The feed chat becomes an ordinary chat with its full tools, and every task
stays in the sidebar with its history. Running work continues. Turning the mode
on again returns to the same chat.

## State

`single_chat.opened`, `single_chat.routed` and `single_chat.overlap_found` are
in the [event catalog](event-catalog.md). Protocol 138 adds the retention
marker `single_chat_schema` and rewrites no event. A marker on older state, a
missing marker on 138 state, or a real single chat relabelled as older is
refused and the state preserved.

`scripts/single-chat-routing-spike.ts` scores the routing prompt on 30
fictional requests with the signed-in Claude Code. Run it after changing the
prompt.
