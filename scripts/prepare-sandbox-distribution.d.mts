export { APPLE_INIT } from "./prepare-apple-init.mjs";

/** The output of `prepare-worker-image.mjs --build --builder docker --archive PATH --receipt PATH`, built from this exact SDK version. */
export interface PrebuiltWorkerImage {
  /** The linux/arm64 OCI archive. */
  archive: string;
  /** The build receipt (`image.json`) written next to it. */
  receipt: string;
  /** `sha256:<64 hex>` as the build job reported it, never read back from the archive. */
  digest: string;
}
export interface SandboxDistribution {
  root: string;
  digest: string;
  distribution: {
    format: "moguri-sandbox-distribution"; version: 1; protocol: number; nodeVersion: string;
    vendor: Record<string, unknown> & { installer: { path: string; bytes: number; sha512: string } };
    worker: { image: string; workerDigest: string; bridgeDigest: string; mcpWorkerDigest: string; payloadDigest: string; archive: { path: string; bytes: number; sha512: string } };
  };
}
/**
 * Builds or reuses the bundled Sandbox distribution under `.native/sandbox-distribution` (macOS arm64 only). Without `prebuiltImage`
 * it builds the worker image with Apple container; with it, it verifies that archive and assembles without Apple container or a VM.
 */
export function prepareSandboxDistribution(options?: { prebuiltImage?: PrebuiltWorkerImage }): Promise<SandboxDistribution>;
