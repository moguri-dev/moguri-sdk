/** An exact Claude model name split into its family, version and snapshot date. `extended` is Claude Code's `[1m]` suffix. */
export interface ClaudeModelVersion { family: string; version: readonly number[]; date: string | null; extended: boolean }

/**
 * Reads names such as `claude-opus-5-6`, `claude-3-5-haiku-20241022`, `us.anthropic.claude-opus-4-6-v1:0` and `claude-opus-5-6[1m]`.
 * Null for anything else, such as an alias, a Bedrock profile ARN or a gateway's own name: those are never guessed.
 */
export function parseClaudeModelVersion(name: string): ClaudeModelVersion | null {
  const extended = /\[1m\]$/i.test(name), body = /(?:^|[./])claude-([a-z0-9.-]+(?:@\d{8})?)/i.exec(name.replace(/\[1m\]$/i, ""))?.[1]?.toLowerCase();
  if (!body) return null;
  let family: string | null = null, date: string | null = null;
  const version: number[] = [];
  for (const part of body.split(/[-@.]/)) {
    if (/^v\d+$/.test(part)) break;
    if (/^\d{8}$/.test(part)) date = part;
    else if (/^\d{1,2}$/.test(part)) version.push(Number(part));
    else if (family === null && /^[a-z]{3,}$/.test(part)) family = part;
    else if (part !== "latest") return null;
  }
  return family && version.length ? { family, version, date, extended } : null;
}
export function compareModelVersions(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
const title = (family: string) => `${family[0]!.toUpperCase()}${family.slice(1)}`;
/** For example "Opus 5.6" or "Opus 4.6 (1M context)". */
export const claudeVersionName = (model: ClaudeModelVersion): string => `${title(model.family)} ${model.version.join(".")}${model.extended ? " (1M context)" : ""}`;
/** Whether the model a harness reports is the pinned one. A name that cannot be read is not evidence of another model. */
export function sameClaudeModel(pinned: string, reported: string): boolean {
  const a = parseClaudeModelVersion(pinned), b = parseClaudeModelVersion(reported);
  if (!a || !b) return true;
  return a.family === b.family && compareModelVersions(a.version, b.version) === 0 && (!a.date || !b.date || a.date === b.date);
}
/** The context window Claude Code uses for a version: 1M by default for Fable, Sonnet 5, Haiku 5.5, Opus 4.7 and later, or with `[1m]`. */
export function claudeVersionContextWindow(model: ClaudeModelVersion): number {
  const since: Record<string, readonly number[]> = { fable: [0], sonnet: [5], haiku: [5, 5], opus: [4, 7] }, floor = since[model.family];
  return model.extended || floor && compareModelVersions(model.version, floor) >= 0 ? 1_000_000 : 200_000;
}

/** Protocol 145 (D130): what a list says about one model's place in its family. */
export interface ModelFamilyPlace { family: string; older: boolean }
/**
 * Protocol 145 (D130). The family of each Claude model name and whether a newer version of that family is in the same list. A dated
 * snapshot of the newest version counts as older when the undated name is listed too. Names that cannot be read are left out.
 */
export function claudeModelFamilies(names: readonly string[]): Map<string, ModelFamilyPlace> {
  const parsed = names.flatMap((name) => { const model = parseClaudeModelVersion(name); return model ? [{ name, model }] : []; });
  return new Map(parsed.map(({ name, model }) => [name, { family: model.family, older: parsed.some((other) => {
    if (other.model.family !== model.family) return false;
    const difference = compareModelVersions(other.model.version, model.version);
    return difference > 0 || difference === 0 && Boolean(model.date) && (!other.model.date || other.model.date > model.date!);
  }) }]));
}
/** Current models first, then older versions; within a family the newest version first. Everything else keeps its order. */
export function latestModelsFirst<T>(models: readonly T[], name: (model: T) => string): T[] {
  const places = claudeModelFamilies(models.map(name)), order = [...new Set([...places.values()].map((place) => place.family))];
  const entries = models.map((model) => ({ model, place: places.get(name(model)), version: parseClaudeModelVersion(name(model)) }));
  const older = entries.filter((entry) => entry.place?.older).sort((a, b) => order.indexOf(a.place!.family) - order.indexOf(b.place!.family) ||
    compareModelVersions(b.version!.version, a.version!.version));
  return [...entries.filter((entry) => !entry.place?.older), ...older].map((entry) => entry.model);
}
export interface OlderModelGroups<T> { latest: T[]; older: T[] }
/** Protocol 145 (D130). A picker's main list and its "More models" part. Both keep the order of `models`, so it also works on search results and on one provider's group. */
export const splitOlderModels = <T extends { older?: boolean }>(models: readonly T[]): OlderModelGroups<T> =>
  ({ latest: models.filter((model) => !model.older), older: models.filter((model) => model.older) });
