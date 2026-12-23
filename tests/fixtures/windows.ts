/** Skips a test on Windows because what it checks does not exist there, and says what that is. A test that merely fails there is a defect, not a reason. */
export const notOnWindows = (reason: string): { skip: string | false } => ({ skip: process.platform === "win32" && `Not on Windows: ${reason}` });
/** Checks of the real Windows system calls. Every Windows CI job runs them. */
export const windowsOnly: { skip: string | false } = { skip: process.platform !== "win32" && "Windows only: it uses the real Windows system calls." };
/** These connect to a whole Remote host. The connection a Windows client makes is checked in tests/windows-host.test.ts. */
export const remoteHost = notOnWindows("a Remote host is a Mac or Linux computer.");
export const speechRuntime = notOnWindows("no speech runtime is qualified there.");
export const appUpdate = notOnWindows("an update replaces a packaged macOS or Linux app.");
export const sandboxStage = notOnWindows("Sandbox has no Windows port, and its private staging keeps POSIX file modes.");
export const virtualDisk = notOnWindows("virtual disks have no Windows port.");
export const posixSignals = notOnWindows("it checks process groups and POSIX signals. Job Objects are checked in tests/windows-host.test.ts.");
export const posixPaths = notOnWindows("it checks the program or state folders of a macOS or Linux computer.");
export const directorySync = notOnWindows("Windows cannot sync a folder. NTFS journals the rename itself.");
export const posixModes = notOnWindows("Windows has no POSIX permission bits.");
export const usedFolder = notOnWindows("Windows does not let a folder be renamed or replaced while a program works in it.");
