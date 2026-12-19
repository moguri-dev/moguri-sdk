import { Type, type Static } from "typebox";
import type { ProjectSettings } from "./sessions.ts";

/** Protocol 134 (D108). How pushes leave this machine: Git over SSH, Git over HTTPS, or HTTPS with the gh CLI's login. */
export const GitPushMethodSchema = Type.Union([Type.Literal("ssh"), Type.Literal("https"), Type.Literal("gh")]);
export type GitPushMethod = Static<typeof GitPushMethodSchema>;
export const DEFAULT_GIT_PUSH_METHOD: GitPushMethod = "ssh";
/** The project's own push method, else the global one, else SSH. */
export const gitPushMethod = (settings: { git?: { pushMethod?: GitPushMethod } }, project?: ProjectSettings | null): GitPushMethod =>
  project?.repo.pushMethod ?? settings.git?.pushMethod ?? DEFAULT_GIT_PUSH_METHOD;
