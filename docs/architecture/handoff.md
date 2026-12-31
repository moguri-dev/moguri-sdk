# Handoff and advice (protocol 149)

`/handoff codex Write the tests` lets another agent continue a chat's task.
`/advisor @reviewer Is this safe?` asks for a second opinion and leaves the work
where it is. The TUI, the desktop app and both commands use `sdk.handoff`.

| | Handoff | Advice |
| --- | --- | --- |
| Folder, branch, uncommitted files | The same, untouched | The same, read-only |
| What the new chat knows | The note and the files | The note and the files |
| Environment and autonomy | Those of the old chat | Those of the old chat |
| Mode | That of the old chat | Read-only |
| Spending | Also counts against the old chat's budget | Same |
| When it finishes | The old chat is not called back | The old chat gets the start of the reply |

## Target

An agent (`codex`, `claude`), a model ID, or an enabled custom agent
(`@handle`). An agent uses the model you last used with it, else its first. A
custom agent keeps its own model, access and budget, whichever is stricter.

## The note

Moguri writes it from what the chat holds: goal, latest request, branch and
uncommitted files, last reply, open questions and next steps. No model writes it.
Clients show it first (`sdk.handoff.note`) and may send a changed one. The limit
is 6,000 bytes; long parts are cut and marked.

The new chat never gets the old conversation, its attachments, its native agent
session or a credential. Each agent uses its own sign-in. Text that you or the
agent wrote into the chat can be part of the note, so read it before sending it to
another provider.

## What stops a handoff

Nothing is dropped silently. It is refused while the chat works, while prompts wait
in it, after a turn with unconfirmed effects, for an archived chat, and for group
and sandbox chats. A chat that stopped at a usage limit can be handed off; it then
no longer continues by itself. Approvals given for one chat only do not move: the new
chat asks again. Background processes stay with the old chat.

## Afterwards

The new chat is a child of the old one and has `handoffFrom`. The old one has
`handedOff` until it works again, which is how you take a task back.
`sdk.handoff.useAdvice` sends an advisor's whole reply to the chat that asked.

Another computer (`--host`) is refused until Moguri can connect to one.
