/**
 * The document worker's watchdog thread: ends the whole process at its deadline or memory ceiling, even while the parser blocks the
 * event loop. It is its own module source, so it starts without loading the worker file and the parser a second time.
 */
export const DOCUMENT_WATCHDOG_URL = `data:text/javascript,${encodeURIComponent(`import { parentPort, workerData } from "node:worker_threads";
const { deadline, rssBytes } = workerData;
if (!Number.isSafeInteger(deadline) || !(rssBytes > 0)) throw new Error("Invalid owned document watchdog boundary.");
const check = () => { if (Date.now() >= deadline || process.memoryUsage().rss > rssBytes) process.kill(process.pid, "SIGKILL"); };
check(); setInterval(check, 25); parentPort.postMessage("ready");`)}`;
