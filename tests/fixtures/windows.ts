/** Skips a test on Windows because what it checks does not exist there, and says what that is. A test that merely fails there is a defect, not a reason. */
export const notOnWindows = (reason: string): { skip: string | false } => ({ skip: process.platform === "win32" && `Not on Windows: ${reason}` });
/** Checks of the real Windows system calls. Every Windows CI job runs them. */
export const windowsOnly: { skip: string | false } = { skip: process.platform !== "win32" && "Windows only: it uses the real Windows system calls." };
