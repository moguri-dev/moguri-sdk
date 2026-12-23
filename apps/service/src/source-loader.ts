import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/** Node.js options that run a worker from its TypeScript source in a checkout, whatever its working directory is. A packed build needs none. */
export const sourceLoader = (path: string): string[] => path.endsWith(".ts") ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : [];
