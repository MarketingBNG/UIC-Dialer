import net from "node:net";
import { isPrivateAddress } from "../webhooks/send.js";

/**
 * Which hops in X-Forwarded-For we believe. Production: visitor -> Cloudflare -> Coolify's proxy (private network)
 * -> this server. Each proxy appends the address it saw, so walking from the right and skipping trusted hops gives the
 * real visitor; anything the visitor wrote at the start of the header is never reached.
 * Cloudflare's published ranges: https://www.cloudflare.com/ips/ (extra ranges: TRUSTED_PROXIES, comma-separated CIDRs).
 */
const CLOUDFLARE = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

/** "1.2.3.0/24" -> its parts, or null when it isn't a valid address or range. */
export function parseCidr(rule: string): { ip: string; bits: number; family: "ipv4" | "ipv6" } | null {
  const [ip, b] = rule.trim().split("/");
  const v = net.isIP(ip ?? "");
  if (!ip || !v) return null;
  const max = v === 4 ? 32 : 128;
  const bits = b === undefined ? max : /^\d+$/.test(b) ? Number(b) : NaN;
  return bits >= 0 && bits <= max ? { ip, bits, family: v === 4 ? "ipv4" : "ipv6" } : null;
}

function blockList(rules: string[]) {
  const list = new net.BlockList();
  for (const r of rules) {
    const c = parseCidr(r);
    if (c) list.addSubnet(c.ip, c.bits, c.family);
  }
  return (addr: string) => {
    const a = addr.replace(/^::ffff:/i, "");
    const v = net.isIP(a);
    return v !== 0 && list.check(a, v === 4 ? "ipv4" : "ipv6");
  };
}

/** A Cloudflare edge address. */
export const isCloudflare = blockList(CLOUDFLARE);

export function trustedProxy(extra: string[] = []) {
  const extraList = blockList(extra);
  return (addr: string) => {
    const a = addr.replace(/^::ffff:/i, "");
    return net.isIP(a) !== 0 && (isPrivateAddress(a) || isCloudflare(a) || extraList(a));
  };
}

/**
 * When every X-Forwarded-For hop is trusted and the last one left is Cloudflare (a proxy in front replaced the
 * header instead of adding to it), the visitor is in Cloudflare's CF-Connecting-IP. Only then: a caller reaching the
 * server without Cloudflare can't get here, since their own address would be the result of the walk.
 */
export function visitorBehindCloudflare(ip: string, cfConnectingIp: unknown): string | null {
  if (!isCloudflare(ip) || typeof cfConnectingIp !== "string") return null;
  const v = cfConnectingIp.trim();
  return net.isIP(v) ? v : null;
}
