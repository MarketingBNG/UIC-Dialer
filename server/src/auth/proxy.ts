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

export function trustedProxy(extra: string[] = []) {
  const list = new net.BlockList();
  for (const r of [...CLOUDFLARE, ...extra]) {
    const [ip, bits] = r.trim().split("/");
    const v = net.isIP(ip ?? "");
    if (v) list.addSubnet(ip!, bits ? Number(bits) : v === 4 ? 32 : 128, v === 4 ? "ipv4" : "ipv6");
  }
  return (addr: string) => {
    const a = addr.replace(/^::ffff:/i, "");
    const v = net.isIP(a);
    return v !== 0 && (isPrivateAddress(a) || list.check(a, v === 4 ? "ipv4" : "ipv6"));
  };
}
