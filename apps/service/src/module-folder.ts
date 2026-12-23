import { sep } from "node:path";

/** The outermost node_modules folder that holds an installed dependency, or null when it is not inside one. */
export function modulesFolder(dependency: string): string | null {
  const index = dependency.indexOf(`${sep}node_modules${sep}`);
  return index < 0 ? null : dependency.slice(0, index + `${sep}node_modules`.length);
}
