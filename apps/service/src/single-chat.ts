import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MoguriError, parse, RouteWorkSchema, SINGLE_CHAT_MAX_ROUTES, SINGLE_CHAT_TASK_GUIDANCE, singleChatEnabled, singleChatFeed, singleChatRoutingPrompt, singleChatSession,
  type Attachment, type Command, type CommandResult, type EventInput, type ManagedWorkspace, type Project, type QueueItem, type Session, type SingleChatCommand, type SingleChatRole,
  type Snapshot, type StoredEvent,
} from "../../../packages/protocol/src/index.ts";
import { readGit } from "./project-git.ts";
import { userTurnText } from "./project-naming.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";
import { digest } from "./store.ts";

const OVERLAP_CHECK_MS = 30_000;
const OVERLAP_FILES = 20;
/** Files most changes touch, so sharing one says nothing about the work. */
const LOCKFILES = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock)$/;
interface Host {
  snapshot(): Snapshot; events(): StoredEvent[]; commit(events: EventInput[]): void;
  createSession(command: Extract<Command, { type: "session.create" }>, finish: WorkspaceFinish): Promise<CommandResult>;
  /** Refuses a project whose saved controls could not run a turn now. */
  validate(projectId: string): void;
  /** Queues a prompt in an existing task and resumes it when its last turn failed. */
  enqueue(session: Session, input: { text: string; attachments: Attachment[] }, finish: WorkspaceFinish): CommandResult;
  projectsNamed(project: string): Project[];
  steer(session: Session, text: string): Pick<QueueItem, "text" | "delivery" | "targetTurnId" | "clock"> | null;
  steered(session: Session, delivery: QueueItem["delivery"]): void;
  /** Lets both tasks read and message each other, unless the user already decided about that link. */
  link(first: Session, second: Session): EventInput[];
  /** Tells a task something at its next model step, without starting a turn. */
  tell(fromId: string, toId: string, text: string): EventInput[];
  wake(): void; closing(): boolean;
}
type Feed = Session & { singleChat: Extract<SingleChatRole, { role: "feed" }> };
export interface RoutedWork { title: string; project: string | null; status: "started" | "continued" | "refused"; taskId?: string; error?: string }

/** The project's own one-line description, so the router can tell projects apart by more than their name. */
function projectDescription(path: string): string | undefined {
  const read = (name: string) => { try { return readFileSync(join(path, name), "utf8").slice(0, 16 * 1024); } catch { return ""; } };
  let text = "";
  try { const value = (JSON.parse(read("package.json") || "{}") as { description?: unknown }).description; if (typeof value === "string") text = value; }
  catch { /* A broken package.json only costs the description. */ }
  text ||= read("README.md").split(/\n\s*\n/).map((part) => part.trim()).find((part) => /^[\p{L}\p{N}*_`"]/u.test(part)) ?? "";
  return text.replace(/\s+/g, " ").trim().slice(0, 160) || undefined;
}
/** Files this worktree changed since it left the default branch: committed, uncommitted and new ones. */
export async function changedFiles(workspace: Pick<ManagedWorkspace, "path" | "baseCommit">, signal: AbortSignal): Promise<string[]> {
  const base = await readGit(workspace.path, ["merge-base", "HEAD", "origin/HEAD"], signal).then((value) => value.trim(), () => workspace.baseCommit);
  // Without the in-memory index refresh, Git also names files whose content never changed.
  const lists = await Promise.all([["-c", "diff.autoRefreshIndex=true", "diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", base, "--"], ["ls-files", "--others", "--exclude-standard", "-z"]].map((args) => readGit(workspace.path, args, signal)));
  return lists.flatMap((list) => list.split("\0")).filter((file) => file && !LOCKFILES.test(file));
}

/**
 * The experimental single chat (D117). One project-free chat whose turns can only route: each request starts or continues an ordinary session
 * in the right project. Turning the setting on is the user's standing permission to start work in any imported project; approvals, deny
 * rules, Envs and budgets of the started sessions are unchanged.
 */
export class SingleChatRuntime {
  private readonly descriptions = new Map<string, string | undefined>();
  private readonly abort = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private checking = false;
  constructor(private readonly host: Host) {}
  start(): void {
    this.timer = setInterval(() => void this.checkOverlap(), OVERLAP_CHECK_MS);
    this.timer.unref();
  }
  close(): void { clearInterval(this.timer); this.abort.abort(); }

  private enabled(): boolean { return singleChatEnabled(this.host.snapshot().settings.values); }
  /** Whether this chat only routes now. With the mode off it is an ordinary chat. */
  routing(session: Session): session is Feed { return session.singleChat?.role === "feed" && this.enabled(); }
  private feed(): Feed {
    const feed = this.enabled() ? singleChatSession(this.host.snapshot().sessions) : undefined;
    if (feed?.singleChat?.role !== "feed") throw new MoguriError("single_chat_off", "Turn on the single chat in the experimental settings first.", 409);
    return feed as Feed;
  }
  private event<T extends EventInput["event_type"]>(session: Session, event_type: T, payload: Extract<EventInput, { event_type: T }>["payload"]): EventInput {
    return { event_type, payload, profile_id: this.host.snapshot().profileId, project_id: session.projectId, session_id: session.id } as EventInput;
  }
  private task(feed: Feed, id: string): Session {
    const task = this.host.snapshot().sessions.find((session) => session.id === id);
    if (task?.singleChat?.role !== "task" || task.singleChat.feedId !== feed.id) throw new MoguriError("single_chat_task", "The single chat only continues tasks it started. Use a task ID from the list.", 404);
    if (task.status === "archived") throw new MoguriError("archived", `${task.title} is archived. Start a new task instead.`, 409);
    return task;
  }

  async execute(command: SingleChatCommand, finish: WorkspaceFinish): Promise<CommandResult> {
    if (command.type === "single_chat.open") {
      if (!this.enabled()) throw new MoguriError("single_chat_off", "Turn on the single chat in the experimental settings first.", 409);
      const existing = () => singleChatSession(this.host.snapshot().sessions), open = existing();
      if (open) return finish([], { id: open.id });
      return this.host.createSession({ type: "session.create", projectId: null, title: "Single chat", overrides: { env: "Local" } }, Object.assign((events: EventInput[], result: CommandResult = {}) => {
        const other = existing();
        return other ? finish([], { id: other.id }) : finish([...events, { event_type: "single_chat.opened", profile_id: this.host.snapshot().profileId, session_id: result.id!, payload: { actor: "user" } }], result);
      }, { intent: finish.intent }));
    }
    const feed = this.feed(), task = this.task(feed, command.taskId);
    return this.host.enqueue(task, { text: command.text, attachments: [] }, Object.assign((events: EventInput[], result: CommandResult = {}) =>
      finish([...events, this.event(feed, "single_chat.routed", { taskId: task.id, turnId: result.id!, action: "continue", reply: command.text })], result), { intent: finish.intent }));
  }

  /** The `route_work` tool. Each route stands alone: one refused route never undoes or hides another. */
  async route(sessionId: string, turnId: string, args: unknown, intentId: string, signal: AbortSignal): Promise<{ routes: RoutedWork[]; failed: boolean }> {
    const feed = this.feed();
    if (feed.id !== sessionId || feed.turnId !== turnId) throw new MoguriError("single_chat_scope", "Only the single chat's running turn can hand over work.", 403);
    const { routes } = parse(RouteWorkSchema, args);
    if (feed.singleChat.routes.filter((route) => route.turnId === turnId).length + routes.length > SINGLE_CHAT_MAX_ROUTES) throw new MoguriError("single_chat_routes", `One message can start or continue at most ${SINGLE_CHAT_MAX_ROUTES} tasks.`);
    const userText = userTurnText(this.host.events(), feed.id, turnId).trim();
    const started = this.host.events().findLast((event) => event.event_type === "turn.started" && event.turn_id === turnId);
    const attachments = started?.event_type === "turn.started" ? started.payload.item.attachments : [];
    if (!userText && !attachments.length) throw new MoguriError("single_chat_source", "This turn has no message from the user, so there is nothing to hand over.", 403);
    const results: RoutedWork[] = [];
    for (const [index, route] of routes.entries()) {
      signal.throwIfAborted();
      const text = !userText || route.task.trim() === userText ? route.task : `${route.task}\n\nThe user's own message, for context. Do only the task above:\n${userText}`;
      const marked = (item: QueueItem): QueueItem => ({ ...item, singleChat: { userText } });
      const intent = { id: digest(JSON.stringify(["single-chat-route", intentId, index])), digest: digest(JSON.stringify(route)) };
      const finish = (action: "start" | "continue"): WorkspaceFinish => Object.assign((events: EventInput[], result: CommandResult = {}) => {
        const taskId = action === "start" ? result.id! : route.action === "continue" ? route.taskId : "";
        const queued: EventInput[] = action === "start" ? [{ event_type: "queue.enqueued", profile_id: this.host.snapshot().profileId, project_id: events.find((event) => event.event_type === "session.created")?.project_id ?? null, session_id: taskId,
          payload: { item: marked({ id: `single-chat-${intent.id}`, text, attachments, delivery: "queue" }) } }] : [];
        this.host.commit([...events.map((event) => event.event_type === "queue.enqueued" ? { ...event, payload: { item: marked(event.payload.item) } } : event), ...queued,
          this.event(feed, "single_chat.routed", { taskId, turnId, action })]);
        return result;
      }, { intent });
      try {
        if (route.action === "continue") {
          const task = this.task(feed, route.taskId);
          this.host.enqueue(task, { text, attachments }, finish("continue"));
          results.push({ taskId: task.id, title: task.title, project: this.projectName(task.projectId), status: "continued" });
          continue;
        }
        const matches = this.host.projectsNamed(route.project), project = matches[0];
        if (matches.length !== 1 || !project) throw new MoguriError("single_chat_project", matches.length ? `More than one project is named ${route.project}. Use its ID.` : `No project is named ${route.project}. Use an ID from the project list.`, 404);
        this.host.validate(project.id);
        const created = await this.host.createSession({ type: "session.create", projectId: project.id, title: route.title }, finish("start"));
        this.host.wake();
        results.push({ taskId: created.id!, title: route.title, project: project.name, status: "started" });
      } catch (error) {
        if (!(error instanceof MoguriError)) console.error("The single chat could not hand over a task:", error);
        results.push({ title: route.action === "start" ? route.title : route.taskId, project: route.action === "start" ? route.project : null, status: "refused",
          error: error instanceof Error ? error.message : "The task could not be started." });
      }
    }
    return { routes: results, failed: results.some((result) => result.status === "refused") };
  }
  private projectName(id: string | null): string | null { return this.host.snapshot().projects.find((project) => project.id === id)?.name ?? null; }

  /** What the router or one of its tasks is told besides its prompt. Empty for every other chat and while the mode is off. */
  guidance(session: Session): string {
    if (!session.singleChat || !this.enabled()) return "";
    if (session.singleChat.role === "task") return `\n\n${SINGLE_CHAT_TASK_GUIDANCE}`;
    const snapshot = this.host.snapshot(), feed = singleChatFeed(snapshot);
    for (const project of snapshot.projects) if (!this.descriptions.has(project.id)) this.descriptions.set(project.id, projectDescription(project.path));
    return `\n\n${singleChatRoutingPrompt({
      projects: snapshot.projects.map((project) => { const description = this.descriptions.get(project.id); return { id: project.id, name: project.name, ...(description ? { description } : {}) }; }),
      tasks: (feed?.tasks ?? []).toReversed().map((task) => ({ id: task.id, title: task.title, project: task.project ?? "", status: task.state, pullRequests: task.pullRequests.map((link) => link.url) })),
    })}`;
  }

  /** Two agents changing the same file: the one that started later is told to adapt. Each pair is reported once. */
  async checkOverlap(): Promise<void> {
    if (this.checking || this.host.closing() || !this.enabled()) return;
    this.checking = true;
    try {
      const snapshot = this.host.snapshot(), feed = singleChatSession(snapshot.sessions), tasks = singleChatFeed(snapshot)?.tasks ?? [];
      if (feed?.singleChat?.role !== "feed") return;
      const live = tasks.filter((task) => ["working", "waiting", "needs-you"].includes(task.state)).flatMap((task) => {
        const session = snapshot.sessions.find((value) => value.id === task.id)!, workspace = snapshot.managedWorkspaces.find((value) => value.id === session.workspaceId && value.status === "ready");
        return workspace ? [{ session, workspace }] : [];
      });
      const reported = new Set<string>((feed.singleChat.overlaps ?? []).map((overlap) => overlap.taskIds.join()));
      const pairs = live.flatMap((second, index) => second.session.turnId ? live.slice(0, index).filter((first) => first.workspace.projectId === second.workspace.projectId && !reported.has([first.session.id, second.session.id].join())).map((first) => ({ first, second })) : []);
      const files = new Map<string, Promise<string[]>>(), signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(OVERLAP_CHECK_MS)]);
      const read = (workspace: ManagedWorkspace) => { let list = files.get(workspace.id); if (!list) files.set(workspace.id, list = changedFiles(workspace, signal)); return list; };
      for (const { first, second } of pairs) {
        const [ours, theirs] = await Promise.all([read(first.workspace), read(second.workspace)]), shared = ours.filter((file) => theirs.includes(file)).slice(0, OVERLAP_FILES);
        if (shared.length) this.reportOverlap(feed.id, first.session.id, second.session.id, first.workspace.branch, shared);
      }
    } catch (error) {
      if (!this.host.closing()) console.error("Checking the single chat's tasks for overlapping work failed; it is retried shortly:", error instanceof MoguriError ? error.code : error);
    } finally { this.checking = false; }
  }
  private reportOverlap(feedId: string, firstId: string, secondId: string, branch: string, files: string[]): void {
    const { sessions } = this.host.snapshot(), session = (id: string) => sessions.find((value) => value.id === id);
    const feed = session(feedId), first = session(firstId), second = session(secondId);
    if (this.host.closing() || !feed || !first || !second?.turnId) return;
    const list = files.map((file) => JSON.stringify(file)).join(", ");
    const steer = this.host.steer(second, `Moguri noticed that another agent, ${JSON.stringify(first.title)} (session ${first.id}, branch ${branch}), is changing the same files: ${list}. It started first and keeps going. Read its branch before you change these files again, build on its changes or leave those parts to it, and don't undo them. If your task can't continue without its result, finish what you can and say so in your reply.`);
    if (!steer) return;
    const item: QueueItem = { id: digest(JSON.stringify(["single-chat-overlap", firstId, secondId])), attachments: [], ...steer, singleChat: { userText: null } };
    this.host.commit([this.event(feed, "single_chat.overlap_found", { taskIds: [firstId, secondId], files }),
      ...this.host.link(first, second),
      this.event(second, "queue.enqueued", { item }),
      ...(steer.delivery === "interrupt" ? [this.event(second, "queue.reordered", { messageIds: [item.id, ...second.queue.map((value) => value.id)] })] : [])]);
    this.host.commit(this.host.tell(second.id, first.id, `Another agent, ${JSON.stringify(second.title)}, is changing the same files: ${list}. You started first, so continue. It was told to adapt to your changes.`));
    this.host.steered(second, steer.delivery); this.host.wake();
  }
}
