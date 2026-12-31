import { Type, type Static, type TSchema } from "typebox";
import type { GitHubConnection, LinearConnection } from "./preferences.ts";
import { Value } from "typebox/value";
import { isRecord } from "./core.ts";
import { KanbanPreferencesSchema } from "./kanban.ts";
import type { GithubSourceBinding } from "./github-workflows.ts";

const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 128 });
const revision = Type.Integer({ minimum: 0 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const PackageManagerSchema = Type.Union([Type.Literal("npm"), Type.Literal("pnpm"), Type.Literal("python"), Type.Literal("cargo"), Type.Literal("go")]);
export type PackageManager = Static<typeof PackageManagerSchema>;
export const DependencyRegistryConfigSchema = object({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  url: Type.String({ minLength: 1, maxLength: 2048 }),
  packages: Type.Array(Type.String({ minLength: 1, maxLength: 214 }), { minItems: 1, maxItems: 100 }),
  advisoryUrl: Type.String({ minLength: 1, maxLength: 2048 }),
  sharePrivateMetadata: Type.Boolean(),
});
export type DependencyRegistryConfig = Static<typeof DependencyRegistryConfigSchema>;
export interface DependencyRegistry extends DependencyRegistryConfig {
  id: string; profileId: string; revision: number; credentialRevision: string;
}
export interface DependencyRegistryPreview extends DependencyRegistry {
  credential: "configured" | "required"; diagnostic: string;
}
export interface WorkspaceEventPayloads {
  "cache.registry.saved": { registry: DependencyRegistry };
  "cache.registry.removed": { registryId: string };
}
export const IssueKindSchema = Type.Union([Type.Literal("feature"), Type.Literal("bug"), Type.Literal("misc")]);
export type IssueKind = Static<typeof IssueKindSchema>;
export const BoardConfigSchema = object({
  columns: Type.Array(object({ id: Type.String({ pattern: "^[a-z][a-z0-9-]{0,39}$" }), name: Type.String({ minLength: 1, maxLength: 60 }) }), { minItems: 2, maxItems: 12 }),
  mergedColumnId: id, autoRefreshPrs: Type.Boolean(),
  githubAccess: Type.Union([Type.Literal("public"), Type.Literal("gh-cli")]),
  linear: object({ enabled: Type.Boolean(), teamId: Type.String({ maxLength: 128 }) }),
  kanban: Type.Optional(KanbanPreferencesSchema),
  githubSync: Type.Optional(object({
    importIssues: Type.Boolean(),
    phases: object({ backlog: id, inProgress: id, review: id, done: id }),
  })),
});
export type BoardConfig = Static<typeof BoardConfigSchema>;
export interface GithubBoardSource {
  repository: string; repositoryId: number; account: string; accountId: string; binding: GithubSourceBinding;
  remote: { name: string; fetchUrl: string };
}
export interface IssueBoard extends BoardConfig { projectId: string; revision: number; githubSource?: GithubBoardSource }
export const defaultBoard = (projectId: string): IssueBoard => ({
  projectId, revision: 0, columns: [{ id: "backlog", name: "Backlog" }, { id: "in-progress", name: "In progress" }, { id: "review", name: "Review" }, { id: "done", name: "Done" }],
  mergedColumnId: "done", autoRefreshPrs: true, githubAccess: "public", linear: { enabled: false, teamId: "" },
});
export interface PullRequestLink {
  url: string; repo: string; number: number; state: "unknown" | "open" | "closed" | "merged";
  draft?: boolean | null;
  checkedAt: string | null; diagnostic: string | null;
  readyToMerge?: boolean; headSha?: string;
  /** CI on the observed head (check runs plus commit statuses), since protocol 131. Absent when not read. */
  checks?: PullRequestChecks;
  /** GitHub's current URL when the repository was renamed or transferred after this link was recorded. */
  movedTo?: string;
}
/** Protocol 149 (D145): one GitHub pull request or issue at a glance, read by its address. It needs no project and links nothing. */
/** D151. One open pull request, dependency update or security alert of a project. */
export interface GithubFeedItem {
  kind: "pull" | "dependency" | "vulnerability"; projectId: string; repository: string; number: number; url: string; title: string; updatedAt: string; author: string | null;
  draft?: boolean; severity?: "critical" | "high" | "medium" | "low"; package?: string;
}
/** A list that could not be read, so an empty feed is never mistaken for "nothing open". */
export interface GithubFeedProblem { projectId: string; list: "pulls" | "vulnerabilities"; message: string }
export type GithubFeedGroup = "project" | "kind" | "none";
export interface GithubFeedOptions { group?: GithubFeedGroup; sort?: "newest" | "oldest" | "severity"; kinds?: GithubFeedItem["kind"][]; projectIds?: string[]; text?: string }
const SEVERITY = { critical: 0, high: 1, medium: 2, low: 3 } as const;
/** Filters, sorts and groups a feed the same way in every client. Groups keep the order of their first item. */
export function arrangeGithubFeed(items: readonly GithubFeedItem[], options: GithubFeedOptions = {}): { key: string; items: GithubFeedItem[] }[] {
  const wanted = options.text?.trim().toLowerCase(), groups = new Map<string, GithubFeedItem[]>(), rank = (item: GithubFeedItem) => item.severity ? SEVERITY[item.severity] : 4;
  const sorted = items.filter((item) => (!options.kinds?.length || options.kinds.includes(item.kind)) && (!options.projectIds?.length || options.projectIds.includes(item.projectId)) &&
    (!wanted || `${item.title} ${item.repository}#${item.number} ${item.author ?? ""} ${item.package ?? ""}`.toLowerCase().includes(wanted)))
    .sort((a, b) => (options.sort === "severity" ? rank(a) - rank(b) : 0) || (options.sort === "oldest" ? a.updatedAt.localeCompare(b.updatedAt) : b.updatedAt.localeCompare(a.updatedAt)) || a.url.localeCompare(b.url));
  for (const item of sorted) { const key = options.group === "none" ? "" : options.group === "kind" ? item.kind : item.projectId; groups.set(key, [...groups.get(key) ?? [], item]); }
  return [...groups].map(([key, items]) => ({ key, items }));
}
export interface GithubCard {
  kind: "pull" | "issue"; url: string; repository: string; number: number;
  title: string; state: "open" | "closed" | "merged"; author: string | null; updatedAt: string | null;
  /** The description as plain Markdown source, cut to 2,000 characters. */
  text: string; labels: string[]; comments: number; readAt: string;
  draft?: boolean; branch?: string; base?: string; additions?: number; deletions?: number; changedFiles?: number;
  /** CI on an open pull request's head. Absent when none was read. */
  checks?: PullRequestChecks;
}
export interface PullRequestChecks { total: number; failed: number; running: number; truncated: boolean }
const count = Type.Integer({ minimum: 0, maximum: 100_000 });
export const PullRequestChecksSchema = object({ total: count, failed: count, running: count, truncated: Type.Boolean() });
export function observedPrReadiness(value: unknown): boolean | undefined {
  if (!isRecord(value) || typeof value.mergeable !== "boolean" || typeof value.mergeable_state !== "string" || typeof value.draft !== "boolean" ||
    !isRecord(value.head) || typeof value.head.sha !== "string" || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value.head.sha)) return undefined;
  return value.state === "open" && value.draft === false && value.mergeable === true && value.mergeable_state === "clean";
}
export const PullRequestLinkSchema = object({
  url: Type.String({ minLength: 1, maxLength: 2048 }), repo: Type.String({ minLength: 3, maxLength: 200 }),
  number: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  state: Type.Union([Type.Literal("unknown"), Type.Literal("open"), Type.Literal("closed"), Type.Literal("merged")]),
  draft: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  checkedAt: Type.Union([Type.String({ maxLength: 40 }), Type.Null()]),
  diagnostic: Type.Union([Type.String({ maxLength: 4000 }), Type.Null()]),
  readyToMerge: Type.Optional(Type.Boolean()), headSha: Type.Optional(Type.String({ pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" })),
  checks: Type.Optional(PullRequestChecksSchema), movedTo: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
});
export const GithubIssueLinkSchema = object({
  nodeId: Type.String({ pattern: "^[A-Za-z0-9_+/=-]{1,256}$" }), databaseId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  repo: Type.String({ pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" }), number: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  url: Type.String({ minLength: 1, maxLength: 2048 }),
  state: Type.Union([Type.Literal("open"), Type.Literal("closed")]),
  stateReason: Type.Union([Type.Literal("completed"), Type.Literal("not_planned"), Type.Literal("duplicate"), Type.Null()]),
  updatedAt: Type.String({ minLength: 1, maxLength: 40 }), checkedAt: Type.String({ minLength: 1, maxLength: 40 }),
  diagnostic: Type.Union([Type.String({ minLength: 1, maxLength: 4000 }), Type.Null()]),
  sourceDigest: hash, titleDigest: hash, bodyDigest: hash,
  pullRequests: Type.Array(PullRequestLinkSchema, { maxItems: 100 }),
});
export interface LocalIssue {
  id: string; projectId: string; number: number; title: string; body: string; kind: IssueKind;
  phaseId: string; revision: number; archived: boolean; createdAt: string; updatedAt: string;
  order?: number;
  pullRequest: PullRequestLink | null;
  linear: { id: string; identifier: string; url: string; updatedAt: string } | null;
  github?: GithubIssueLink | null;
}
export interface GithubIssueLink {
  nodeId: string; databaseId: number; repo: string; number: number; url: string;
  state: "open" | "closed"; stateReason: "completed" | "not_planned" | "duplicate" | null;
  updatedAt: string; checkedAt: string; diagnostic: string | null;
  sourceDigest: string; titleDigest: string; bodyDigest: string;
  pullRequests: PullRequestLink[];
}
export interface IssuePosition { issueId: string; phaseId: string; order: number }
export type IssueInput = Pick<LocalIssue, "title" | "body" | "kind" | "phaseId"> & { pullRequestUrl: string | null };
const issueFields = {
  title: Type.String({ minLength: 1, maxLength: 256 }), body: Type.String({ maxLength: 64 * 1024 }), kind: IssueKindSchema,
  phaseId: id, pullRequestUrl: Type.Union([Type.String({ minLength: 1, maxLength: 2048 }), Type.Null()]),
};
export const IssueInputSchema = object(issueFields);
export const WorkspaceCommandSchema = Type.Union([
  object({ type: Type.Literal("board.save"), projectId: id, expectedRevision: revision, config: BoardConfigSchema }),
  object({ type: Type.Literal("issue.create"), projectId: id, ...issueFields }),
  object({ type: Type.Literal("issue.update"), issueId: id, expectedRevision: revision, ...issueFields }),
  object({ type: Type.Literal("issue.move"), issueId: id, expectedRevision: revision, phaseId: id }),
  object({ type: Type.Literal("issue.reorder"), issueId: id, expectedRevision: revision, phaseId: id,
    beforeIssueId: Type.Union([id, Type.Null()]),
    expectedOrder: Type.Array(object({ issueId: id, phaseId: id, order: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) }), { minItems: 1, maxItems: 500 }) }),
  object({ type: Type.Literal("issue.archive"), issueId: id, expectedRevision: revision, archived: Type.Boolean() }),
  object({ type: Type.Literal("issues.refresh"), projectId: id }),
  object({ type: Type.Literal("cache.prepare"), projectId: id, workspaceId: Type.Optional(id), manager: PackageManagerSchema, expectedDigest: hash, acceptMetadataSharing: Type.Literal(true) }),
  object({ type: Type.Literal("cache.install"), projectId: id, workspaceId: Type.Optional(id), manager: PackageManagerSchema, expectedDigest: hash, acceptMetadataSharing: Type.Literal(true), runScripts: Type.Boolean() }),
  object({ type: Type.Literal("cache.registry.save"), registryId: Type.Optional(id), expectedRevision: revision, config: DependencyRegistryConfigSchema }),
  object({ type: Type.Literal("cache.registry.remove"), registryId: id, expectedRevision: revision }),
  object({ type: Type.Literal("cache.registry.token.set"), registryId: id, token: Type.String({ minLength: 1, maxLength: 4096 }) }),
  object({ type: Type.Literal("cache.registry.token.clear"), registryId: id }),
  object({ type: Type.Literal("linear.token.set"), token: Type.String({ minLength: 1, maxLength: 4096 }) }),
  object({ type: Type.Literal("linear.token.clear") }),
  object({ type: Type.Literal("linear.import"), projectId: id, cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })) }),
]);
export type WorkspaceCommand = Static<typeof WorkspaceCommandSchema>;
export const isWorkspaceCommand = (value: unknown): value is WorkspaceCommand => Value.Check(WorkspaceCommandSchema, value);
export const WorkspaceQuerySchema = Type.Union([
  object({ type: Type.Literal("github.connection") }),
  object({ type: Type.Literal("github.feed"), projectIds: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 20, uniqueItems: true }) }),
  object({ type: Type.Literal("github.card"), url: Type.String({ minLength: 1, maxLength: 2048 }) }),
  object({ type: Type.Literal("linear.connection"), verify: Type.Boolean() }),
  object({ type: Type.Literal("board.get"), projectId: id }),
  object({ type: Type.Literal("cache.inspect"), projectId: id, workspaceId: Type.Optional(id), manager: PackageManagerSchema }),
  object({ type: Type.Literal("cache.registries") }),
  object({ type: Type.Literal("linear.status"), projectId: id }),
]);
export type WorkspaceQuery = Static<typeof WorkspaceQuerySchema>;
export const isWorkspaceQuery = (value: unknown): value is WorkspaceQuery => Value.Check(WorkspaceQuerySchema, value);
export interface DependencyPackage {
  name: string; version: string; integrity: string; url: string; hasInstallScript: boolean;
  ecosystem?: "npm" | "PyPI" | "crates.io" | "Go";
  registryId?: string; scope?: string; filename?: string;
  sourceIntegrity?: string; artifactKind?: "archive" | "metadata" | "module";
}
export interface DependencyManifest { path: string; digest: string; name: string | null }
export interface DependencyPlan {
  workspaceId?: string | null;
  root?: { path: string; device: string; inode: string };
  projectId: string; manager: PackageManager; manifestDigest: string; lockDigest: string; digest: string;
  packages: DependencyPackage[]; cachedPackages: number; npmCache: string; pnpmStore: string;
  manifests?: DependencyManifest[]; registryScopes?: { registryId: string; revision: number; resource: string; scope: string; advisoryUrl: string; metadataSharing: boolean }[];
  cachePath?: string; mode?: "script-free-install" | "cache-only";
  readiness?: { ready: boolean; diagnostic: string; command: string[] };
  scripts: "blocked"; diagnostic: string;
}
export interface CacheReceipt {
  workspaceId?: string | null;
  projectId: string; manager: PackageManager; digest: string; lockDigest: string; checkedAt: string;
  packages: number; reused: number; downloadedBytes: number; scripts: "blocked";
}
export interface WorkspaceSnapshot { boards: IssueBoard[]; issues: LocalIssue[]; dependencyCaches: CacheReceipt[]; dependencyRegistries: DependencyRegistry[] }
export type WorkspaceResponse =
  | { type: "github.connection"; connection: GitHubConnection }
  | { type: "github.card"; card: GithubCard }
  | { type: "github.feed"; items: GithubFeedItem[]; problems: GithubFeedProblem[]; readAt: string }
  | { type: "linear.connection"; connection: LinearConnection }
  | { type: "board.get"; board: IssueBoard; issues: LocalIssue[] }
  | { type: "cache.inspect"; plan: DependencyPlan }
  | { type: "cache.registries"; registries: DependencyRegistryPreview[] }
  | { type: "linear.status"; enabled: boolean; credential: "configured" | "required"; diagnostic: string };
