import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url), windows = process.platform === "win32";
/** Runs npm. On Windows npm is a batch file, which Node.js refuses to start without a shell, so its JavaScript entry runs instead. */
export function npm(args, options) {
  if (!windows) return execFileSync("npm", args, options);
  return execFileSync(process.execPath, [process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), ...args], options);
}
/** Runs this checkout's TypeScript compiler, or the one installed in `project`. */
export function tsc(args, options, project) {
  const compiler = join(project ? join(project, "node_modules", "typescript") : dirname(require.resolve("typescript/package.json")), "bin", "tsc");
  return execFileSync(process.execPath, [compiler, ...args], options);
}
