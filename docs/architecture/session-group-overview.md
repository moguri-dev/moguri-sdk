# Session group overview

A session group is a named, ordered set of chats inside one project. The group
overview lets the user see and control the group as one unit of work. Decision
[D84](decisions.md#d84-session-group-overview-and-stop-group); SDK reference in
[sdk.md](../sdk.md#session-group-overview-and-stop-group-protocol-126).

## Overview

`session.group.overview` is a read-only query answered by the service
(`apps/service/src/session-groups.ts`). It reads:

- membership from `session.organized` (`changes.groupId`) and `session.deleted`;
- running time from `turn.started`, `turn.control_started` and `turn.finished`;
- usage from the budget ledger (`Snapshot.budgetEntries`), attributed by the
  sequence of each entry's first `budget.recorded` event.

Each membership is a window between the move in and the move out (or deletion).
A ledger entry counts when its chat was inside the window at admission; running
time is clipped to the window. The member status is derived from the session:
a pending approval wins, then a live turn (`running`), then unheld queued input
(`queued`), then the last turn outcome (`failed`, `completed`) or `idle`.

## Stop group

1. The client reads the overview and shows `stop.sessionIds` for review.
2. `session.group.stop` carries `stop.digest`, a hash of the group ID,
   membership revision and sorted member IDs. Any membership change, even one
   that restores the same set, invalidates it.
3. The controller appends `session.group_stop_requested`, then for each member
   calls the same `stop()` that `session.stop` uses (cancelling a session wait
   first) and appends `session.group_stop_recorded` with `stop_requested`,
   `already_idle` or `failed`.
4. Outcomes shown to clients settle from each member's own `turn.finished`:
   `stopped` only for a `stopped` turn, `failed` for partial or failed
   cancellation, `already_idle` when the turn completed first.

Startup recovery appends a `failed` outcome for every member of a request that
has none, with a restart diagnostic. Nothing is re-sent.

## Concurrency

- A stop is refused when the digest no longer matches or when the previous stop
  has a member still `stopping`.
- While a stop settles, `session.organize` refuses moving a chat into or out of
  that group.
- The overview carries `membershipRevision` and `sequence`, so clients can tell
  their view is stale.

## Limits

- Groups stay within one project; Sandbox and Remote chats keep their own
  boundaries and only report status.
- Totals are shown, not enforced: no group budgets or caps.
- Stop group handles at most 500 chats.
