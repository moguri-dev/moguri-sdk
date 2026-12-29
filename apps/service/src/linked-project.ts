import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Project } from "../../../packages/protocol/src/index.ts";
import { repositoryIdentity } from "./project-clone.ts";

const LINKS = 50;
/** The web addresses and `owner/repository#12` references in a prompt, as `host/path` in lower case. */
export function linkedPaths(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`()[\]{}|\\]+/gi)) {
    if (found.size >= LINKS) break;
    try { const url = new URL(match[0]); found.add(`${url.host}${url.pathname}`.toLowerCase().replace(/[.,;:!?/]+$/, "").replace(/\.git$/, "")); } catch { /* Not an address. */ }
  }
  for (const match of text.matchAll(/(?<![\w./@#-])([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100})#\d+\b/gi)) {
    if (found.size >= LINKS) break;
    found.add(`github.com/${match[1]!}`.toLowerCase());
  }
  return [...found];
}
/** The remotes in a checkout's own Git configuration. Read directly, because every project is looked at while the queue waits. */
export function projectRemotes(path: string): { name: string; identity: string }[] {
  let text: string;
  try {
    let directory = join(path, ".git");
    if (statSync(directory).isFile()) {
      directory = resolve(path, /^gitdir: (.+)$/m.exec(readFileSync(directory, "utf8"))?.[1]?.trim() ?? ".git");
      try { directory = resolve(directory, readFileSync(join(directory, "commondir"), "utf8").trim()); } catch { /* A submodule keeps its configuration in its own directory. */ }
    }
    text = readFileSync(join(directory, "config"), "utf8");
  } catch { return []; }
  const remotes: { name: string; identity: string }[] = [];
  let remote: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[(.+)\]\s*$/.exec(line);
    if (section) { remote = /^remote\s+"(.+)"$/i.exec(section[1]!)?.[1] ?? null; continue; }
    const url = remote && /^\s*url\s*=\s*"?([^"\s]+)"?\s*$/i.exec(line)?.[1];
    if (!url) continue;
    try { remotes.push({ name: remote!, identity: repositoryIdentity(url).toLowerCase() }); } catch { /* A local or custom transport has no web address. */ }
  }
  return remotes;
}
/** The one project whose repository a prompt links to. A project's `origin` counts before its other remotes; several matches are no answer. */
export function linkedProject(text: string, projects: readonly Project[]): Project | null {
  const links = linkedPaths(text);
  if (!links.length) return null;
  const linked = (identity: string) => links.some((link) => link === identity || link.startsWith(`${identity}/`));
  const known = projects.map((project) => ({ project, remotes: projectRemotes(project.path) }));
  for (const origin of [true, false]) {
    const matches = known.filter((entry) => entry.remotes.some((remote) => (!origin || remote.name === "origin") && linked(remote.identity)));
    if (matches.length) return matches.length === 1 ? matches[0]!.project : null;
  }
  return null;
}
