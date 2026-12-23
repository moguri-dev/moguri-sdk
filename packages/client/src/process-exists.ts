/** False only when the process is certainly gone. */
export function processMayExist(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { if (error instanceof Error && "code" in error && error.code === "ESRCH") return false; throw error; }
}
