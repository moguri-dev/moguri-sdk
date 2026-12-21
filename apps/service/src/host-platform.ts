/** Hosts whose Local runtime (process supervision, cancellation, terminals and restart recovery) is qualified. See docs/platform-support.md. */
export type QualifiedLocalHost = "darwin" | "linux";

export function qualifiedLocalHost(platform: NodeJS.Platform = process.platform): QualifiedLocalHost | null {
  switch (platform) {
    case "darwin": case "linux": return platform;
    default: return null;
  }
}

/** How user-facing text names the machine the service runs on. */
export function hostNoun(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "this Mac" : "this computer";
}

export function localEnvReadiness(platform: NodeJS.Platform = process.platform): { ready: boolean; reason: string } {
  switch (qualifiedLocalHost(platform)) {
    case "darwin": case "linux": return { ready: true, reason: `Runs directly on ${hostNoun(platform)}. Shell commands are not sandboxed.` };
    case null: return { ready: false, reason: `Local sessions are qualified on macOS and Linux only, not on ${platform}. Use a Remote host instead; nothing runs locally.` };
  }
}

/** Why a macOS-only feature is unavailable here, or null on macOS. Callers report it instead of failing or pretending. */
export function macOnlyReason(feature: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") return null;
  return `${feature} on macOS only. ${platform === "linux" ? "There is no Linux port yet" : `${platform} is not a supported host`}; nothing else was substituted.`;
}
