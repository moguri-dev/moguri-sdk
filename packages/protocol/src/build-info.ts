/** Build identity of a shipped Moguri component, shown in About and `/about`. */
export interface BuildInfo {
  name: string;
  /** The exact SemVer version, including any prerelease. `source` when running unbuilt sources. */
  version: string;
  /** The full Git commit the build came from, or null when it was not recorded. */
  commit: string | null;
}

declare const __MOGURI_BUILD_VERSION__: string | undefined;
declare const __MOGURI_BUILD_COMMIT__: string | undefined;

/** Stamped by the SDK build; unbuilt sources (tests, tsx) report `source`. */
export const SDK_BUILD: BuildInfo = {
  name: "@moguri-dev/sdk",
  version: typeof __MOGURI_BUILD_VERSION__ === "string" ? __MOGURI_BUILD_VERSION__ : "source",
  commit: typeof __MOGURI_BUILD_COMMIT__ === "string" && /^[a-f0-9]{40}$/.test(__MOGURI_BUILD_COMMIT__) ? __MOGURI_BUILD_COMMIT__ : null,
};

export const formatBuild = (build: BuildInfo): string => `${build.version}${build.commit ? ` (${build.commit.slice(0, 12)})` : " (commit unknown)"}`;

/** One readable block for `/about` and `moguri about`. Clients pass their own build first, then any bundled components. */
export function aboutText(components: readonly BuildInfo[], protocolVersion: number): string {
  const width = Math.max(...components.map((component) => component.name.length));
  return ["Moguri", ...components.map((component) => `  ${component.name.padEnd(width)}  ${component.version}  ${component.commit ?? "commit unknown"}`),
    `  Protocol ${protocolVersion}`].join("\n");
}
