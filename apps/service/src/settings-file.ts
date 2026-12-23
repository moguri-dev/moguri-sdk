import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { Value } from "typebox/value";
import {
  ApplicationPreferencesSchema, BudgetLimitSchema, defaultProjectSettings, GLOBAL_PROFILE_ID, hostedProvider, isRecord, MAX_SETTINGS_FILE_BYTES, MoguriError,
  normalizeApplicationPreferences, normalizeSettings, PROFILE_ID, ProjectSettingsSchema, SETTINGS_FILE_FORMAT, SETTINGS_FILE_VERSION, SettingsSchema,
  type ApplicationConfiguration, type ArtifactExport, type Command, type CommandResult, type ProfileCatalog, type Project, type ProjectConfiguration, type SettingsFile,
  type SettingsFilePreview, type SettingsFileProfile, type SettingsFileProject, type SettingsFileStatus, type SettingsRestoration, type Snapshot, type StoredEvent, type UserSettings,
} from "../../../packages/protocol/src/index.ts";
import { globalFile, readGlobalFile, textDigest, writeGlobalFile } from "./global-folder.ts";
import type { EventStore } from "./store.ts";
import { folderRelativePath } from "../../../packages/protocol/src/workspace-folders.ts";

export interface SettingsMaterial { settings: UserSettings; projects: Project[]; configurations: ProjectConfiguration[] }
export interface SettingsFileHost {
  catalog(): ProfileCatalog;
  application(): ApplicationConfiguration;
  material(profileId: string): SettingsMaterial;
  snapshot(profileId: string): Promise<Snapshot>;
  execute(profileId: string, command: Command): Promise<CommandResult>;
  createProfile(name: string, color: string | null): Promise<string>;
  changed(): void;
}
const WRITE_DELAY_MS = 300;
const savedEvents = new Set<StoredEvent["event_type"]>(["settings.updated", "policy.updated", "project.added", "project.removed", "project.relocated", "project.configured"]);
/** Settings that name a file or folder on this computer. Only these change between `/Users/name/` and `~/`. */
const pathKeys = new Set(["path", "appPath", "worktreesFolder", "identityFile", "executable", "executablePath", "configPath", "bundlePath", "trustRootPath"]);
function mapPaths<T>(value: T, change: (path: string) => string): T {
  if (Array.isArray(value)) return value.map((entry) => mapPaths(entry, change)) as T;
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key, typeof entry === "string" ? pathKeys.has(key) || key === "command" && value.type === "stdio" ? change(entry) : entry : mapPaths(entry, change)])) as T;
}
const portable = (path: string, home = homedir()) => {
  const inside = folderRelativePath(home, path);
  return inside === null ? path : inside === "." ? "~" : `~/${inside}`;
};
const local = (path: string, home = homedir()) => path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Leaves out what only means something on this computer or in this profile's secret backend. */
function savedSettings(values: UserSettings): Partial<UserSettings> {
  const { hostedDeviceId: _device, onboarding: _onboarding, ...settings } = structuredClone(values);
  delete settings.sandbox.qualification; delete settings.voice.model;
  for (const entry of settings.skillSwitches ?? []) delete entry.trust;
  return mapPaths(settings, portable);
}
function savedProject(project: Project, configuration: ProjectConfiguration | undefined): SettingsFileProject {
  const settings = structuredClone(configuration?.values ?? defaultProjectSettings());
  if (settings.sandbox) delete settings.sandbox.qualification;
  return { id: project.id, name: project.name, path: portable(project.path), color: configuration?.color ?? "#a8d7bc", settings: mapPaths(settings, portable) };
}
/** Reads each section on its own, so one that a different Moguri version changed doesn't lose the others. */
function readSettings(value: unknown, unreadable: string[], owner: string): Partial<UserSettings> {
  if (!isRecord(value)) throw new MoguriError("settings_file", `${owner} has no settings. Nothing was imported.`, 422);
  const properties = SettingsSchema.properties, result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(mapPaths(value, local))) {
    const schema = Object.hasOwn(properties, key) ? properties[key as keyof typeof properties] : undefined;
    if (schema && Value.Check(schema, entry)) result[key] = entry;
    else unreadable.push(`${owner}: ${key}`);
  }
  return result as Partial<UserSettings>;
}
export function parseSettingsFile(text: string): { file: SettingsFile; unreadable: string[] } {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new MoguriError("settings_file", "This settings file is not valid JSON. Nothing was imported.", 422); }
  if (!isRecord(value) || value.format !== SETTINGS_FILE_FORMAT) throw new MoguriError("settings_file", "This is not a Moguri settings file. Nothing was imported.", 422);
  if (value.version !== SETTINGS_FILE_VERSION) throw new MoguriError("settings_file_version", "A different Moguri version wrote this settings file. Update Moguri, then import it again.", 409);
  const unreadable: string[] = [];
  const text80 = (entry: unknown): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 128;
  const color = (entry: unknown) => typeof entry === "string" && /^#[a-fA-F0-9]{6}$/.test(entry) ? entry : null;
  if (!Array.isArray(value.profiles) || !value.profiles.length || value.profiles.length > 100) throw new MoguriError("settings_file", "This settings file lists no profiles. Nothing was imported.", 422);
  const profiles = value.profiles.map((profile: unknown): SettingsFileProfile => {
    if (!isRecord(profile) || !text80(profile.id) || !text80(profile.name)) throw new MoguriError("settings_file", "This settings file has a profile without a name. Nothing was imported.", 422);
    const owner = profile.name, projects = (Array.isArray(profile.projects) ? profile.projects : []).flatMap((project: unknown): SettingsFileProject[] => {
      const settings = isRecord(project) ? mapPaths(project.settings, local) : null;
      if (!isRecord(project) || !text80(project.id) || !text80(project.name) || typeof project.path !== "string" || !isAbsolute(local(project.path)) || !Value.Check(ProjectSettingsSchema, settings)) {
        unreadable.push(`${owner}: project ${isRecord(project) && text80(project.name) ? project.name : "without a name"}`); return [];
      }
      return [{ id: project.id, name: project.name, path: local(project.path), color: color(project.color) ?? "#a8d7bc", settings }];
    });
    return { id: profile.id, name: owner, color: color(profile.color), settings: readSettings(profile.settings, unreadable, owner), projects };
  });
  const application = Value.Check(ApplicationPreferencesSchema, value.application) ? value.application : null;
  if (!application) unreadable.push("application");
  const envs = ["Local", "Sandbox", "Remote"] as const, allowedEnvs = Array.isArray(value.allowedEnvs) ? envs.filter((env) => (value.allowedEnvs as unknown[]).includes(env)) : [];
  // Guessing here could allow an Env the user had turned off.
  if (!allowedEnvs.length) throw new MoguriError("settings_file", "This settings file doesn't say which environments are allowed. Nothing was imported.", 422);
  const globalBudget = Value.Check(BudgetLimitSchema, value.globalBudget) ? value.globalBudget : null;
  if (!globalBudget && value.globalBudget !== null) throw new MoguriError("settings_file", "This settings file has an unreadable global budget. Nothing was imported.", 422);
  return { unreadable, file: { format: SETTINGS_FILE_FORMAT, version: SETTINGS_FILE_VERSION, application: normalizeApplicationPreferences(application ?? { menuBar: true, automaticUpdates: true }), allowedEnvs: [...allowedEnvs], globalBudget, profiles } };
}
/** The settings to save for a profile. Accounts, keys and reviewed trust stay as they are here; `attention` says what to redo. */
export function restoredSettings(saved: Partial<UserSettings>, current: UserSettings, snapshot: Pick<Snapshot, "sessions" | "projects" | "notificationSounds">, attention: string[], unreadable: ReadonlySet<string> = new Set()): UserSettings {
  // A section the file leaves out was at its default there; a section this version could not read stays as it is here.
  const kept = Object.fromEntries(Object.entries(current).filter(([key]) => unreadable.has(key)));
  const next = normalizeSettings(structuredClone({ ...kept, ...saved }) as Partial<UserSettings>);
  for (const id of saved.hostedProviders ?? []) if (!current.hostedProviders?.includes(id)) attention.push(`Connect ${hostedProvider(id)?.name ?? id} again.`);
  for (const key of ["hostedProviders", "hostedProviderOptions", "hostedDeviceId", "onboarding"] as const) {
    if (current[key] === undefined) delete next[key]; else Object.assign(next, { [key]: current[key] });
  }
  for (const endpoint of next.localModels) if (endpoint.auth !== "none" && !current.localModels.some((entry) => entry.id === endpoint.id && entry.baseUrl === endpoint.baseUrl)) attention.push(`Add the key for ${endpoint.name} again.`);
  for (const server of next.mcpServers) if (server.transport.type === "http" && server.transport.auth !== "none" && !current.mcpServers.some((entry) => entry.id === server.id)) attention.push(`Sign in to the MCP server ${server.name} again.`);
  // A speech model is only ever selected through its own file and license review.
  if (current.voice.model) next.voice.model = current.voice.model; else delete next.voice.model;
  if (next.voice.enabled !== false && current.voice.enabled === false) { next.voice.enabled = false; attention.push("Turn on voice dictation again."); }
  const { qualification, ...sandbox } = current.sandbox, { qualification: _saved, ...wanted } = next.sandbox;
  next.sandbox = same(sandbox, wanted) && qualification ? current.sandbox : wanted;
  if (next.sandboxManagement?.enabled && !current.sandboxManagement?.enabled) { next.sandboxManagement = { ...next.sandboxManagement, enabled: false }; attention.push("Set up Sandbox again."); }
  if (next.skillSwitches) next.skillSwitches = next.skillSwitches.map(({ trust: _trust, ...entry }) => {
    const trust = current.skillSwitches?.find((other) => other.sourceId === entry.sourceId && other.path === entry.path)?.trust;
    return trust ? { ...entry, trust } : entry;
  });
  const known = (scope: { kind: string; sessionId?: string; projectId?: string }) => scope.kind === "session" ? snapshot.sessions.some((session) => session.id === scope.sessionId) :
    scope.kind !== "project" || snapshot.projects.some((project) => project.id === scope.projectId);
  if (next.permissions.remembered) next.permissions.remembered = next.permissions.remembered.filter((grant) => known(grant.scope));
  if (next.permissions.webAllowlist) next.permissions.webAllowlist = next.permissions.webAllowlist.filter((entry) => known(entry.scope));
  for (const key of ["needsInputSound", "completedSound"] as const) {
    const sound = next.notifications[key];
    if (sound && sound.id !== "default" && !snapshot.notificationSounds.some((entry) => entry.id === sound.id)) { next.notifications[key] = { ...sound, id: "default" }; attention.push("Import your notification sounds again."); }
  }
  return next;
}
const message = (error: unknown) => error instanceof Error ? error.message : "unknown error";

/** D102. Mirrors every setting to `~/.moguri/settings.json` and applies such a file on a clean install or when the user imports one. */
export class SettingsFileRuntime {
  private readonly path: string | null;
  private restoration: SettingsRestoration | null;
  private written: string | null = null;
  private previous = false;
  private diagnostic: string | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  /** One write, import or project adoption at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  private ready = false;
  private closed = false;
  constructor(private readonly global: EventStore, home: string | undefined, private readonly host: SettingsFileHost) {
    this.path = home ? globalFile(home, "settings.json") : null;
    const event = global.eventsOfTypes(["application.settings_restored"]).at(-1);
    this.restoration = event?.event_type === "application.settings_restored" ? event.payload.restoration : null;
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work); this.chain = result.catch(() => undefined); return result;
  }
  private get previousPath() { return this.path!.replace(/\.json$/, ".previous.json"); }
  text(): string {
    const catalog = this.host.catalog(), application = this.host.application().values;
    const profiles = catalog.profiles.filter((profile) => profile.status === "ready").sort((a, b) => Number(b.id === PROFILE_ID) - Number(a.id === PROFILE_ID)).map((profile): SettingsFileProfile => {
      const { settings, projects, configurations } = this.host.material(profile.id);
      return { id: profile.id, name: profile.name, color: profile.color, settings: savedSettings(settings),
        projects: [...projects.filter((project) => !project.workspaceFolderId).map((project) => savedProject(project, configurations.find((entry) => entry.projectId === project.id))),
          // A project that isn't on this computer yet keeps its saved settings in the file.
          ...(this.restoration?.pendingProjects ?? []).filter((entry) => entry.profileId === profile.id).map(({ project }) => ({ ...project, path: portable(project.path), settings: mapPaths(project.settings, portable) }))] };
    });
    const file: SettingsFile = { format: SETTINGS_FILE_FORMAT, version: SETTINGS_FILE_VERSION, application, allowedEnvs: catalog.environmentPolicy.allowedEnvs, globalBudget: catalog.globalBudget.limit, profiles };
    return `${JSON.stringify(file, null, 2)}\n`;
  }
  export(): ArtifactExport {
    const text = this.text(); return { filename: "moguri-settings.json", mediaType: "application/json", text, digest: textDigest(text) };
  }
  async status(): Promise<SettingsFileStatus> {
    return { path: this.path, diagnostic: this.diagnostic, previousPath: this.path && this.previous ? this.previousPath : null, restoration: structuredClone(this.restoration) };
  }
  /** A commit in this profile, or a global change when there are no events. */
  noticed(profileId: string, events: readonly StoredEvent[]): void {
    if (!this.ready || this.closed || profileId !== GLOBAL_PROFILE_ID && !events.some((event) => savedEvents.has(event.event_type))) return;
    if (this.restoration?.pendingProjects.length && events.some((event) => event.event_type === "project.added")) this.adopt(false);
    this.schedule();
  }
  private schedule(): void {
    if (!this.path || this.closed) return;
    this.timer ??= setTimeout(() => { this.timer = undefined; void this.enqueue(() => this.write()); }, WRITE_DELAY_MS).unref();
  }
  private async write(text?: string): Promise<void> {
    if (!this.path) return;
    try {
      text ??= this.text();
      if (text === this.written) return;
      const current = await readGlobalFile(this.path, MAX_SETTINGS_FILE_BYTES);
      if (current !== text) {
        if (current !== null && current !== this.written) { await writeGlobalFile(this.previousPath, current); this.previous = true; }
        await writeGlobalFile(this.path, text);
      }
      this.written = text;
      if (this.diagnostic) { this.diagnostic = null; this.host.changed(); }
    } catch (error) {
      const diagnostic = `Moguri could not save ${this.path}: ${message(error)}`;
      console.error(diagnostic);
      if (diagnostic !== this.diagnostic) { this.diagnostic = diagnostic; this.host.changed(); }
    }
  }
  /** Starts mirroring. On a clean install the existing file is applied first, so clients connect to the restored settings. */
  async start(clean: boolean): Promise<void> {
    if (this.path) this.previous = await stat(this.previousPath).then((file) => file.isFile(), () => false);
    if (clean && this.path) {
      try {
        const text = await readGlobalFile(this.path, MAX_SETTINGS_FILE_BYTES);
        if (text !== null) {
          const restoration = await this.apply(text, "clean-install");
          this.record(restoration);
          console.error(`Restored settings from ${this.path}${restoration.attention.length ? `; ${restoration.attention.length} items need attention` : ""}.`);
        }
      } catch (error) { console.error(`${this.path} was not restored and is kept as ${this.previousPath}:`, message(error)); }
    }
    this.ready = true;
    await this.enqueue(() => this.write());
    if (this.restoration?.pendingProjects.length) this.adopt(true);
  }
  private async read(path: string | undefined): Promise<{ path: string; text: string }> {
    const target = path ?? this.path;
    if (!target) throw new MoguriError("settings_file_isolated", "This Moguri uses its own state folder and has no ~/.moguri/settings.json. Choose a settings file.", 409);
    if (!isAbsolute(target) || resolve(target) !== target) throw new MoguriError("settings_file_path", "Choose the absolute path of a settings file.");
    const text = await readGlobalFile(target, MAX_SETTINGS_FILE_BYTES);
    if (text === null) throw new MoguriError("settings_file_missing", `${target} does not exist. Nothing was imported.`, 404);
    return { path: target, text };
  }
  async preview(path?: string): Promise<SettingsFilePreview> {
    const source = await this.read(path), { file, unreadable } = parseSettingsFile(source.text), catalog = this.host.catalog();
    return { path: source.path, digest: textDigest(source.text), unreadable,
      profiles: file.profiles.map((profile) => ({ name: profile.name, exists: this.match(profile, catalog) !== undefined, projects: profile.projects.length })) };
  }
  import(command: { path?: string; expectedDigest: string }, finish: (restoration: SettingsRestoration) => CommandResult): Promise<CommandResult> {
    return this.enqueue(async () => {
      const { text } = await this.read(command.path);
      if (textDigest(text) !== command.expectedDigest) throw new MoguriError("settings_file_changed", "The settings file changed since you reviewed it. Review it again; nothing was imported.", 409);
      const restoration = await this.apply(text, "import"), result = finish(restoration);
      this.restoration = restoration; this.schedule(); this.adopt(true);
      return result;
    });
  }
  private record(restoration: SettingsRestoration): void {
    this.global.commit([{ event_type: "application.settings_restored", profile_id: GLOBAL_PROFILE_ID, payload: { restoration } }]);
    this.restoration = restoration;
  }
  private match(profile: SettingsFileProfile, catalog: ProfileCatalog): string | undefined {
    return (catalog.profiles.find((entry) => entry.id === profile.id) ?? catalog.profiles.find((entry) => entry.name.toLowerCase() === profile.name.trim().toLowerCase()))?.id;
  }
  /** Each part is saved by its normal user command, so every check on a hand-made change also covers a restored one. */
  private async apply(text: string, origin: SettingsRestoration["origin"]): Promise<SettingsRestoration> {
    const { file, unreadable } = parseSettingsFile(text), attention = unreadable.map((entry) => `Not restored, this version can't read it: ${entry}.`);
    const pendingProjects: SettingsRestoration["pendingProjects"] = [];
    let partial = unreadable.length > 0;
    const attempt = async (what: string, work: () => Promise<unknown>) => {
      try { await work(); } catch (error) { partial = true; attention.push(`${what} not restored: ${message(error)}`); }
    };
    // The allowed environments come first, so nothing restored later starts under a looser policy.
    await attempt("Allowed environments were", async () => {
      if (!same([...this.host.catalog().environmentPolicy.allowedEnvs].sort(), [...file.allowedEnvs].sort())) await this.host.execute(PROFILE_ID, { type: "policy.set", allowedEnvs: file.allowedEnvs });
    });
    const global = file.profiles.find((profile) => profile.id === PROFILE_ID)?.settings.startup?.global;
    for (const profile of file.profiles) await attempt(`Settings of ${profile.name} were`, async () => {
      const id = this.match(profile, this.host.catalog()) ?? await this.host.createProfile(profile.name, profile.color);
      const target = this.host.catalog().profiles.find((entry) => entry.id === id)!;
      if (target.name !== profile.name || target.color !== profile.color) await attempt(`The name and color of ${profile.name} were`, () =>
        this.host.execute(PROFILE_ID, { type: "profile.update", targetProfileId: id, expectedRevision: target.revision, changes: { name: profile.name, color: profile.color } }));
      pendingProjects.push(...profile.projects.map((project) => ({ profileId: id, project })));
      const snapshot = await this.host.snapshot(id), notes: string[] = [], prefix = `${profile.name}: `;
      const settings = restoredSettings(profile.settings, snapshot.settings.values, snapshot, notes, new Set(unreadable.filter((entry) => entry.startsWith(prefix)).map((entry) => entry.slice(prefix.length))));
      if (global) settings.startup = { ...settings.startup, global };
      attention.push(...[...new Set(notes)].map((note) => file.profiles.length > 1 ? `${profile.name}: ${note}` : note));
      if (!same(settings, snapshot.settings.values)) await this.host.execute(id, { type: "settings.update", settings, expectedRevision: snapshot.settings.revision, acknowledgePromptRisk: true });
    });
    await attempt("The global budget was", async () => {
      const current = this.host.catalog().globalBudget;
      if (!same(current.limit, file.globalBudget)) await this.host.execute(PROFILE_ID, { type: "profile.global.budget", expectedRevision: current.revision, limit: file.globalBudget, confirmRisk: true });
    });
    if (!unreadable.includes("application")) await attempt("App preferences were", async () => {
      const current = this.host.application(), { instructionsSource = null, ...values } = file.application;
      if (!same(current.values, file.application)) await this.host.execute(PROFILE_ID, { type: "application.configure", expectedRevision: current.revision,
        changes: { ...values, ...(same(current.values.instructionsSource, instructionsSource) ? {} : { instructionsSource }) } });
    });
    return { id: randomUUID(), at: new Date().toISOString(), origin, digest: textDigest(text), status: partial ? "partial" : "completed", attention, pendingProjects };
  }
  /** Applies saved project settings to projects that exist here now. `register` also adds projects whose folder is already on disk. */
  private adopt(register: boolean): void {
    void this.enqueue(async () => {
      const restoration = this.restoration; if (!restoration || this.closed) return;
      const attention = [...restoration.attention], pendingProjects: SettingsRestoration["pendingProjects"] = [];
      for (const entry of restoration.pendingProjects) {
        try { if (this.closed || !await this.adoptProject(entry.profileId, entry.project, register)) pendingProjects.push(entry); }
        catch (error) { attention.push(`Settings of project ${entry.project.name} were not restored: ${message(error)}`); }
      }
      if (pendingProjects.length === restoration.pendingProjects.length || this.closed) return;
      this.record({ ...restoration, attention, pendingProjects }); this.schedule(); this.host.changed();
    }).catch((error: unknown) => console.error("Saved project settings were not restored:", message(error)));
  }
  private async adoptProject(profileId: string, saved: SettingsFileProject, register: boolean): Promise<boolean> {
    const path = await realpath(saved.path).catch(() => null);
    if (!path || !(await stat(path)).isDirectory()) return false;
    const find = () => this.host.material(profileId).projects.find((project) => project.path === path);
    let project = find();
    if (!project && register) {
      const free = /^[A-Za-z0-9_-]{1,80}$/.test(saved.name) && !this.host.material(profileId).projects.some((entry) => entry.name.toLowerCase() === saved.name.toLowerCase());
      await this.host.execute(profileId, { type: "project.add", path, ...(free ? { name: saved.name } : {}) }); project = find();
    }
    if (!project) return false;
    const id = project.id, revision = () => this.host.material(profileId).configurations.find((entry) => entry.projectId === id)?.revision ?? 0;
    const settings = structuredClone(saved.settings), prefix = `p-${saved.id.slice(0, 8)}-`;
    // Project MCP servers carry their project's identity, which is new on this computer.
    for (const server of settings.mcpServers) {
      if (server.id.startsWith(prefix)) server.id = `p-${id.slice(0, 8)}-${server.id.slice(prefix.length)}`;
      if (server.projectIds) server.projectIds = server.projectIds.map((entry) => entry === saved.id ? id : entry);
    }
    await this.host.execute(profileId, { type: "project.settings", projectId: id, expectedRevision: revision(), settings });
    const configuration = this.host.material(profileId).configurations.find((entry) => entry.projectId === id);
    if (configuration && configuration.color !== saved.color) await this.host.execute(profileId, { type: "project.organize", projectId: id, expectedRevision: configuration.revision, folderId: configuration.folderId, color: saved.color, order: configuration.order });
    const { settings: values } = this.host.material(profileId);
    if (id !== saved.id && values.mcpServers.some((server) => server.projectIds?.includes(saved.id))) {
      const { settings: current } = await this.host.snapshot(profileId);
      await this.host.execute(profileId, { type: "settings.update", expectedRevision: current.revision, acknowledgePromptRisk: false, settings: { ...current.values,
        mcpServers: current.values.mcpServers.map((server) => server.projectIds ? { ...server, projectIds: server.projectIds.map((entry) => entry === saved.id ? id : entry) } : server) } });
    }
    return true;
  }
  /** Saves the last changes. The text is read before the first await, while every profile is still open. */
  async close(): Promise<void> {
    if (this.closed) { await this.chain; return; }
    clearTimeout(this.timer); this.timer = undefined;
    const text = this.ready && this.path ? this.text() : undefined;
    this.closed = true;
    await this.enqueue(async () => { if (text !== undefined) await this.write(text); });
    if (this.global.db.isOpen) this.global.close();
  }
}
