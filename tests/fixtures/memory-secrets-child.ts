// Runs one embedded runtime with @napi-rs/keyring replaced by a recording stub whose every operation fails, and reports what happened as JSON.
import { registerHooks } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

declare global { var generatedKeychainEntries: string[] | undefined; }
globalThis.generatedKeychainEntries = [];
registerHooks({
  resolve: (specifier, context, next) => specifier === "@napi-rs/keyring" ? { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(`
    const fail = async () => { throw new Error("Generated platform secure storage failure"); };
    export class AsyncEntry {
      constructor(service) {
        globalThis.generatedKeychainEntries.push(service);
        if (process.argv[2] === "os-keychain-closed") throw new Error("Generated platform secure storage failure");
      }
      getPassword = fail; setPassword = fail; deletePassword = fail; deleteCredential = fail;
    }`)}` } : next(specifier, context),
});
const mode = process.argv[2];
const { createRuntime, connectMoguri } = await import("../../packages/sdk/src/node.ts");
const directory = await mkdtemp(join(tmpdir(), "moguri-memory-secrets-")), stateDir = join(directory, "state");
const authorizations: (string | undefined)[] = [];
const endpoint = createServer((request, response) => {
  authorizations.push(request.headers.authorization);
  response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ id: "generated-memory-model" }] }));
});
await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
const address = endpoint.address();
if (!address || typeof address === "string") throw new Error("The generated endpoint has no loopback port.");
const result: Record<string, unknown> = { mode };
try {
  if (mode !== "memory") {
    try { await (await createRuntime({ stateDir })).close(); result.started = true; }
    catch (error) { result.error = error instanceof Error ? error.message : String(error); }
  } else {
    let runtime = await createRuntime({ stateDir, secrets: "memory" });
    const sdk = await connectMoguri({ stateDir, autoStart: false });
    try {
      const settings = sdk.settings.get()!;
      await sdk.settings.update({ ...settings.values, localModels: [{ id: "generated-memory", name: "Generated memory endpoint", enabled: true,
        baseUrl: `http://127.0.0.1:${address.port}/v1`, auth: "bearer",
        models: [{ id: "generated-memory-model", name: "Generated memory model", contextWindow: 8192, maxTokens: 256, imageInput: false }] }] }, settings.revision);
      await sdk.models.setToken("generated-memory", "generated-memory-token");
      await sdk.models.refresh();
      const provider = sdk.getState().snapshot!.provider;
      result.models = provider.models.filter((model) => model.source === "local").map((model) => model.apiModelId);
      result.copilot = provider.connections?.find((connection) => connection.id === "github-copilot")?.status;
      try { await sdk.command({ type: "provider.login" }); result.login = "started"; }
      catch (error) { result.login = error instanceof Error ? error.message : String(error); }
    } finally { sdk.disconnect(); await runtime.close(); }
    for (const secrets of ["memory", "os-keychain"] as const) {
      try { runtime = await createRuntime({ stateDir, secrets }); await runtime.close(); result.reopened = true; }
      catch (error) { result[`${secrets}ReopenError`] = error instanceof Error ? error.message : String(error); }
    }
  }
} finally {
  await new Promise((resolve) => endpoint.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
console.log(JSON.stringify({ ...result, authorizations, keychainEntries: globalThis.generatedKeychainEntries }));
