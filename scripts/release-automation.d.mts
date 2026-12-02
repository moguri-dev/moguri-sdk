export interface Version { major: number; minor: number; patch: number; prerelease: string | null }
export type ReleasePlan = { action: "bump" | "tag" | "none"; version: string };
export function parseVersion(value: string): Version;
export function formatVersion(version: Version): string;
export function nextVersion(current: string, bump: "major" | "minor" | "patch" | (string & {})): string;
export function compareVersions(a: string, b: string): number;
export function planRelease(input: { version: string; previousVersion: string; tagged: boolean }): ReleasePlan;
export function run(command: string, args: string[], options?: import("node:child_process").ExecFileSyncOptions): string;
export function git(args: string[], options?: import("node:child_process").ExecFileSyncOptions): string;
export function tagExists(tag: string): boolean;
export function versionAt(ref: string): string;
