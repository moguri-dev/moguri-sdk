import { connect } from "node:net";

/** The stdio MCP command a harness starts. It only pipes bytes to the owning Moguri worker's private socket; it holds no credentials. */
const path = process.argv[2];
if (!path) { console.error("Moguri starts this bridge itself; it needs its session socket path."); process.exit(2); }
const socket = connect(path);
socket.once("error", (error) => { console.error(`The Moguri session tools are unavailable: ${error.message}`); process.exit(1); });
socket.once("close", () => process.exit(0));
process.stdout.once("error", () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
