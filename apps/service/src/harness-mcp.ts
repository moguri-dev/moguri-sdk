import { connect } from "node:net";
import { isPrivateEndpoint } from "./local-endpoint.ts";

/** The stdio MCP command a harness starts. It only pipes bytes to the owning Moguri worker's private socket; it holds no credentials. */
const path = process.argv[2];
if (!path) { console.error("Moguri starts this bridge itself; it needs its session socket path."); process.exit(2); }
const refused = (message: string): never => { console.error(`The Moguri session tools are unavailable: ${message}`); process.exit(1); };
if (!await isPrivateEndpoint(path).catch((error: Error) => refused(error.message))) refused("their socket is not private to this account.");
const socket = connect(path);
socket.once("error", (error) => refused(error.message));
socket.once("close", () => process.exit(0));
process.stdout.once("error", () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
