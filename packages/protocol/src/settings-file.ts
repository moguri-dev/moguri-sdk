import { Type, type Static } from "typebox";
import type { ArtifactExport } from "./artifacts.ts";
import type { BudgetLimit } from "./budgets.ts";
import type { ApplicationPreferences } from "./application.ts";
import type { UserSettings } from "./platform.ts";
import type { ProfileCatalog } from "./profiles.ts";
import type { ProjectSettings } from "./sessions.ts";

const object = <T extends Parameters<typeof Type.Object>[0]>(properties: T) => Type.Object(properties, { additionalProperties: false });
const path = Type.String({ minLength: 1, maxLength: 4096 }), hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const SETTINGS_FILE_FORMAT = "moguri-settings";
export const SETTINGS_FILE_VERSION = 1;
export const MAX_SETTINGS_FILE_BYTES = 8 * 1024 * 1024;
export interface SettingsFileProject { id: string; name: string; path: string; color: string; settings: ProjectSettings }
export interface SettingsFileProfile { id: string; name: string; color: string | null; settings: Partial<UserSettings>; projects: SettingsFileProject[] }
/**
 * Protocol 134 (D102). Every setting of this installation in one readable file, `~/.moguri/settings.json`. The service rewrites it after
 * each change and reads it back only on a clean install or an explicit import. It never holds a key, token or sign-in. Paths inside the
 * user's home start with `~/`, so the file also works for another user name.
 */
export interface SettingsFile {
  format: typeof SETTINGS_FILE_FORMAT; version: typeof SETTINGS_FILE_VERSION;
  application: ApplicationPreferences; allowedEnvs: ProfileCatalog["environmentPolicy"]["allowedEnvs"]; globalBudget: BudgetLimit | null;
  /** The Default profile comes first. */
  profiles: SettingsFileProfile[];
}
/** The outcome of applying a settings file. `pendingProjects` wait for their folder: adding it applies the saved project settings. */
export interface SettingsRestoration {
  id: string; at: string; origin: "clean-install" | "import"; digest: string; status: "completed" | "partial";
  /** What the user still has to do or check, such as signing in again. */
  attention: string[];
  pendingProjects: { profileId: string; project: SettingsFileProject }[];
}
export interface SettingsFileStatus {
  /** Null when this service runs with its own isolated state folder and leaves `~/.moguri` alone. */
  path: string | null;
  diagnostic: string | null;
  /** The last file content Moguri replaced without having written it, such as a manual edit. */
  previousPath: string | null;
  restoration: SettingsRestoration | null;
}
export interface SettingsFilePreview {
  path: string; digest: string;
  profiles: { name: string; exists: boolean; projects: number }[];
  /** Sections this version can't read; importing leaves them as they are. */
  unreadable: string[];
}
export const SettingsFileCommandSchema = object({ type: Type.Literal("application.settings.import"), path: Type.Optional(path), expectedDigest: hash, confirm: Type.Literal(true) });
export const SettingsFileQuerySchema = Type.Union([
  object({ type: Type.Literal("application.settings.status") }),
  object({ type: Type.Literal("application.settings.export") }),
  object({ type: Type.Literal("application.settings.preview"), path: Type.Optional(path) }),
]);
export type SettingsFileCommand = Static<typeof SettingsFileCommandSchema>;
export type SettingsFileQuery = Static<typeof SettingsFileQuerySchema>;
export type SettingsFileResponse =
  | { type: "application.settings.status"; settings: SettingsFileStatus }
  | { type: "application.settings.export"; export: ArtifactExport }
  | { type: "application.settings.preview"; preview: SettingsFilePreview };
