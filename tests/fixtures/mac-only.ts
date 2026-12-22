/** Skips a test everywhere but macOS and says why, for the features that have no port to other hosts (docs/platform-support.md). */
export const macOnly = (reason: string): { skip: string | false } => ({ skip: process.platform !== "darwin" && `macOS only: ${reason}` });
