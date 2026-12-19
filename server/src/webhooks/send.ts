import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

/**
 * Sending one webhook safely. The server sits next to its database and the hosting panel, so a webhook URL must
 * never reach a private address: the address is checked after DNS, at connect time (no rebinding gap), redirects
 * are not followed, and only a little of the answer is read.
 */

const blocked = new net.BlockList();
for (const [net4, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net4, bits, "ipv4");
for (const [net6, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["2002::", 16]] as const) {
  blocked.addSubnet(net6, bits, "ipv6");
}

export function isPrivateAddress(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return blocked.check(ip, "ipv4");
  if (v === 6) {
    // ::ffff:10.0.0.1 is an IPv4 address in disguise.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    return mapped ? blocked.check(mapped[1]!, "ipv4") : blocked.check(ip, "ipv6");
  }
  return true;
}

/** Why this URL can't be a webhook, or null when it can. */
export function webhookUrlProblem(raw: string, allowPrivate: boolean): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "Not a valid URL";
  }
  if (raw.length > 2000) return "The URL is too long";
  if (u.username || u.password) return "Don't put a user name or password in the URL";
  if (u.protocol !== "https:" && !(allowPrivate && u.protocol === "http:")) return "The URL must start with https://";
  if (allowPrivate) return null;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return "The URL must be on the internet, not this network";
  }
  if (net.isIP(host) && isPrivateAddress(host)) return "The URL must be on the internet, not this network";
  if (!net.isIP(host) && !host.includes(".")) return "The URL must be on the internet, not this network";
  return null;
}

/** DNS lookup that refuses private addresses (used at connect time, so a re-pointed name can't slip through). */
function safeLookup(
  hostname: string,
  options: { all?: boolean; family?: number },
  cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) {
  dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err, "");
    const bad = addrs.find((a) => isPrivateAddress(a.address));
    if (bad || !addrs.length) return cb(Object.assign(new Error(`Blocked address ${bad?.address ?? "(none)"}`), { code: "EBLOCKED" }), "");
    if (options.all) return cb(null, addrs);
    return cb(null, addrs[0]!.address, addrs[0]!.family);
  });
}

// ---- Signing secrets ----

export const newWebhookSecret = () => `whsec_${randomBytes(24).toString("base64url")}`;
const boxKey = (sessionSecret: string) => createHash("sha256").update(`webhook-secret:${sessionSecret}`).digest();

export function sealSecret(sessionSecret: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", boxKey(sessionSecret), iv);
  const enc = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return `v1.${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${enc.toString("base64url")}`;
}

export function openSecret(sessionSecret: string, stored: string): string {
  const [v, iv, tag, enc] = stored.split(".");
  if (v !== "v1" || !iv || !tag || !enc) throw new Error("Unknown secret format");
  const d = createDecipheriv("aes-256-gcm", boxKey(sessionSecret), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8");
}

/** The X-UIC-Signature value: v1=hex(HMAC-SHA256(secret, "<timestamp>.<body>")). */
export const signature = (secret: string, timestamp: string, body: string) =>
  `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

export interface SendResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
}

/** Posts one signed delivery. Resolves (never rejects) with what happened. */
export function postWebhook(opts: {
  url: string;
  body: string;
  secret: string;
  eventId: string;
  eventType: string;
  deliveryId: string;
  timeoutMs: number;
  allowPrivate: boolean;
}): Promise<SendResult> {
  const started = Date.now();
  const done = (status: number | null, error: string | null): SendResult => ({
    ok: status !== null && status >= 200 && status < 300,
    status,
    error,
    durationMs: Date.now() - started,
  });
  const problem = webhookUrlProblem(opts.url, opts.allowPrivate);
  if (problem) return Promise.resolve(done(null, problem));
  const u = new URL(opts.url);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  // A literal IP skips DNS: check it here (webhookUrlProblem did too, but keep the rule in one place at send time).
  if (!opts.allowPrivate && net.isIP(host) && isPrivateAddress(host)) return Promise.resolve(done(null, `Blocked address ${host}`));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const mod = u.protocol === "https:" ? https : http;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const req = mod.request(
      u,
      {
        method: "POST",
        ...(opts.allowPrivate ? {} : { lookup: safeLookup as never }),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(opts.body),
          "user-agent": "UIC-Recorder-Webhooks/1",
          "x-uic-event": opts.eventType,
          "x-uic-event-id": opts.eventId,
          "x-uic-delivery": opts.deliveryId,
          "x-uic-timestamp": timestamp,
          "x-uic-signature": signature(opts.secret, timestamp, opts.body),
        },
      },
      (res) => {
        // Read at most a little of the answer; nothing in it is used.
        let seen = 0;
        res.on("data", (chunk: Buffer) => {
          seen += chunk.length;
          if (seen > 4096) res.destroy();
        });
        const status = res.statusCode ?? null;
        const end = () => finish(done(status, status !== null && status >= 200 && status < 300 ? null : `The app answered ${status}`));
        res.on("end", end);
        res.on("close", end);
        res.on("error", end);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(done(null, `No answer within ${Math.round(opts.timeoutMs / 1000)} seconds`));
    }, opts.timeoutMs);
    req.on("error", (err: NodeJS.ErrnoException) => {
      const msg = err.code === "EBLOCKED" ? err.message : err.code ? `${err.code}: ${err.message}` : err.message;
      finish(done(null, msg.slice(0, 300)));
    });
    req.end(opts.body);
  });
}
