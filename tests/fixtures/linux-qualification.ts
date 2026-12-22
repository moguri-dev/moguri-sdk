/**
 * Checks that need a real Linux host. They run when MOGURI_LINUX_QUALIFICATION=1 (the CI Linux runtime job, or the commands in
 * docs/platform-support.md) and say why they are skipped everywhere else.
 */
export function linuxQualification(needs: string): { skip: string | false } {
  if (process.platform !== "linux") return { skip: "Linux host qualification runs on Linux only." };
  if (process.env.MOGURI_LINUX_QUALIFICATION !== "1") return { skip: `Set MOGURI_LINUX_QUALIFICATION=1 with ${needs} to run this Linux host qualification.` };
  return { skip: false };
}
