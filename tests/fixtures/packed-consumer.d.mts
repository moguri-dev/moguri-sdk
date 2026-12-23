export function installPackedSdk(temporary: string, archivePath?: string): Promise<{
  manifest: { name: string; version: string; allowScripts?: Record<string, boolean> };
  consumer: string; packageRoot: string;
}>;
