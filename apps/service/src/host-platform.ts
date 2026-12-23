import { findGitBash, GIT_BASH_MISSING } from "./windows-programs.ts";

/** Hosts whose Local runtime (process supervision, cancellation, terminals and restart recovery) is qualified. See docs/platform-support.md. */
export type QualifiedLocalHost = "darwin" | "linux" | "win32";

export function qualifiedLocalHost(platform: NodeJS.Platform = process.platform): QualifiedLocalHost | null {
  switch (platform) {
    case "darwin": case "linux": case "win32": return platform;
    default: return null;
  }
}

/** How user-facing text names the machine the service runs on. */
export function hostNoun(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "this Mac" : "this computer";
}

export function localEnvReadiness(platform: NodeJS.Platform = process.platform, windowsHost = { arch: process.arch as string, gitBash: () => findGitBash() !== null }): { ready: boolean; reason: string } {
  const ready = { ready: true, reason: `Runs directly on ${hostNoun(platform)}. Shell commands are not sandboxed.` };
  switch (qualifiedLocalHost(platform)) {
    case "darwin": case "linux": return ready;
    case "win32":
      if (windowsHost.arch !== "x64") return { ready: false, reason: `Local sessions on Windows are qualified on x64 only, not on ${windowsHost.arch}. Use a Remote host instead; nothing runs locally.` };
      return windowsHost.gitBash() ? ready : { ready: false, reason: GIT_BASH_MISSING };
    case null: return { ready: false, reason: `Local sessions are qualified on macOS, Linux and Windows only, not on ${platform}. Use a Remote host instead; nothing runs locally.` };
  }
}

/** Says that a macOS-only feature has no port to this host. Callers report it instead of failing or pretending. */
export function noPortNote(platform: NodeJS.Platform = process.platform): string {
  return platform === "linux" ? "There is no Linux port yet." : platform === "win32" ? "There is no Windows port yet." : `${platform} is not a supported host.`;
}

/** Why Sandbox cannot run here, or null on macOS, where the native SendBox adapter reports its own readiness. */
export function sandboxHostUnsupported(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") return null;
  return `Sandbox is unsupported on this host: it needs the native SendBox adapter, which is qualified for Apple-silicon macOS only. ${noPortNote(platform)} Sandbox chats never fall back to Local.`;
}

/** Why the packaged app cannot look for updates here, or null on macOS and Linux. */
export function updatesHostUnsupported(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin" || platform === "linux") return null;
  return `Updates are unsupported on this host: only the packaged macOS and Linux apps check for them. ${noPortNote(platform)} Update Moguri the way it was installed.`;
}

/** Why virtual disks cannot be made here, or null on macOS. */
export function virtualDiskHostUnsupported(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "darwin") return null;
  return `Virtual disks are unsupported on this host: they are macOS disk images made with hdiutil. ${noPortNote(platform)} Nothing was created.`;
}
