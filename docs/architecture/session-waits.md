# Waits, timers and the clock

Protocol 134, [D103](decisions.md#d103-a-session-can-wait-for-ci-a-release-or-a-time-and-reads-the-clock).

A session can wait for a pull request's or commit's checks, one workflow run, a
release, or a time. The service owns the wait. It outlives the turn, the client
and a restart, and it resumes the session with what GitHub reported.

## Records

`watch.recorded` carries the whole `SessionWatch` with a revision. The fields
that say what was asked for never change. `Snapshot.watches` holds every active
wait and the 50 most recently ended ones.

| Status | Meaning |
| --- | --- |
| `active` | Still waiting. `observation` is the last changed state: not started, running, or unreadable with the reason. |
| `finished` | `result` is fixed. Until `deliveredId` is set the result still has to reach the session. |
| `cancelled` | The user, the agent, Stop or archiving ended it. It never resumes the session. |
| `blocked` | A timer's script could not start. `diagnostic` says why. |

## Results

A result lists up to 100 checks or jobs with name, conclusion and link, failures
first, and one verdict. A conclusion GitHub did not name is `unknown`.

| Verdict | When |
| --- | --- |
| `passed` | Something succeeded and nothing failed, timed out, was cancelled or is unknown. |
| `failed`, `timed_out`, `cancelled`, `skipped`, `unknown` | In that order of weight. Only skipped checks is `skipped`, not a pass. |
| `none` | The commit had no checks for 10 minutes. |
| `closed` | The pull request closed without merging before its checks finished. |
| `published` | The release, or the next one after the wait began, is public. Drafts do not count. |
| `due` | A timer's time was reached. |
| `expired` | The wait reached its limit. Nothing is known to have passed. |

A failed read is never a result. It is logged, shown as "Can't read GitHub,
retrying" and repeated after 1, 2, 4, 8, 16 and then 30 minutes.

Checks must be read twice, 15 seconds apart, with the same finished list, and no
workflow on the commit may still run, because a workflow can add checks when a
job ends. A workflow that never started a job is listed as `NAME (run)`.

## Reading GitHub

Reads use the account of the session's PR view: this Mac's GitHub CLI unless
policy excludes it, for the session's own repositories. Any other repository is
read publicly. Sandbox and Remote sessions cannot wait for GitHub, because they
never use this Mac's access. Timers work in every environment.

| Wait | Interval |
| --- | --- |
| Checks, run | 30 seconds for 10 minutes, 1 minute up to an hour, then 2 minutes |
| Release | 2 minutes for an hour, then 5 minutes |
| Public reads | 5 minutes |

At most three reads run at once. Polling writes an event only when the state
changed. The default limit is 6 hours for checks and runs and 24 hours for a
release; 7 days at most. A session can have 20 active waits.

## Timers

A timer takes a delay or a local time with a zone and keeps the resulting
instant, its local time and its UTC offset. A time that a clock change skips
moves forward by the gap; a time that occurs twice uses the first one. If the
Mac slept or Moguri was closed, the timer fires once when it is back and says it
is late.

A timer either resumes the session with its note or runs a script. The script
goes through the same path as an automation's: Local only, repository trust, and
the session's permission rules and autonomy at that moment. It never starts from
a read-only session, gains nothing from having been set earlier, and runs at
most once.

## Delivery

The result arrives as a queued lifecycle turn with `trigger: "watch"`. It waits
while the session is paused, blocked, out of provider limit or unavailable. Stop
ends the session's waits; steering and quitting do not.

`session_watch` is the agent's tool (`now`, `checks`, `run`, `release`, `timer`,
`list`, `cancel`), both native and in the `moguri_session` MCP server.

## Clock

Every prompt retains the local time, zone and 12-hour or 24-hour choice it was
sent with (`QueueItem.clock`). The model reads it as one short line at the start
of that prompt. The static prompt holds no time, and an earlier prompt always
rebuilds to the same text, so provider caches keep matching. The zone is read
from the system each time, so it follows a trip without a restart.

`interactions.clock` is `12h` (default) or `24h`. `formatClock`,
`formatDayTime`, `formatMessageTime` and `formatUpcoming` are shared by every
client.

## Who ended a turn

Claude Code and similar harnesses record an interrupted tool as refused by the
user, with an instruction to stop and wait, and keep it in the session they
resume. Moguri also interrupts for a steer, a quit or an update. The next prompt
therefore says once who ended the previous turn, and that a user's Stop ended
only that turn.
