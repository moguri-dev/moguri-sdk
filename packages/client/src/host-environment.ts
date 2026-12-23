import { delimiter } from "node:path";
import { DESKTOP_SESSION_VARIABLES, type DesktopSession } from "../../protocol/src/application-updates.ts";

export const MACOS_TOOL_PATHS = ["/usr/local/bin", "/opt/homebrew/bin"] as const;

export function hostExecutablePath(path: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "darwin" || path === "") return path;
  const inherited = path ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  const paths = inherited.split(delimiter);
  return [inherited, ...MACOS_TOOL_PATHS.filter((directory) => !paths.includes(directory))].join(delimiter);
}

/**
 * What a Linux service needs from the launching session: the bus its Secret Service keyring answers on, the XDG bases its state follows,
 * and how the app was installed, which decides how it updates (the AppImage runtime's own two variables and Homebrew's prefix).
 */
const LINUX_SESSION_VARIABLES = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "APPIMAGE", "APPDIR", "HOMEBREW_PREFIX"] as const;

/** The service starts with a minimal environment. On Linux it also gets the session values above; nothing else ambient is forwarded. */
export function hostSessionEnvironment(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== "linux") return {};
  return Object.fromEntries(LINUX_SESSION_VARIABLES.flatMap((name) => env[name] ? [[name, env[name]]] : []));
}

/** The part of the desktop app's environment an AppImage update needs to open the new version. Undefined on hosts that open apps themselves. */
export function desktopSession(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): DesktopSession | undefined {
  return platform === "linux" ? Object.fromEntries(DESKTOP_SESSION_VARIABLES.flatMap((name) => env[name] ? [[name, env[name]]] : [])) : undefined;
}
