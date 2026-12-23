import { DESKTOP_SESSION_VARIABLES, type DesktopSession } from "../../protocol/src/application-updates.ts";

export const MACOS_TOOL_PATHS = ["/usr/local/bin", "/opt/homebrew/bin"] as const;

export function hostExecutablePath(path: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "darwin" || path === "") return path;
  const inherited = path ?? "/usr/bin:/bin:/usr/sbin:/sbin";
  const paths = inherited.split(":");
  return [inherited, ...MACOS_TOOL_PATHS.filter((directory) => !paths.includes(directory))].join(":");
}

/**
 * What a Linux service needs from the launching session: the bus its Secret Service keyring answers on, the XDG bases its state follows,
 * and how the app was installed, which decides how it updates (the AppImage runtime's own two variables and Homebrew's prefix).
 */
const LINUX_SESSION_VARIABLES = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "APPIMAGE", "APPDIR", "HOMEBREW_PREFIX"] as const;

/**
 * What Windows programs expect to find in every environment: where the system, the user's folders and the temporary folder are, and which
 * file types run. None of them carries a secret, and nothing else ambient is forwarded.
 */
const WINDOWS_VARIABLES = ["SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN",
  "APPDATA", "LOCALAPPDATA", "ProgramData", "ALLUSERSPROFILE", "PUBLIC", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)",
  "CommonProgramW6432", "COMPUTERNAME", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"] as const;

/** Reads a variable whatever its spelling is, as Windows does. A copied environment object is case-sensitive, unlike process.env itself. */
export function environmentValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env[name] !== undefined || platform !== "win32") return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}
/** The non-secret variables above, for a child that gets a built environment instead of this process's own. Empty on other platforms. */
export function hostVariables(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== "win32") return {};
  return Object.fromEntries(WINDOWS_VARIABLES.flatMap((name) => { const value = environmentValue(env, name, platform); return value ? [[name, value]] : []; }));
}

/** The host variables for Moguri's own workers. Windows looks for a program in the current folder first, so a checkout could supply its own git.exe; this turns that off. */
export const hostSessionVariables = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> =>
  platform === "win32" ? { ...hostVariables(env, platform), NoDefaultCurrentDirectoryInExePath: "1" } : {};
/** The service starts with a minimal environment. It also gets the session values above on Linux and the host variables on Windows. */
export function hostSessionEnvironment(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform === "win32") return hostSessionVariables(env, platform);
  if (platform !== "linux") return {};
  return Object.fromEntries(LINUX_SESSION_VARIABLES.flatMap((name) => env[name] ? [[name, env[name]]] : []));
}

/** The part of the desktop app's environment an AppImage update needs to open the new version. Undefined on hosts that open apps themselves. */
export function desktopSession(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): DesktopSession | undefined {
  return platform === "linux" ? Object.fromEntries(DESKTOP_SESSION_VARIABLES.flatMap((name) => env[name] ? [[name, env[name]]] : [])) : undefined;
}
