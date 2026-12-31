#!/usr/bin/env node
// Runs Moguri without a window, for paired computers. `moguri serve` does the same.
import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { serveMoguri, stopMoguriService } from "../dist/sdk/node.mjs";

const usage = `Usage: moguri-serve [--port NUMBER] [--pair] [--profile ID]
  --port     The local port to listen on (47841 unless changed before)
  --pair     Print a one-time code for another computer
  --profile  The profile other computers work in (default)
Stops the service on Ctrl-C or SIGTERM when this command started it.`;
let values;
try { ({ values } = parseArgs({ options: { port: { type: "string" }, pair: { type: "boolean" }, profile: { type: "string" }, help: { type: "boolean", short: "h" } } })); }
catch (error) { console.error(`${error.message}\n${usage}`); process.exit(2); }
if (values.help) { console.log(usage); process.exit(0); }
const port = values.port === undefined ? undefined : Number(values.port);
if (port !== undefined && !(Number.isInteger(port) && port >= 1024 && port <= 65_535)) { console.error(`--port needs a number from 1024 to 65535.\n${usage}`); process.exit(2); }
try {
  const { sdk, access, pairing, started } = await serveMoguri({ port, pair: values.pair, profileId: values.profile });
  console.log(`Moguri on ${hostname()} is ready for other computers on ${access.listening.host}:${access.listening.port}.`);
  console.log(process.env.MOGURI_CONTAINER === "1" ? "Publish this port only on the host's loopback address (-p 127.0.0.1:47841:47841), then put it on your tailnet there." : `Put it on your tailnet with: ${access.serveCommand}`);
  if (pairing) console.log(`Pairing code: ${pairing.code} (one use, expires ${pairing.expiresAt})`);
  let closing = false;
  const close = async (code) => {
    if (closing) return;
    closing = true; clearInterval(alive); sdk.disconnect();
    try { if (started) await stopMoguriService(); process.exitCode = code; }
    catch (error) { console.error(`Moguri did not stop cleanly: ${error.message}`); process.exitCode = 1; }
  };
  // The service is its own process. When it is gone for good, whatever supervises this command should know.
  let missing = 0;
  const alive = setInterval(() => {
    missing = sdk.getState().status === "connected" ? 0 : missing + 1;
    if (missing >= 12) { console.error("The Moguri service has been gone for a minute."); void close(1); }
  }, 5000);
  process.on("SIGINT", () => void close(0)); process.on("SIGTERM", () => void close(0));
} catch (error) { console.error(error instanceof Error ? error.message : "Moguri could not start."); process.exitCode = 1; }
