import assert from "node:assert/strict";
import test from "node:test";
import { BudgetRuntime } from "../apps/service/src/budgets.ts";
import { dashboardOverview } from "../apps/service/src/dashboard.ts";
import { DashboardHistory } from "../apps/service/src/dashboard-history.ts";
import type { Snapshot, StoredEvent } from "../packages/sdk/src/index.ts";
import { setupFixture } from "./fixture.ts";
import { assertLatencyBudget } from "./fixtures/latency-budgets.ts";

const SESSIONS = 400, TURNS = 75, NOISE = 8;

test("the dashboard reads the same totals from its own short history and stays fast on 300,000 events", async () => {
  const f = await setupFixture();
  try {
    await f.configure();
    const snapshot: Snapshot = structuredClone(f.service.controller.snapshot()), base = snapshot.sessions[0]!, prototype = f.service.controller.events(0)[0]!;
    const runtime = new BudgetRuntime({ snapshot: () => snapshot, events: () => [] });
    const reserved = runtime.reserve(base, { stepId: "generated-step", turnId: "generated-turn", role: "solver", providerId: "generated", apiModelId: f.modelId, inputEstimate: 30, maxOutputTokens: 128 }).event;
    if (reserved.event_type !== "budget.recorded") throw new Error("Generated budget template was not retained.");
    const entry = reserved.payload.entry, now = Date.now();
    snapshot.sessions = Array.from({ length: SESSIONS }, (_, index) => ({ ...base, id: `generated-session-${index}` }));
    snapshot.budgetEntries = [];
    const history: StoredEvent[] = [];
    const add = (turn: number, offset: number, value: object) => history.push({ ...prototype, seq: history.length + 1, id: `generated-event-${history.length}`,
      session_id: `generated-session-${turn % SESSIONS}`, turn_id: `generated-turn-${turn}`, project_id: base.projectId,
      timestamp: new Date(now - (SESSIONS * TURNS - turn) * 60_000 + offset).toISOString(), ...value } as StoredEvent);
    const addTurn = (turn: number) => {
      add(turn, 0, { event_type: "turn.started", payload: { item: { id: `generated-prompt-${turn}`, text: "Generated prompt.", attachments: [], delivery: "queue" }, controls: base.controls, policyRevision: 0 } });
      for (let index = 0; index < NOISE; index++) add(turn, index, { event_type: "assistant.delta", payload: { text: "Generated text." } });
      add(turn, 2000, { event_type: "turn.finished", payload: { outcome: "completed", diagnostic: null } });
      snapshot.budgetEntries.push({ ...entry, id: `generated-entry-${turn}`, sessionId: `generated-session-${turn % SESSIONS}`, turnId: `generated-turn-${turn}`, status: "settled",
        createdAt: new Date(now - (SESSIONS * TURNS - turn) * 60_000).toISOString(), reportedTokens: 42, inputTokens: 30, outputTokens: 12 });
    };
    for (let turn = 0; turn < SESSIONS * TURNS; turn++) addTurn(turn);
    assert.equal(history.length, 300_000);
    const short = new DashboardHistory(() => history), query = { type: "dashboard.overview", range: { kind: "days", days: 30 } } as const;
    const read = () => dashboardOverview(snapshot, short.read(), runtime, query).dashboard;
    assert.equal(short.read().length, SESSIONS * TURNS * 2);
    read();
    const began = performance.now(), result = read(), elapsed = performance.now() - began;
    assert.deepEqual(result, dashboardOverview(snapshot, history, runtime, query).dashboard);
    assertLatencyBudget("Dashboard over 300,000 events and 30,000 model calls", elapsed, 250);

    addTurn(SESSIONS * TURNS);
    assert.equal(short.read().length, SESSIONS * TURNS * 2 + 2, "new events extend the selection");
    const removed = history.filter((event) => event.session_id !== "generated-session-1");
    history.length = 0; for (const event of removed) history.push(event);
    assert.ok(short.read().every((event) => event.session_id !== "generated-session-1"), "deleted sessions leave the selection");
    assert.deepEqual(read(), dashboardOverview(snapshot, history, runtime, query).dashboard);
  } finally { await f.close(); }
});
