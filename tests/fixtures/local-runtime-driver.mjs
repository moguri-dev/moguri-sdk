// Drives a chat of an installed service, for the Linux and Windows Local runtime qualifications.
// CI stretches harness deadlines on slower shared runners (#1); product latency budgets are never scaled.
const ciTime = (milliseconds) => milliseconds * Math.max(1, Number(process.env.MOGURI_TEST_TIME_SCALE) || 1);


export async function eventually(check, timeout, what) {
  for (const deadline = Date.now() + ciTime(timeout); !(await check());) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
/** Sends messages and answers approvals through whatever SDK connection `sdk` returns at that moment. */
export function sessionDriver(sdk) {
  const approvals = [], asked = [];
  const approve = async (id) => {
    const approval = current(id).pendingApproval;
    if (!approval || approvals.includes(approval.id)) return;
    approvals.push(approval.id); asked.push(approval.call.name);
    await sdk().command({ type: "approval.respond", sessionId: id, approvalId: approval.id, allow: true });
  };
  const current = (id) => sdk().sessions.get(id);
  const settled = async (id) => {
    await eventually(async () => {
      await approve(id);
      const value = current(id);
      return !value.turnId && ["completed", "stopped", "partial", "failed"].includes(value.status);
    }, 60_000, "the turn to settle");
    return current(id);
  };
  const send = async (id, text) => {
    await sdk().command({ type: "draft.save", sessionId: id, expectedRevision: current(id).draft.revision, text, attachments: [] });
    await eventually(async () => current(id).draft.text === text, 10_000, "the saved draft");
    await sdk().command({ type: "message.send", sessionId: id, expectedRevision: current(id).draft.revision, delivery: "queue" });
  };
  return { asked, approve, current, settled, send };
}
