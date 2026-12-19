import { readlinkSync } from "node:fs";

const valid = (zone: string | undefined): zone is string => {
  if (!zone) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
};
/** The Mac's current time zone. Node keeps the zone it started with, so a service that outlives a trip reads the system's own link. */
export function systemTimeZone(): string {
  if (valid(process.env.TZ)) return process.env.TZ;
  try {
    const zone = readlinkSync("/etc/localtime").split("/zoneinfo/")[1];
    if (valid(zone)) return zone;
  } catch { /* Not a link on this system: Node's own zone applies. */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
