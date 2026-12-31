# Owned decisions and Autopilot

Historical qualification: protocol/database 40 shared service/SDK, CLI, actual TUI and desktop
source integration, included in the final generated full/packed/native sweep.
Existing qualified archives are unchanged. This is not live Jev access,
calibrated decision quality or completed first-milestone acceptance.

Protocol85's [owned model transport continuation](owned-model-transports.md)
adds actual SSH/native parent-bound tool-less roles, versioned provenance and
private-role acknowledgement. The Local v1/rootless worker below is unchanged;
it is not used as a fallback or relabeled as a remote guest. Exact terminal
late observations cannot validate advice, alter cleanup or resume work.

Reuse maintained pi-ai, TypeBox, Node HTTP/IPC/abort/crypto and the existing
worker, model registry, authorizer, encrypted event store and all-role ledger
(MIT). There is no second agent framework, new dependency, model-owned
permission system or credential store. The current compatible adapter uses
an explicitly selected bounded generative transport to produce typed
System One-style advice; it is not Jev and never substitutes for Jev.

## Explicit provider and immutable request

`settings.decisions` defaults off with no selected model. The user explicitly
chooses `bounded-model`, an available concrete model at the selected Env, a positive output
bound, independent deadline, total calls per turn and separate confidence
and selected-probability thresholds. Network/hosted inputs need their own
`allowHosted` consent. A local provider label is not a loopback boundary, and
a loopback proxy is not proof that it never forwards data.

## Jev and Laya

`provider` can also be `jev` or `laya`. Both answer typed questions over
`POST /v1/systemone`, have no output limit and work in Local chats only.

| | Jev | Laya |
| --- | --- | --- |
| Where | `https://api.typesafe.ai` | A server the user installs and starts |
| Settings | `modelId`, a version such as `jev-1.16.0`; `allowHosted` | `laya`: address, checkpoint, 40-character revision, window, thresholds, whether it needs a key |
| Price | A current estimate under `budgets.rates` with output exactly 0 | Needed only under a USD limit |
| Held before a call | 65,536 input and 1,024 output tokens | The window once per question and 1,024 output tokens |
| Refused | Aliases, another version in the reply, input over 32,768 tokens a question | Another checkpoint or revision, input that was or might be shortened |

The reported usage replaces the hold, even when it is higher. Without usage, or
after a timeout or stop, the hold stays. There is no retry and no switch to
another provider.

Save a key with `sdk.decisions.setKey("jev", key)`. `sdk.decisions.providers()`,
or `/decisions providers`, lists all three with the reason when one is not ready.
With `check` it also asks the Laya server what it has loaded, which gives the
revision to choose. Moguri never installs, looks for, starts or stops Laya.
Turn `LAYA_JEV_STRICT` off on the server: it removes the fields Moguri checks.

Neither has been checked on real work, and `qualified` says so. See
[D149](decisions.md#d149-jev-and-laya-as-decision-providers).

One decision binds the exact actual parent session/turn and solver step,
pending request ID/revision, arguments, declared alternatives, user
delegation, policy, selected model and complete input/output envelope.
Project-free scope stays null. A Local source additionally binds the actual
canonical directory/device/inode, not only its pathname or project ID.
Replacing a directory cannot adopt an older decision.

The independent report retains the original request, rubric, policy/model
snapshot and source binding, actual dispatched model input, raw result,
validated advice, known/unknown charges and applied/rejected observation.
Confidence is not permission, calibrated reliability or a user fact.

## One bounded owned worker

The Local v1 worker runs once with Local, null root, read-only mode and no
tools. It cannot request a process, validation, another role, filesystem
access or private owned-role continuation. Its real reservation, started
entry and original request transition commit atomically before dispatch.
All decision and steering roles count against actual session/profile/global
caps and existing finishing holds. A smaller affordable output cannot
silently replace the original complete decision contract.

Complete named Choice, Noul and Score contracts validate exact keys, types,
option membership, numeric bounds and probability distributions. Choice
confidence and selected probability must independently meet their thresholds.
Scores bind the original zero-based legend and weighted mean; scores and
predicates remain advice, not automatic choice actions.

The complete original state is bounded to 64 KiB and output JSON to 16 KiB.
Oversize/invalid inputs are not truncated or repaired. No retry, alternate
provider or free usage is inferred. Invalid advice still retains valid
reported usage. Missing/stopped/deferred results retain their original full
unknown hold.

No Local advice applies until the exact worker has acknowledged its terminal
result and actually exited. Non-Local v2 requires the original tool-less role's
terminal acknowledgement/release, not fabricated parent exit. The original source, model, policy, delegation
and human interaction are rechecked after preparation and before effects.
User cancellation synchronously signals the owned worker even if stop-intent
persistence fails. Provider-side completion or cancellation is not proved
by local abort/exit.

## Three separately delegated surfaces

**Tools.** With `reviewDelegatedTools`, Autopilot may allow, decline or escalate
only an action already allowed by an exact actual-user tool/command rule.
Hard denial wins before a paid decision; an ordinary `ask` still needs the
human. Model cost consent is not tool authority. The final authorizer and
actual current root/folder/read-only checks remain authoritative. Applied
events retain `actor: decision-provider`, the actual rule and decision ID,
never `actor: user`.

**Technical choices.** An automatic answer needs an exact user-configured
`technical-choice` question and identical offered choices, with freeform
disabled. Unseen questions, open-ended responses and user-only facts stay
human. The answer contains the real decision-model/step/provenance and
`permissionGrant: false` / `userFact: false` when relayed to the solver.
Independent retained answers preserve the actual provider actor, not a fake
human or user-only Core instruction. Answering never consumes a human draft.
Their canonical original decision/input/result/advice grants are independently
copied into the answer and its source event; deleting the original decision
report cannot invalidate the conversation or erase retained evidence.

**Steering.** Optional steering starts off. Only a real safe solver boundary
after known earlier work can choose one exact bounded user-authored text,
continue without adding anything, or pause for human review. No pinned
model, Env, workspace, goal or permission is changed. The solver receives an
explicitly labelled untrusted provider steer, not fabricated human text;
public history records a notice, not a user message. Actual queued human
steering/mode changes win.

Changing/removing the configured decision provider pauses Autopilot at its next
boundary, rather than silently falling back to ordinary Autonomous.
Manual, Guided, Autonomous, fixed/kupo selection and factory controls remain
independent. Compound staging, project tests, source application and Git
still retain their separate actual-user review gates.

## Retention, recovery and migration

`decision.recorded` has an independent per-report retention key and raw blob
grants. Source deletion does not remove results or refund budget entries.
Generic artifact editing is metadata-only; active reports cannot be
archived/deleted. Version-9 artifact exports contain exact decision history,
raw evidence and retained accounting. Deletion keeps the original source
intent tombstone, not authority for another paid call.

Applied tool and steering receipts also carry their own canonical original
input/result/advice grants. Their still-retained conversation and actual model
actor cannot depend on a report the user may independently delete. Rebuilding
history validates the surviving exact known model entry and copied origin;
it never fabricates a user actor, another result or an effect replay.

The additive `owned_decision_schema` marker preserves schema-39 wind-down,
older compound state, ciphertext, receipts and model settings. No state reset
is required. Recovery rejects unapplied ready advice or records interrupted
work as partial without inference or effects. Known cleanup and metering
remain known; unknown completion remains held. A lost receipt/report cannot
authorize replay.

## Generated qualification checkpoint

The actual worker/service/SDK source checks cover successful bounded tool
review, exact technical choice, safe steering, separate actor/cost,
independent report export, source deletion/store reopen, hard denials,
human-only requests, malformed/foreign/incomplete output, unreported usage,
confidence versus probability, human override, revoked delegation/provider,
replaced directory identity and actual controller SIGKILL during inference
and after a clean result before effects.

The focused source/SDK/CLI/actual-TUI set passes **34 checks in 8.55 s**,
including independent answer evidence and finite token/USD rejection without
a shortened output contract. Six hidden desktop/composer cases pass in
**8.3 s**. Schema-39 wind-down rollback/reopen and schema-38 compound migration
remain covered. Packed external SDK, full source and fresh native acceptance
are not established by this intermediate checkpoint. Generated thresholds/fixtures
prove mechanics and boundaries, not live reliability, independent training,
model quality or provider billing.

Follow-up retention/cancellation checks pass **22 cases in 9.49 s**, including
actual tool/steer report deletion before source deletion and failed
stop-intent persistence while the real provider request is in flight.
The latter records its injected failure and still aborts the owned request;
unknown charges stay held.

Final source acceptance passes **956/956 checks in 854.52 s** and **64/64
hidden desktop workflows in 2.5 min** against the exact native image current
at that cut. The actual packed external install exercises its own runtime/worker,
CLI/shared APIs and one separately configured solver/decision/solver sequence:
126 reported generated tokens, independent export-9 evidence, source deletion
and reopen without another paid call. Source/image/consumer audits are clean.
These final results supersede the intermediate mechanical-only checkpoint,
not the Jev, live reliability/billing or Remote/native Autopilot restrictions.

The refreshed `node scripts/decision-spike.mjs` prerequisite passes all
**8 generated wire/failure checks in 395.66 ms**: the actual loopback
request takes **17.11 ms** and its intentional deadline/transport-stop probe
takes **86.44 ms**. These are not live/provider-side timing measurements.
