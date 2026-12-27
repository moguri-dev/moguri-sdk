# Review notes and the independent review agent

**Status: phases 1 to 3 are built in the SDK and service on protocol 142
([D126](decisions.md#d126-review-notes-and-the-independent-review-agent)):
notes, pull request builders, the review agent, the phone scope, the SDK
methods and `/review-notes`. Protocol 146
([D131](decisions.md#d131-the-review-agent-on-a-pull-request-without-a-chat))
adds reviews of a pull request that has no chat. The desktop, TUI and phone
screens and phase 4 are not built.** Tracks
[moguri-dev/moguri#127](https://github.com/moguri-dev/moguri/issues/127).
"As built" at the end lists where the code differs from this design.

Two parts that ship in this order:

1. **Review notes:** notes on exact lines of a change, kept by Moguri, sent to
   the author agent as one message.
2. **Review agent:** a reviewer that sees only the change and the work item,
   never the author's session, and returns its findings as review notes.

## What the user gets

- In the Changes view and the pull request view: select a line or a range,
  write a note. Notes survive a restart.
- **Send to agent** turns the open notes into one message, queued or steered.
- From a pull request: **Send failing checks to agent** and **Send unresolved
  review threads to agent**.
- **Review this change** starts the review agent. Its findings arrive as
  notes, each naming a file and line, and where it applies the requirement of
  the work item that the change misses.
- Nothing goes to GitHub unless the user chooses **Post to GitHub** on a note.

## What exists today

Main at 0.36.6, protocol 139.

- Inline review comments exist for GitHub only (`github.review.comment`, D65).
  There is no local note model.
- `session.git { diff: true }` returns the working tree against `HEAD`, capped
  at 512 KiB, without the commits since the base branch and without the content
  of untracked files (`apps/service/src/project-git.ts`).
- `github.browse` returns pull request files pinned to a head SHA, at most
  512 KiB per file (`apps/service/src/github-workflows.ts`).
- A session knows its work item: `workItemId`, `workItemUrl`, `githubSource`.
- Messages reach a session with `queue.add` or `message.send` and a
  `delivery` of `queue` or `steer`.
- Nothing existing can run the reviewer as specified:
  - **Subagents** inherit the parent's conversation.
  - **Owned roles** have no tools, but their system prompt includes the
    session's platform prompt and they need a candidate stage workspace.
  - **`readTools`** blocks edits and shell but allows `session_context` and
    `memory_search`.
  - **`pr-tour`** is run by the chat's own agent, so it is not independent.
  - **Agent harnesses** run their own tools and cannot be limited to no tools.
- Reusable: the critic result shape in `role-contracts.ts`, the schema-checked
  JSON pattern of `pr-tour`, budget reservation, and `role.sequence_recorded`
  style provenance.

## Rules

- **The reviewer's input is a closed list.** The change, the work item, and
  the files the change touches. No transcript, prompt, plan, tool history,
  memory, session title, or author model name. This is enforced by how the
  request is built, not by an instruction to the model.
- **Read only.** The reviewer has no tools at all. It cannot edit, run a
  command, browse, or read anything Moguri did not put in its request.
- **Advice, never approval.** A finding never approves, merges, blocks or
  changes anything. A clean review is recorded as "no findings", never as
  "approved". Per `AGENTS.md`, critic output is untrusted.
- **Counted.** Every reviewer call reserves budget with `model.started` like
  any other model role, and its cost shows in the session's usage.
- **Nothing leaves the computer by itself.** Notes and findings are local
  until the user posts one.
- **No silent fallback.** If the chosen review model is unavailable, the run
  fails with the reason. No other model is picked.

## Part 1: review notes

### Data model

```ts
interface ReviewNote {
  id: string;
  sessionId: string;                 // the author session the note belongs to
  target: { kind: "local"; base: string; head: string | null }   // head null = working tree
        | { kind: "pull-request"; repository: string; number: number; headSha: string };
  path: string;
  side: "old" | "new";
  line: number; endLine: number;     // one line when equal
  anchor: { before: string[]; text: string[]; after: string[] };  // up to 3 lines each way
  body: string;                      // at most 8 KiB
  author: { kind: "user" } | { kind: "review-agent"; runId: string };
  requirement: string | null;        // work item requirement it refers to
  severity: "blocker" | "issue" | "suggestion" | null;
  state: "open" | "sent" | "resolved" | "outdated";
  sentMessageId: string | null;
  githubCommentId: number | null;    // set only after the user posted it
  createdAt: string; updatedAt: string;
}
```

Events: `review.note_added`, `review.note_edited`, `review.note_resolved`,
`review.note_removed`, `review.notes_sent`, `review.note_outdated`,
`review.note_posted`. Commands of the same names; query `review.notes`
`{ sessionId }`. Protocol bump with store marker `review_notes_schema`. At most
200 open notes per session.

### Staying anchored

A note stores the lines it was written on and three lines around them. When
the file changes, the service looks for the stored text: an exact match at the
old position keeps the note; a unique match elsewhere in the file moves it and
keeps it open; no match, or more than one, marks it **outdated** and keeps
showing it with the old text. Moguri never guesses a new line. Re-anchoring
runs when the notes are read and before they are sent, not on every file
change.

### A real diff for local changes

Reviewing "what this session changed" needs more than the working tree against
`HEAD`. New bounded reader `session.review_diff { sessionId }`:

- base = merge base of the session branch and its base branch,
- head = the working tree, so commits and uncommitted edits are both included,
- untracked text files are included as additions,
- the same 512 KiB cap. Over it, the query returns the file list with sizes
  and the user picks files; it never truncates silently.

### Sending notes

`review.notes.send { sessionId, noteIds, delivery: "queue" | "steer", expectedRevision }`
builds one message and goes through the existing queue path:

```
Review notes on your change (3):

1. src/parser.ts:41-44 [issue]
   > const size = input.length
   The length is in UTF-16 units; the limit is documented in bytes.

2. ...
```

The notes become `sent` and link to the message. The author agent's next
edits may make them outdated, which is the expected end of a note.

For a pull request, two more builders create notes instead of sending text
blindly, so the user sees what goes out and can drop items:

- **Failing checks:** one note per failed check with its name, the failing
  step and the last bounded lines of its log (existing CI watch reader).
- **Unresolved review threads:** one note per thread with path, line and the
  thread's comments. Text written by other people is quoted and marked as
  untrusted input in the message, because a review comment can contain
  instructions aimed at the agent.

### Posting to GitHub

`review.note.post { noteId }` uses the existing `github.review.comment` path
with its confirmation. It is the only way a note reaches GitHub, one note at a
time, and it is not available to the review agent.

## Part 2: the review agent

### How it runs

A new service module, `review-runs.ts`, sends **one direct model request** per
run (two for a large change, see below). It is not a session, a subagent, an
owned role or a harness turn. That is what makes the closed input list
provable: the request is assembled by one pure function,

```ts
buildReviewRequest(input: ReviewInput): ModelRequest
```

where `ReviewInput` is exactly:

| Field | Source | Bound |
| --- | --- | --- |
| `diff` | `session.review_diff` or the pull request files at one head SHA | 512 KiB |
| `files` | Full new text of changed files, largest context first | 256 KiB total, whole files only |
| `workItem` | Title, body and acceptance criteria of the linked issue or card, plus its comments by the repository's own members | 64 KiB |
| `repositoryRules` | The repository's `AGENTS.md` or `CONTRIBUTING.md` review rules, if present | 32 KiB |

The function takes no session, snapshot or store argument, so it cannot reach
anything else. The system prompt is a fixed reviewer prompt owned by this
module. It does not include the platform prompt, personas, memory, skills or
the user's custom instructions.

The work item and the diff are untrusted text: both can contain instructions.
The prompt tells the reviewer to treat them as material to review, and since
the reviewer has no tools and its output is only parsed as findings, an
injected instruction has nothing to act on.

With no linked work item the review still runs, checks code quality only, and
says in its summary that requirements were not checked.

### Which model

A setting, `review.model`, chosen by the user from the hosted and local models
(not the agent harnesses, which cannot run without their own tools). Default:
none, so the first run asks. The user can pick a different lab from the
author's for a second opinion; Moguri does not pick for them.

### Output

Schema-checked JSON, in the style of `pr-tour` and the critic contract:

```ts
interface ReviewResult {
  summary: string;                       // at most 1,200 characters
  requirements: Array<{
    text: string;                        // quoted from the work item
    status: "met" | "partly" | "missing" | "cannot-tell";
    evidence: string;                    // file:line or why it cannot tell
  }>;                                    // at most 30
  findings: Array<{
    path: string; line: number; endLine: number; side: "old" | "new";
    severity: "blocker" | "issue" | "suggestion";
    title: string; body: string;
    requirement: string | null;
    quote: string;                       // the exact changed line(s) it refers to
  }>;                                    // at most 40
}
```

The service checks every finding against the diff: the path must be in the
change, the line inside a changed hunk or its context, and `quote` must match
the text there. A finding that fails is dropped and counted in the run record
as "not anchored", so a hallucinated location never becomes a note. Invalid
JSON fails the run with the reason. There is no repair pass by a second model.

Valid findings become `ReviewNote`s with `author.kind = "review-agent"`. A
requirement with status `missing` or `partly` and no finding of its own
becomes a note on the work item itself (no file), so "the change misses
requirement X" is always visible and can be sent.

### Large changes

Over the bounds, the run does not truncate. It reviews in two passes: a first
request over the diff alone picks which files need their full text, the second
reviews with those files. Still over 512 KiB of diff: the user picks files, as
for the local diff.

### Records

`review.run_started { runId, sessionId, target, modelId, inputDigest, inputBytes }`,
`review.run_finished { runId, outcome, findings, dropped, usage }`. The input
itself is retained like other model inputs, so "what did the reviewer see" has
an exact answer. Stopping a run records it as stopped, never as finished.

### Commands

- `review.run.preview { sessionId, target }` returns the input sizes, the
  model, the estimated cost and which parts are missing (no work item, files
  over the bound).
- `review.run.start { sessionId, target, expectedDigest, confirmCost }`.
- `review.run.stop { runId }`.

### Clients

- **Desktop:** note gutter in Changes and the pull request diff, a Review
  notes panel (open, sent, outdated), **Send to agent**, **Review this
  change**, the requirement checklist from the last run.
- **TUI:** `/review-notes` to list, add by `path:line`, send and run.
- **Phone:** read notes and the requirement checklist, send open notes, start
  a review. Scope additions: `review.notes.send`, `review.run.start`,
  `review.run.stop`. Not `review.note.post`.

## Phases

1. **Notes:** model, anchoring, `session.review_diff`, send, desktop and TUI.
2. **Pull request builders:** failing checks and unresolved threads as notes.
3. **Review agent:** runs, validation, requirement checklist, phone.
4. **Later:** the VSX extension; automatic review when a session finishes, as
   an opt-in automation with its own budget.

## Tests

Generated repositories, fake model replies and a fake GitHub only.

- A note survives a restart; an edit above it moves it; an edit of its lines
  marks it outdated; duplicate text never moves it.
- Sending notes creates one queued or steered message and calls no GitHub
  write endpoint (the fake GitHub fails the test on any write).
- **Isolation:** the session under review holds marker strings in its prompts,
  plan, tool results, memory and title. The captured reviewer request contains
  the diff and the work item and none of the markers. A second test fails the
  build if `buildReviewRequest` gains a parameter outside `ReviewInput`.
- A fake reply with a wrong path, a line outside the change and a wrong quote:
  all three are dropped and counted; the valid one becomes a note.
- A change that leaves out one acceptance criterion: the result names that
  criterion as missing and a note carries it.
- An instruction planted in the work item and in a diff comment does not
  change the output handling and triggers no tool, because there is none.
- Budget: a run over the remaining budget is refused before any model call;
  an interrupted run holds its reservation as unknown.
- Hidden desktop end-to-end: annotate, send, the agent receives the message.
- Migration from the previous protocol and refusal of an older build.

## Decisions taken

1. The reviewer is a direct, tool-less model request, not a harness agent.
   This is what makes "no session data" provable, and it means Claude Agent,
   Codex Agent and the ACP agents cannot be the reviewer. A harness in a clean
   checkout with read-only tools was rejected: it could explore the
   repository, but also read anything on disk, including Moguri's state.
2. The full text of changed files is included, bounded at 256 KiB, so the
   reviewer sees more than hunks.
3. Work item comments are included only from members of the repository.
4. Findings that do not match the diff are dropped and counted, not shown.
5. No automatic review in the first release.

## As built (protocol 142)

Where the code differs from the text above, the code is what clients get:

- **Events carry whole records.** `review.note_added`, `review.note_edited`
  and `review.note_resolved` carry `{ note }`; `review.run_started` and
  `review.run_finished` carry `{ run }` (a `ReviewRun`). There is one more
  event, `review.note_moved { noteId, line, endLine }`, for a note whose lines
  moved; `review.note_outdated` marks one whose lines are gone.
- **Note authors** also include `pull-request-check` and
  `pull-request-thread`, so text that came from GitHub is always told apart
  from the user's and is sent as untrusted.
- **A note without a file** has `path: null` and line 0: a missed requirement
  and a failed check.
- **The preview is a read** (`review.run.preview` is a query), so it never
  writes an event.
- **No `model.*` events for a review.** They would put the request in the
  chat transcript. The request is counted by budget entries with role
  `review` whose turn ID is the run's ID, and the run records its own usage.
- **Local sessions only.** A review reads the checkout or GitHub from a Local
  project session; Remote and Sandbox sessions are refused (`review_env`).
- **Check notes** quote the check's annotations and failed step names, not a
  log tail. **Thread notes** carry the thread's last comment.
- **A local work item** (a board card) has no comments. A GitHub issue gives
  its body and the comments of owners, members and collaborators.
- **`review.note.post` is not built.**
- **A run started with no work item** makes no requirement notes, whatever the
  reviewer answers.

## Reviews of a pull request without a chat (protocol 146)

[D131](decisions.md#d131-the-review-agent-on-a-pull-request-without-a-chat).
The same reviewer, limits, preview, cost confirmation, stop and restart rules,
on any open pull request of a project's own GitHub repository. The code is
`apps/service/src/review-pull-requests.ts` on top of `review-runs.ts`; there is
one gathering path and one `buildReviewRequest`.

### Commands and reads

The review commands take a second shape: `projectId` and `pullRequest` (the
number) in place of `sessionId`.

| Command or read | Fields besides `projectId`, `pullRequest` |
|---|---|
| `review.notes` | none. Answers `{ notes, runs, pullRequest }` |
| `review.diff` | `paths?`. The diff the notes are anchored on, with every file's size |
| `review.run.preview` | `paths?` |
| `review.run.start` | `expectedHeadSha`, `expectedDigest`, `confirmCost: true`, `paths?` |
| `review.run.stop` | `runId` only, as for a chat |
| `review.note.resolve` | `noteId`, `resolved?` |
| `review.note.remove` | `noteId` |
| `review.notes.send` | `sessionId` (the chat to send to), `noteIds`, `delivery`, `expectedRevision` (that chat's queue revision) |

### What the reviewer gets

- **Change and files:** the pull request's files at its exact head SHA. At most
  the 100 largest changes are read in full; the 256 KiB bound applies after that.
  A file over 96 KiB is not read (the existing GitHub read bound). Every file
  left out, also one the user did not pick with `paths`, is in
  `truncation.omittedFiles`. A changed file for which GitHub
  shows no text diff (binary, too large or only renamed) is in
  `truncation.unseenFiles`, and the reviewer is told that its change is missing.
- **Work item:** the project's board cards whose pull request is this one, and
  the issues its title or description closes with a GitHub keyword (`Fixes
  #12`, `closes owner/name#12`, or an issue URL). At most five, joined into one
  work item. An issue of another owner, a pull request number, or an issue that
  cannot be seen is not read and is named in `skippedWorkItems`. An issue linked
  only in GitHub's sidebar is not detected.
- **Rules:** `AGENTS.md` and `CONTRIBUTING.md` from the base branch, so a pull
  request cannot rewrite the rules it is reviewed against.
- **Not sent:** the pull request's title, description and comments, and
  everything of a chat, also when one is linked to the pull request. The
  description is only searched for closing keywords.

### Results

- Notes and runs have `sessionId: null` and `projectId`, and their target names
  the repository, number and head. They are removed with the project, not with a
  chat. A chat's own review of the same pull request stays in that chat.
- `review.notes` reads the current head. Open notes made on another head become
  `outdated`, and `open` again if that exact head returns. Sent and resolved
  notes keep their state; `reviewOutdated(note, headSha)` compares any note or
  run with the head.
- `pullRequest` in the answer has `state` (`open`, `closed`, `merged`, or
  `unknown` with a `diagnostic` when GitHub could not be read), `fork`,
  `headSha` and `send { sessionIds, reason }`. Notes stay readable in every
  state.
- `send.sessionIds` lists the project's chats whose worktree is on the pull
  request's branch, then those linked to it. Without one, `reason` says why: a
  fork, an archived chat, no chat on the branch, or GitHub not read.

| Refusal | Meaning |
|---|---|
| `review_pr_missing` | No such pull request, or the account cannot see it |
| `review_pr_closed` | Closed or merged. No model is called |
| `review_head_moved` | New commits since the preview |
| `review_input_changed` | The work item, rules or base changed since the preview |
| `review_diff_limit` | Over 512 KiB of diff: pick files with `paths` |
| `review_send_chat` | That chat may not receive the notes, with the reason |

A review with no chat has no session budget. The profile's and the global limit
apply, and its use is in their totals with role `review` and the project.
