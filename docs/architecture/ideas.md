# Ideas

Notes the user writes down for later (protocol 149, D146). A profile holds up to
500, each up to 16,000 characters.

## Rules

- **No model reads an idea** until the user starts work on it. Creating, editing
  and matching a project happen in the service alone.
- **A project is optional.** Without a choice, the text decides:
  `@owner/repository`, `@name` (the project's name with dashes, or its
  repository's name) or a link to the repository. Two matches are no match, and
  code is skipped.
- **Starting work** creates a chat in the idea's project, or a free chat when it
  has none, links it, then sends the text as the first prompt. A free chat can
  still move to a project from what the text says
  ([binding](chat-repository-binding.md)). A client may pass an existing chat.
- **The link comes before the send**, so a failed send leaves a started idea with
  its text intact. `reopen` puts it back.
- A removed project leaves its ideas without one.

## Commands and event

`idea.create`, `idea.update`, `idea.start`, `idea.reopen` and `idea.delete`, all
revision checked. Every change records `idea.recorded` with the whole idea.
A paired phone reads ideas in the snapshot and cannot change them.

Tests: `tests/ideas.test.ts`.
