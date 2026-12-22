import type { OciImage } from "./oci-archive.mjs";

export interface WorkerImagePayload {
  schemaVersion: 1;
  version: string;
  protocol: number;
  base: string;
  recipeDigest: string;
  files: Record<string, string>;
}
export const workerImageRecipe: string;
export const workerImageFiles: string[];
export const workerImageRepository: string;
export function workerImagePayload(protocol: number): Promise<WorkerImagePayload>;
export function verifyPrebuiltWorkerImage(options: {
  archive: string; receipt: string; digest: string; payload: WorkerImagePayload; directory: string; signal?: AbortSignal;
}): Promise<{ image: OciImage; receipt: Record<string, unknown> }>;
export function workerManifest(text: string): string;
