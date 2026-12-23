import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { _electron, chromium, type Browser, type BrowserContext, type ElectronApplication, type Page } from "playwright-core";
import { parse, MoguriError } from "../../../packages/protocol/src/core.ts";
import { PlaywrightToolSchema, PLAYWRIGHT_DIAGNOSTIC_LIMITS } from "../../../packages/protocol/src/playwright-tools.ts";
import { browserUrl } from "../../../packages/protocol/src/browser.ts";
import { webAccessAllows, type WebAccess } from "../../../packages/protocol/src/web-policy.ts";
import type { ToolDelivery } from "../../../packages/protocol/src/chat-outputs.ts";
import { scopedPath } from "./files.ts";
import { isUserOwned } from "../../../packages/client/src/private-files.ts";

interface DiagnosticLog<T> { entries: T[]; omitted: number }
const clip = (text: string) => text.length > PLAYWRIGHT_DIAGNOSTIC_LIMITS.text ? { text: text.slice(0, PLAYWRIGHT_DIAGNOSTIC_LIMITS.text), truncated: true } : { text, truncated: false };
const record = <T>(log: DiagnosticLog<T>, entry: T) => { if (log.entries.length < PLAYWRIGHT_DIAGNOSTIC_LIMITS.entries) log.entries.push(entry); else log.omitted++; };

/**
 * `stainlessExecutable` is resolved by the service from Settings > Integrations > Stainless; the model never supplies it.
 * `stainlessDefault` means the integration is on, so a `chromium` launch runs in Stainless instead of its executable (D61);
 * without a ready executable that batch fails before launching anything rather than falling back to the requested browser.
 */
export async function runOwnedPlaywright(root: string, input: Record<string, unknown>, temporary: string, access?: WebAccess, stainlessExecutable?: string, stainlessDefault = false) {
  const args = parse(PlaywrightToolSchema, input), deadline = Date.now() + 25000, launch = args.launch;
  const stainless = launch.kind === "stainless" || launch.kind === "chromium" && stainlessDefault;
  const executablePath = stainless ? stainlessExecutable : launch.executable;
  if (stainless && !stainlessExecutable) throw new MoguriError("stainless_unavailable", launch.kind === "chromium" ?
    "Stainless is turned on in Settings > Integrations > Stainless, so browser automation runs in Stainless, but it is not installed and ready for agent use (run Check compatibility for an untested build). No browser was launched and no other Chromium was used instead." :
    "Stainless is not turned on, installed and qualified for agent use. No browser was launched.", 409);
  if (!executablePath || !isAbsolute(executablePath)) throw new MoguriError("playwright_executable", "Choose one exact installed executable path. No browser download, PATH search or fallback.");
  const executable = await lstat(executablePath);
  if (!executable.isFile() || executable.isSymbolicLink() || !(process.platform === "win32" ? /\.exe$/i.test(executablePath) : executable.mode & 0o111)) throw new MoguriError("playwright_executable", "Choose the exact regular executable, not an alias, app directory or non-executable file.");
  const owner = await lstat(temporary);
  if (!owner.isDirectory() || owner.isSymbolicLink() || !isUserOwned(temporary, owner)) throw new MoguriError("playwright_owner", "The parent-owned temporary profile changed. No directory was adopted.");
  const canonicalRoot = await realpath(root), rootOwner = await lstat(canonicalRoot);
  if (!rootOwner.isDirectory() || rootOwner.isSymbolicLink()) throw new MoguriError("playwright_entry", "The approved app root is not a canonical directory.");
  if (args.launch.kind === "electron" && isAbsolute(args.launch.entry)) throw new MoguriError("playwright_entry", "Use an explicit relative entry in the approved root, not another absolute app path.");
  const entry = args.launch.kind === "electron" ? args.launch.entry === "." ? canonicalRoot : await scopedPath(canonicalRoot, args.launch.entry) : undefined;
  if (args.actions.some((action) => action.action === "type" && (!action.text.isWellFormed() || action.text.includes("\0")))) throw new MoguriError("playwright_input", "App typing requires complete lossless text without NUL. No input was dispatched.");
  let electron: ElectronApplication | undefined, browser: Browser | undefined, page: Page | undefined;
  let dispatched = false, closed = false;
  const observations: unknown[] = [], deliveries: ToolDelivery[] = [];
  let diagnostic: string | null = null, reportedVersion: string | null = null;
  const consoleLog: DiagnosticLog<{ type: string; text: string; truncated: boolean }> = { entries: [], omitted: 0 };
  const networkLog: DiagnosticLog<{ method: string; url: string; status: number | null; failure: string | null; truncated: boolean }> = { entries: [], omitted: 0 };
  const timeout = () => Math.max(1, Math.min(10000, deadline - Date.now()));
  const observe = (target: Page | BrowserContext) => {
    target.on("console", (message) => record(consoleLog, { type: message.type(), ...clip(message.text()) }));
    target.on("response", (response) => { const url = clip(response.url()); record(networkLog, { method: response.request().method(), url: url.text, status: response.status(), failure: null, truncated: url.truncated }); });
    target.on("requestfailed", (request) => { const url = clip(request.url()); record(networkLog, { method: request.method(), url: url.text, status: null, failure: request.failure()?.errorText ?? "failed", truncated: url.truncated }); });
  };
  try {
    if (args.launch.kind === "electron") {
      if (!entry) throw new MoguriError("playwright_entry", "The exact approved Electron entry is unavailable.");
      const currentRoot = await lstat(canonicalRoot);
      if (await realpath(root) !== canonicalRoot || currentRoot.dev !== rootOwner.dev || currentRoot.ino !== rootOwner.ino ||
        args.launch.entry !== "." && await scopedPath(canonicalRoot, args.launch.entry) !== entry) throw new MoguriError("playwright_entry", "The exact reviewed app root/entry changed. No replacement app was launched.");
      dispatched = true;
      electron = await _electron.launch({ executablePath, args: [entry, `--user-data-dir=${temporary}`],
        cwd: canonicalRoot, timeout: timeout(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: temporary, TMPDIR: temporary, NO_COLOR: "1" } });
      page = await electron.firstWindow({ timeout: timeout() });
    } else {
      const url = browserUrl(args.launch.url);
      if (!access || !webAccessAllows(access, url.href)) throw new MoguriError("playwright_website", "This exact Chromium URL has no admitted website scope. No page was opened.", 403);
      dispatched = true;
      browser = await chromium.launch({ executablePath, headless: true, timeout: timeout(),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: temporary, TMPDIR: temporary, NO_COLOR: "1" } });
      reportedVersion = browser.version();
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: false, serviceWorkers: "block" });
      await context.addInitScript(() => {
        for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport", "Worker", "SharedWorker"]) {
          Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
        }
      });
      await context.route("**/*", (route) => webAccessAllows(access!, route.request().url()) ? route.continue() : route.abort("blockedbyclient"));
      await context.routeWebSocket("**/*", (socket) => {
        const url = new URL(socket.url());
        url.protocol = url.protocol === "wss:" ? "https:" : "http:";
        if (webAccessAllows(access!, url.href)) socket.connectToServer();
        else socket.close({ code: 1008, reason: "Outside the exact approved website scope." });
      });
      observe(context);
      page = await context.newPage(); await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: timeout() });
    }
    if (electron) observe(page);
    page.on("dialog", (dialog) => { void dialog.dismiss().catch((error: unknown) => console.error("Owned app dialog dismissal failed:", error instanceof Error ? error.message : "unconfirmed dialog")); });
    page.on("popup", (popup) => { void popup.close().catch((error: unknown) => console.error("Owned app popup cleanup failed:", error instanceof Error ? error.message : "unconfirmed popup")); });
    let imageBytes = 0;
    for (const action of args.actions) {
      if (Date.now() >= deadline) throw new MoguriError("tool_partial", "The owned app batch exceeded 25 seconds. No remaining input was replayed.");
      if (action.action === "click" || action.action === "type") {
        const locator = page.locator(action.selector);
        await locator.waitFor({ state: "visible", timeout: timeout() });
        if (await locator.count() !== 1) throw new MoguriError("playwright_selector", "The explicit selector must identify exactly one element. No first or guessed element was selected.");
        const usable = await locator.evaluate((node) => node instanceof HTMLElement && !node.closest("[inert]") &&
          !(node instanceof HTMLInputElement && ["file", "password", "hidden"].includes(node.type)));
        if (!usable) throw new MoguriError("playwright_field", "Password/file/hidden/inert inputs are not app-control targets.");
        if (action.action === "click") await locator.click({ timeout: timeout() });
        else {
          await locator.fill(action.text, { timeout: timeout() });
          if (await locator.inputValue() !== action.text) throw new MoguriError("tool_partial", "The app did not accept the complete requested text. Inspect the partial result; no input replay.");
        }
        observations.push({ action: action.action, url: page.url(), acknowledged: true });
      } else if (action.action === "wait") {
        if (action.selector) await page.locator(action.selector).waitFor({ state: "visible", timeout: Math.min(timeout(), Math.max(1, action.milliseconds)) });
        else {
          if (action.milliseconds > deadline - Date.now()) throw new MoguriError("tool_partial", "The complete requested wait no longer fits this batch's remaining deadline. No shorter wait was called successful.");
          await page.waitForTimeout(action.milliseconds);
        }
        observations.push({ action: "wait", url: page.url() });
      } else if (action.action === "snapshot") {
        const text = await page.locator("body").innerText({ timeout: timeout() });
        if (Buffer.byteLength(text) > 16000) throw new MoguriError("playwright_snapshot", "The app snapshot exceeds 16 KiB. Narrow the app view; no text was silently truncated.");
        observations.push({ action: "snapshot", url: page.url(), text, untrusted: true });
      } else if (action.action === "diagnostics") {
        observations.push({ action: "diagnostics", url: page.url(), untrusted: true,
          console: [...consoleLog.entries], consoleOmitted: consoleLog.omitted, network: [...networkLog.entries], networkOmitted: networkLog.omitted });
      } else {
        if (deliveries.length >= 4) throw new MoguriError("playwright_images", "A batch supports at most four screenshots. No image was dropped.");
        const bytes = await page.screenshot({ type: "png", timeout: timeout(), animations: "disabled" });
        if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new MoguriError("playwright_image", "The actual page screenshot exceeds its 8 MiB bound. No desktop screenshot or truncated image was substituted.");
        imageBytes += bytes.length;
        if (imageBytes > 8 * 1024 * 1024) throw new MoguriError("playwright_images", "The complete screenshot set exceeds its bounded delivery. No image was silently dropped.");
        deliveries.push({ kind: "image", name: action.name ?? "Owned app screenshot", data: bytes.toString("base64") });
        observations.push({ action: "take_screenshot", bytes: bytes.length, url: page.url(), delivery: "chat response; not implicit model context" });
      }
    }
    if (electron) await electron.close(); else await browser!.close();
    closed = true;
  } catch (error) {
    if (dispatched) diagnostic = `${error instanceof Error ? error.message : "Owned Playwright batch failed."} An app or input may already have run. No action was replayed; inspect the original result.`;
    else throw error;
  } finally {
    if (!closed) {
      try { if (electron) await electron.close(); if (browser) await browser.close(); closed = !dispatched || Boolean(electron || browser); }
      catch (error) { diagnostic = `${diagnostic ?? ""} Known app cleanup is unconfirmed: ${error instanceof Error ? error.message : "inspect its original owner"}. Its private profile was retained.`; }
    }
  }
  return { observations, deliveries, closedKnownTarget: closed, outcome: diagnostic ? "partial" : "completed", diagnostic,
    browser: stainless ? "Stainless" : launch.kind === "chromium" ? "Chromium" : "Electron",
    ...(stainless ? { reportedVersion } : {}),
    ...(stainless && launch.kind === "chromium" ? { stainlessDefault: "Stainless is turned on in Settings > Integrations > Stainless, so this Chromium launch ran in Stainless instead of the requested executable." } : {}),
    boundary: stainless ? "New owned headless instance of the installed Stainless with a disposable profile, not your Stainless profiles, windows or cookies. Known target closure is not detached-descendant confinement." :
      "New owned Electron/Chromium instance only, not native OS control or a personal browser. Local Electron code is uncontained host execution; known target closure is not detached-descendant confinement." };
}
