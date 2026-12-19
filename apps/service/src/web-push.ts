import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from "node:crypto";

/** A browser push subscription (W3C Push API). */
export interface PushSubscription { endpoint: string; keys: { p256dh: string; auth: string } }
export interface VapidKeys { publicKey: string; privateKey: string }
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];
const b64 = (value: Buffer) => value.toString("base64url");
const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, length: number) => {
  const key = createHmac("sha256", salt).update(ikm).digest();
  return createHmac("sha256", key).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, length);
};

/** Only the push services of the major browsers are contacted, and only over HTTPS. */
export function pushEndpoint(endpoint: string): URL {
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error("The push subscription has no valid endpoint."); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !PUSH_HOSTS.some((host) => host.test(url.hostname))) throw new Error("The push subscription does not use a known browser push service.");
  return url;
}
export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
  return { publicKey: b64(ecdh.getPublicKey()), privateKey: b64(ecdh.getPrivateKey()) };
}
/** The VAPID `Authorization` header (RFC 8292): an ES256 token for the push service's origin, valid for 12 hours. */
export function vapidAuthorization(endpoint: URL, keys: VapidKeys, subject: string, now = Date.now()): string {
  const publicKey = Buffer.from(keys.publicKey, "base64url");
  const key = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d: keys.privateKey, x: b64(publicKey.subarray(1, 33)), y: b64(publicKey.subarray(33, 65)) } });
  const unsigned = `${b64(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })))}.${b64(Buffer.from(JSON.stringify({ aud: endpoint.origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })))}`;
  return `vapid t=${unsigned}.${b64(sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }))}, k=${keys.publicKey}`;
}
/** Encrypts one message for the subscription with `aes128gcm` (RFC 8291). */
export function encryptPush(subscription: PushSubscription, payload: Buffer, salt = randomBytes(16), local?: ReturnType<typeof createECDH>): Buffer {
  const client = Buffer.from(subscription.keys.p256dh, "base64url"), auth = Buffer.from(subscription.keys.auth, "base64url");
  if (client.length !== 65 || auth.length !== 16 || payload.length > 3000) throw new Error("The push subscription keys or payload size are not valid.");
  if (!local) { local = createECDH("prime256v1"); local.generateKeys(); }
  const server = local.getPublicKey(), secret = local.computeSecret(client);
  const ikm = hkdf(auth, secret, Buffer.concat([Buffer.from("WebPush: info\0"), client, server]), 32);
  const key = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16), nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce), body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21); salt.copy(header, 0); header.writeUInt32BE(4096, 16); header.writeUInt8(server.length, 20);
  return Buffer.concat([header, server, body]);
}
/** Sends one encrypted push, urgent and kept for a day so a sleeping phone still gets it. Returns "gone" when the browser dropped the subscription, so it can be forgotten. */
export async function sendPush(subscription: PushSubscription, payload: unknown, keys: VapidKeys, options: { subject: string; fetch?: typeof fetch; signal?: AbortSignal; ttl?: number }): Promise<"sent" | "gone" | "failed"> {
  const endpoint = pushEndpoint(subscription.endpoint), body = encryptPush(subscription, Buffer.from(JSON.stringify(payload)));
  const response = await (options.fetch ?? fetch)(endpoint, { method: "POST", redirect: "error", signal: options.signal ?? AbortSignal.timeout(15_000), body: new Uint8Array(body),
    headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(options.ttl ?? 86_400), Urgency: "high", Authorization: vapidAuthorization(endpoint, keys, options.subject) } });
  await response.body?.cancel();
  return response.ok ? "sent" : response.status === 404 || response.status === 410 ? "gone" : "failed";
}
