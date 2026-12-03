import { ClientError } from "../../client/src/index.ts";
import type { PhoneGatewayStatus } from "../../protocol/src/index.ts";
import type { SlashResult } from "./slash.ts";
import type { MoguriSdk } from "./index.ts";

/** One readable status block for /phone and other text clients. */
export function phoneSummary(status: PhoneGatewayStatus): string {
  const { settings } = status, active = status.devices.filter((device) => !device.revokedAt);
  const lines = [
    `Phone gateway: ${settings.enabled ? "on" : "off"}${status.listening ? ` (127.0.0.1:${status.listening.port})` : ""}`,
    ...(status.diagnostic ? [`Problem: ${status.diagnostic}`] : []),
    `Allowed Tailscale logins: ${settings.allowedLogins.length ? settings.allowedLogins.join(", ") : "none"}`,
    `Paired phones: ${active.length ? active.map((device) => `${device.name} (${device.id}, ${device.login})`).join("; ") : "none"}`,
    ...(status.pairingExpiresAt ? [`An unused pairing code expires at ${status.pairingExpiresAt}.`] : []),
    ...(settings.enabled ? [`Expose it on your tailnet only (Moguri never runs this or uses Funnel): ${status.serveCommand}`] : []),
  ];
  return lines.join("\n");
}

const usage = "Use /phone [status|on|off|allow LOGIN|disallow LOGIN|port NUMBER|pair|devices|revoke DEVICE_ID].";

export async function phoneSlash(sdk: MoguriSdk, argument: string): Promise<SlashResult> {
  const [action = "status", value, ...extra] = argument.trim().split(/\s+/).filter(Boolean);
  if (extra.length) throw new ClientError("phone_input", usage);
  const status = async () => (await sdk.application.phone.status()).gateway;
  const text = async () => ({ kind: "text" as const, text: phoneSummary(await status()) });
  const configure = async (changes: Parameters<MoguriSdk["application"]["phone"]["configure"]>[0]) => {
    await sdk.application.phone.configure(changes, (await status()).revision);
    return text();
  };
  switch (action) {
    case "status": case "devices": if (value) break; return text();
    case "on": if (value) break; return configure({ enabled: true });
    case "off": if (value) break; return configure({ enabled: false });
    case "allow": case "disallow": {
      if (!value) break;
      const current = (await status()).settings.allowedLogins;
      return configure({ allowedLogins: action === "allow" ? [...new Set([...current, value])] : current.filter((login) => login !== value) });
    }
    case "port": {
      if (!value || !/^\d{4,5}$/.test(value)) break;
      return configure({ port: Number(value) });
    }
    case "pair": {
      if (value) break;
      const pairing = await sdk.application.phone.pair();
      return { kind: "text", text: `Pairing code: ${pairing.code} (one use, expires ${pairing.expiresAt}).\nOn the phone, open the gateway address on your tailnet and type the code.` };
    }
    case "revoke": {
      if (!value) break;
      await sdk.application.phone.revoke(value);
      return text();
    }
  }
  throw new ClientError("phone_input", usage);
}
