export const OCI_INDEX: "application/vnd.oci.image.index.v1+json";
export const OCI_MANIFEST: "application/vnd.oci.image.manifest.v1+json";
export interface OciImage {
  directory: string;
  digest: string;
  size: number;
  manifest: { schemaVersion: 2; layers: { mediaType: string; digest: string; size: number }[] } & Record<string, unknown>;
  config: { os: string; architecture: string; config?: Record<string, unknown> } & Record<string, unknown>;
  blobs: string[];
}
export function extractLayout(archive: string, directory: string, signal?: AbortSignal): Promise<void>;
export function readOciImage(options: { archive: string; directory: string; signal?: AbortSignal }): Promise<OciImage>;
export function readImageFiles(image: OciImage, paths: string[], signal?: AbortSignal): Promise<Map<string, Buffer>>;
export function writeOciArchive(options: { output: string; directory: string; images: { image: OciImage; reference: string }[] }): Promise<void>;
