import assert from "node:assert/strict";
import { PROTOCOL_VERSION } from "../../packages/protocol/src/index.ts";
import type { MoguriSdk } from "../../packages/sdk/src/index.ts";

export const owner = "owner@generated.invalid";

/** Turns the gateway on for `logins` and returns its origin. */
export async function enable(sdk: MoguriSdk, logins = [owner]) {
  const status = (await sdk.application.phone.status()).gateway;
  await sdk.application.phone.configure({ enabled: true, allowedLogins: logins }, status.revision);
  const live = (await sdk.application.phone.status()).gateway;
  assert.ok(live.listening, live.diagnostic ?? "the gateway should listen");
  return `http://127.0.0.1:${live.listening.port}`;
}
export const call = (origin: string, path: string, init: { method?: string; login?: string | null; token?: string; profile?: string; body?: unknown; origin?: string } = {}) =>
  fetch(`${origin}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(init.login === null ? {} : { "Tailscale-User-Login": init.login ?? owner }),
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      ...(init.profile ?? init.token ? { "X-Moguri-Profile": init.profile ?? "default" } : {}),
      ...(init.origin ? { Origin: init.origin } : {}),
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
export const errorCode = async (response: Response) => ((await response.json()) as { error?: { code?: string } }).error?.code;
export async function pair(sdk: MoguriSdk, origin: string, name = "Generated phone", login = owner) {
  const { code } = await sdk.application.phone.pair();
  const response = await call(origin, "/phone/v1/pair", { login, body: { code: code.toLowerCase(), deviceName: name, protocolVersion: PROTOCOL_VERSION } });
  assert.equal(response.status, 200);
  return await response.json() as { deviceId: string; token: string; profileId: string; protocolVersion: number };
}
export const command = (origin: string, token: string, value: Record<string, unknown>, id: string = crypto.randomUUID()) =>
  call(origin, "/phone/v1/commands", { token, body: { id, profileId: "default", command: value } });
/** A read through the gateway's query route. */
export const query = (origin: string, token: string, value: Record<string, unknown>) => call(origin, "/phone/v1/query", { token, body: value });
