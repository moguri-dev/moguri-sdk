import { installedWorktreesHome } from "./extra-worktrees.ts";
import { installedConfigHome } from "./global-folder.ts";
import { stateDirectory } from "../../../packages/client/src/node.ts";
import { startService } from "./server.ts";
import { stateLocationDirectory } from "../../../packages/client/src/state-location.ts";
import { runtimeBuildVersion } from "./updates.ts";
import { pinnedInstalledApplication } from "./bundle-tree.ts";
import { pinnedLinuxApplication } from "./linux-application.ts";
import { SERVICE_LAUNCH_GENERATION_ENV, serviceLaunch } from "../../../packages/client/src/service-files.ts";
import { join } from "node:path";
import { installLogTimestamps } from "./log-timestamps.ts";
import { homedir } from "node:os";

export { startService };
if (import.meta.main) {
  installLogTimestamps();
  if (process.platform === "win32") {
    process.env.HOME ??= homedir();
    // libuv and Git read this from the process that starts a program: never look for it in the current folder, which may be a checkout.
    process.env.NoDefaultCurrentDirectoryInExePath = "1";
  }
  try {
    const launch = serviceLaunch(process.env);
    delete process.env[SERVICE_LAUNCH_GENERATION_ENV];
    const installed = await pinnedInstalledApplication();
    const linux = process.platform === "linux" ? await pinnedLinuxApplication() : undefined;
    // They describe this app's own mount; a command run in a chat or terminal must not take them for its own.
    if (process.platform === "linux") { delete process.env.APPIMAGE; delete process.env.APPDIR; }
    const resources = installed ? join(installed.root, "Contents", "Resources") : linux ? join(linux.root, "resources") : undefined;
    const version = installed?.version ?? linux?.version;
    const service = await startService({ stateDir: stateDirectory(), launch, storage: { locatorDirectory: stateLocationDirectory(), explicitOverride: Boolean(process.env.MOGURI_STATE_DIR && process.env.MOGURI_STATE_DIR_EXPLICIT !== "0") },
      // D99: worktrees default to $HOME/.moguri/worktrees; an explicitly isolated state folder keeps them inside itself.
      platform: { worktreesHome: installedWorktreesHome(process.env), sandbox: { distribution: installed ? join(installed.root, "Contents", "Resources", "moguri-native") : undefined },
        // D89: the Moguri docs and code an "ask Moguri" chat works in, bundled with the app or pointed to explicitly.
        reference: process.env.MOGURI_REFERENCE_DIR || (resources && join(resources, "moguri-reference")) },
      // D102: the installed app keeps its settings and main instructions in ~/.moguri; an isolated state folder leaves them alone.
      configHome: installedConfigHome(process.env),
      updates: { version: version ?? runtimeBuildVersion(), installationRoot: installed?.root, linux },
      // D86: the built mobile client the phone gateway serves, bundled with the app or pointed to explicitly.
      phone: { staticDir: process.env.MOGURI_PHONE_CLIENT_DIR || (resources && join(resources, "moguri-phone")), appVersion: version },
      hostAccess: { container: process.env.MOGURI_CONTAINER === "1" } });
    console.error(`Moguri service ready on loopback (protocol ${service.connection.protocolVersion}).`);
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      void service.close().then(() => { process.exitCode = 0; }, () => { console.error("Moguri shutdown failed; inspect state before restarting."); process.exitCode = 1; });
    };
    process.on("SIGTERM", close);
    process.on("SIGINT", close);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Moguri service startup failed.");
    process.exitCode = 1;
  }
}
