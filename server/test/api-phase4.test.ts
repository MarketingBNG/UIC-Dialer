import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";
import { ipAllowed, parseIpRule } from "../src/auth/apiKey.js";
import { normalizeUserCode } from "../src/routes/connect.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let admin: Record<string, string>;
let agent: Record<string, string>;
let adminId: string;
let rep: { id: string; email: string };

beforeAll(async () => {
  t = await setupTestApp();
  const a = uniqueEmail("p4admin");
  adminId = (await t.db.user.create({ data: { email: a, role: "ADMIN" } })).id;
  admin = await t.sessionFor(a);
  const g = uniqueEmail("p4agent");
  await t.db.user.create({ data: { email: g, role: "AGENT" } });
  agent = await t.sessionFor(g);
  const r = uniqueEmail("p4rep");
  rep = { id: (await t.db.user.create({ data: { email: r, role: "AGENT" } })).id, email: r };
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const bearer = (key: string, ip?: string) => ({ authorization: `Bearer ${key}`, ...(ip ? { "x-forwarded-for": ip } : {}) });
const setApi = (patch: object) => t.app.inject({ method: "PUT", url: "/api/settings/api", headers: admin, payload: patch });
async function newKey(extra: object = {}) {
  const res = await t.app.inject({ method: "POST", url: "/api/api-keys", headers: admin, payload: { name: `P4 ${randomUUID().slice(0, 6)}`, scopes: ["contacts:read"], ...extra } });
  return res;
}

describe("key limits", () => {
  it("IP rules parse and match (v4, v6, ranges)", () => {
    expect(parseIpRule("203.0.113.7")).toMatchObject({ bits: 32, family: "ipv4" });
    expect(parseIpRule("198.51.100.0/24")).toMatchObject({ bits: 24 });
    expect(parseIpRule("2001:db8::/32")).toMatchObject({ family: "ipv6", bits: 32 });
    for (const bad of ["1.2.3", "1.2.3.4/33", "example.com", "1.2.3.4/x", ""]) expect(parseIpRule(bad), bad).toBeNull();
    expect(ipAllowed("198.51.100.9", ["198.51.100.0/24"])).toBe(true);
    expect(ipAllowed("198.51.101.9", ["198.51.100.0/24"])).toBe(false);
    expect(ipAllowed("2001:db8::5", ["2001:db8::/32"])).toBe(true);
    expect(ipAllowed("anything", [])).toBe(true);
  });

  it("allowed addresses: other addresses are refused; a spoofed X-Forwarded-For start doesn't help", async () => {
    const bad = await newKey({ allowedIps: ["198.51.100.0/24", "nope"] });
    expect(bad.statusCode).toBe(400);
    expect(JSON.stringify(bad.json())).toMatch(/nope/);
    const res = await newKey({ allowedIps: ["198.51.100.0/24"] });
    expect(res.statusCode, res.body).toBe(201);
    const key = res.json().key as string;
    expect(res.json().item.allowedIps).toEqual(["198.51.100.0/24"]);
    // Behind the proxy (the test client is 127.0.0.1): the proxy's last X-Forwarded-For entry is the caller.
    expect((await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key, "198.51.100.20") })).statusCode).toBe(200);
    const other = await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key, "203.0.113.5") });
    expect(other.statusCode).toBe(403);
    expect(other.json().error.code).toBe("IP_NOT_ALLOWED");
    // The caller put an allowed address first; the proxy appended the real one.
    expect((await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key, "198.51.100.20, 203.0.113.5") })).statusCode).toBe(403);
    // Clearing the list lets it work from anywhere.
    await t.app.inject({ method: "PATCH", url: `/api/api-keys/${res.json().item.id}`, headers: admin, payload: { allowedIps: [] } });
    expect((await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key, "203.0.113.5") })).statusCode).toBe(200);
  });

  it("expiry: past dates refused; an expired key gets KEY_EXPIRED; settings default applies to new keys", async () => {
    expect((await newKey({ expiresAt: new Date(Date.now() - 1000).toISOString() })).statusCode).toBe(400);
    const res = await newKey({ expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(res.statusCode, res.body).toBe(201);
    const { key, item } = res.json() as { key: string; item: { id: string } };
    expect((await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key) })).statusCode).toBe(200);
    await t.db.apiKey.update({ where: { id: item.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const exp = await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key) });
    expect(exp.statusCode).toBe(401);
    expect(exp.json().error.code).toBe("KEY_EXPIRED");
    const list = await t.app.inject({ method: "GET", url: "/api/api-keys", headers: admin });
    expect(list.json().items.find((k: { id: string }) => k.id === item.id)).toMatchObject({ expired: true });
    // Extending it brings it back; null = never.
    await t.app.inject({ method: "PATCH", url: `/api/api-keys/${item.id}`, headers: admin, payload: { expiresAt: null } });
    expect((await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key) })).statusCode).toBe(200);

    expect((await setApi({ defaultKeyExpiryDays: 30 })).statusCode).toBe(200);
    try {
      const d = (await newKey()).json().item as { expiresAt: string };
      const days = (new Date(d.expiresAt).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThan(30.1);
    } finally {
      await setApi({ defaultKeyExpiryDays: 0 });
    }
    expect((await setApi({ defaultKeyExpiryDays: 731 })).statusCode).toBe(400);
  });
});

describe("caller address", () => {
  it("a made-up first X-Forwarded-For entry neither dodges per-address limits nor lands in the audit log", async () => {
    const real = `203.0.113.${Math.floor(Math.random() * 200) + 20}`;
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await t.app.inject({ method: "POST", url: "/v1/connect/device", headers: { "x-forwarded-for": `7.7.7.${i}, ${real}` }, payload: {} });
      codes.push(r.statusCode);
    }
    expect(codes).toContain(429);
    const k = await newKey();
    await t.app.inject({ method: "PATCH", url: `/api/api-keys/${k.json().item.id}`, headers: { ...admin, "x-forwarded-for": `6.6.6.6, ${real}` }, payload: { name: "Renamed" } });
    const row = await t.db.auditLog.findFirstOrThrow({ where: { action: "API_KEY_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(row.ip).toBe(real);
  });

  it("when the proxy replaced X-Forwarded-For with just Cloudflare, CF-Connecting-IP names the visitor; otherwise it's ignored", async () => {
    const res = await newKey({ allowedIps: ["198.51.100.0/24"] });
    const key = res.json().key as string;
    const viaCf = await t.app.inject({ method: "GET", url: "/v1/me", headers: { ...bearer(key, "104.16.1.1"), "cf-connecting-ip": "198.51.100.30" } });
    expect(viaCf.statusCode, viaCf.body).toBe(200);
    // Not via Cloudflare: a CF-Connecting-IP the caller wrote changes nothing.
    const direct = await t.app.inject({ method: "GET", url: "/v1/me", headers: { ...bearer(key, "203.0.113.9"), "cf-connecting-ip": "198.51.100.30" } });
    expect(direct.statusCode).toBe(403);
  });

  it("TRUSTED_PROXIES: a typo is refused with a clear message", async () => {
    const { parseCidr } = await import("../src/auth/proxy.js");
    expect(parseCidr("10.0.0.0/8")).toBeTruthy();
    for (const bad of ["1.2.3.4/abc", "1.2.3.4/99", "2001:db8::/200", "garbage"]) expect(parseCidr(bad), bad).toBeNull();
    const { loadConfig } = await import("../src/config.js");
    const env = { ...process.env, TRUSTED_PROXIES: "10.0.0.0/8, 1.2.3.4/99" };
    expect(() => loadConfig(env)).toThrow(/1\.2\.3\.4\/99/);
  });

  it("behind Cloudflare: the visitor Cloudflare reports is the caller, not Cloudflare and not a made-up first entry", async () => {
    const res = await newKey({ allowedIps: ["198.51.100.0/24"] });
    const key = res.json().key as string;
    // visitor wrote 6.6.6.6; Cloudflare appended the visitor 198.51.100.20; Coolify's proxy appended Cloudflare's 104.16.1.1.
    const ok = await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key, "6.6.6.6, 198.51.100.20, 104.16.1.1") });
    expect(ok.statusCode, ok.body).toBe(200);
    const no = await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(key, "198.51.100.20, 203.0.113.9, 104.16.1.1") });
    expect(no.statusCode).toBe(403);
  });
});

describe("recordings", () => {
  it("a recording whose file is gone answers 404, not 500", async () => {
    const call = await t.db.call.create({
      data: { userId: rep.id, phoneE164: "+919800000001", direction: "OUTGOING", startedAt: new Date(), originalSha256: randomUUID(), status: "TRANSCRIBED", filePath: `test/missing-${randomUUID()}.m4a`, mimeType: "audio/mp4" },
    });
    const k = (await newKey({ scopes: ["recordings:read"] })).json().key as string;
    const r = await t.app.inject({ method: "GET", url: `/v1/data/calls/${call.id}/recording`, headers: bearer(k) });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("NOT_FOUND");
  });
});

describe("older tokens", () => {
  it("are listed with their last use, and stop when switched off", async () => {
    const src = await t.app.inject({ method: "POST", url: "/api/lead-sources", headers: admin, payload: { name: `Old ${randomUUID().slice(0, 6)}`, repPool: [rep.id] } });
    expect(src.statusCode, src.body).toBe(201);
    const token = src.json().token as string;
    const phone = `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
    const lead = await t.app.inject({ method: "POST", url: "/v1/leads/inbound", headers: { "x-uic-lead-token": token }, payload: { phone, name: "Old way" } });
    expect(lead.statusCode, lead.body).toBe(200);
    const list = await t.app.inject({ method: "GET", url: "/api/api-keys", headers: admin });
    const row = list.json().legacy.leadSources.find((s: { id: string }) => s.id === src.json().id);
    expect(row.lastUsedAt).toBeTruthy();
    expect(row.hasKey).toBe(false);

    await setApi({ legacyTokensEnabled: false });
    try {
      const off = await t.app.inject({ method: "POST", url: "/v1/leads/inbound", headers: { "x-uic-lead-token": token }, payload: { phone, name: "Old way" } });
      expect(off.statusCode).toBe(401);
      // Keys keep working.
      const k = (await newKey()).json().key as string;
      expect((await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(k) })).statusCode).toBe(200);
    } finally {
      await setApi({ legacyTokensEnabled: true });
    }
    expect((await t.app.inject({ method: "POST", url: "/v1/leads/inbound", headers: { "x-uic-lead-token": token }, payload: { phone, name: "Old way" } })).statusCode).toBe(200);
  });
});

describe("connect by code", () => {
  // Each call from its own address, so the per-address limits (10 starts, 30 polls a minute) don't trip across tests.
  let n = 0;
  const from = () => ({ "x-forwarded-for": `192.0.2.${(++n % 250) + 1}` });
  const start = (payload: object = { app_name: "Sync tool", scopes: "contacts:read,calls:read" }) =>
    t.app.inject({ method: "POST", url: "/v1/connect/device", headers: from(), payload });
  const poll = (device_code: string) => t.app.inject({ method: "POST", url: "/v1/connect/token", headers: from(), payload: { grant_type: "device_code", device_code } });

  it("normalizes typed codes", () => {
    expect(normalizeUserCode("bcdf ghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDF-GHJK")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCD")).toBeNull();
  });

  it("pending, slow down, approve, key once", async () => {
    const s = await start();
    expect(s.statusCode, s.body).toBe(201);
    const { device_code, user_code, verification_uri, interval } = s.json();
    expect(user_code).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);
    expect(verification_uri).toMatch(/\/connect\/device$/);
    expect(interval).toBe(5);

    expect((await poll(device_code)).json().error.code).toBe("AUTHORIZATION_PENDING");
    expect((await poll(device_code)).json().error.code).toBe("SLOW_DOWN");

    const check = await t.app.inject({ method: "POST", url: "/api/connect/device/check", headers: admin, payload: { user_code: user_code.toLowerCase().replace("-", " ") } });
    expect(check.statusCode, check.body).toBe(200);
    expect(check.json()).toMatchObject({ appName: "Sync tool", needsLeadSource: false });
    expect((await t.app.inject({ method: "POST", url: "/api/connect/device/check", headers: agent, payload: { user_code } })).statusCode).toBe(403);

    const ok = await t.app.inject({ method: "POST", url: "/api/connect/device/approve", headers: admin, payload: { user_code } });
    expect(ok.statusCode, ok.body).toBe(200);
    // Answered once.
    expect((await t.app.inject({ method: "POST", url: "/api/connect/device/approve", headers: admin, payload: { user_code } })).statusCode).toBe(409);

    const [a, b] = await Promise.all([poll(device_code), poll(device_code)]);
    const got = [a, b].filter((r) => r.statusCode === 200);
    expect(got).toHaveLength(1);
    const body = got[0]!.json();
    expect(body.apiKey).toMatch(/^uic_/);
    expect(body.scopes).toEqual(["contacts:read", "calls:read"]);
    const me = await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(body.apiKey) });
    expect(me.json()).toMatchObject({ name: "Sync tool" });
    expect((await t.db.apiKey.findFirstOrThrow({ where: { prefix: body.prefix } })).createdById).toBe(adminId);
    expect((await poll(device_code)).json().error.code).toBe("INVALID_GRANT");
  });

  it("denied, expired, wrong and bad requests", async () => {
    const d = (await start()).json();
    await t.app.inject({ method: "POST", url: "/api/connect/device/deny", headers: admin, payload: { user_code: d.user_code } });
    expect((await poll(d.device_code)).json().error.code).toBe("ACCESS_DENIED");

    const e = (await start()).json();
    await t.db.deviceCode.updateMany({ where: { userCode: e.user_code }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await poll(e.device_code)).json().error.code).toBe("EXPIRED_TOKEN");
    expect((await t.app.inject({ method: "POST", url: "/api/connect/device/check", headers: admin, payload: { user_code: e.user_code } })).statusCode).toBe(404);

    expect((await poll("uicd_nope")).json().error.code).toBe("INVALID_GRANT");
    expect((await start({ app_name: "X", scopes: "toString" })).statusCode).toBe(400);
    expect((await start({ app_name: "X", scopes: "salesos:events" })).statusCode).toBe(400);

    // leads:write needs a lead source at approval.
    const l = (await start({ app_name: "Leads box", scopes: "leads:write" })).json();
    expect((await t.app.inject({ method: "POST", url: "/api/connect/device/approve", headers: admin, payload: { user_code: l.user_code } })).statusCode).toBe(400);

    await setApi({ connectEnabled: false });
    try {
      expect((await start()).statusCode).toBe(403);
    } finally {
      await setApi({ connectEnabled: true });
    }
  });

  it("races and late changes: deny after approve, lead source switched off, collecting just after expiry", async () => {
    const a = (await start()).json();
    await t.app.inject({ method: "POST", url: "/api/connect/device/approve", headers: admin, payload: { user_code: a.user_code } });
    // A deny that lost the race says so instead of claiming success.
    await t.db.deviceCode.updateMany({ where: { userCode: a.user_code }, data: { status: "PENDING" } });
    await t.db.deviceCode.updateMany({ where: { userCode: a.user_code }, data: { status: "APPROVED", approvedById: adminId } });
    const deny = await t.app.inject({ method: "POST", url: "/api/connect/device/deny", headers: admin, payload: { user_code: a.user_code } });
    expect(deny.statusCode).toBe(409);
    // Approved shortly before the deadline: still collectable for a few minutes.
    await t.db.deviceCode.updateMany({ where: { userCode: a.user_code }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    expect((await poll(a.device_code)).statusCode).toBe(200);

    const src = await t.db.leadSource.create({ data: { name: `Dev ${randomUUID().slice(0, 6)}`, tokenHash: randomUUID(), tokenHint: "abcd", repPool: [rep.id] } });
    const l = (await start({ app_name: "Leads box", scopes: "leads:write" })).json();
    expect((await t.app.inject({ method: "POST", url: "/api/connect/device/approve", headers: admin, payload: { user_code: l.user_code, leadSourceId: src.id } })).statusCode).toBe(200);
    await t.db.leadSource.update({ where: { id: src.id }, data: { active: false } });
    expect((await poll(l.device_code)).json().error.code).toBe("INVALID_GRANT");
  });

  it("answered codes say so; a refused collection ends the approval for good", async () => {
    const a = (await start()).json();
    await t.app.inject({ method: "POST", url: "/api/connect/device/approve", headers: admin, payload: { user_code: a.user_code } });
    const deny = await t.app.inject({ method: "POST", url: "/api/connect/device/deny", headers: admin, payload: { user_code: a.user_code } });
    expect(deny.statusCode).toBe(409);
    expect(deny.json().error).toMatch(/already answered/);

    const src = await t.db.leadSource.create({ data: { name: `Off ${randomUUID().slice(0, 6)}`, tokenHash: randomUUID(), tokenHint: "abcd", repPool: [rep.id] } });
    const l = (await start({ app_name: "Leads box", scopes: "leads:write" })).json();
    await t.app.inject({ method: "POST", url: "/api/connect/device/approve", headers: admin, payload: { user_code: l.user_code, leadSourceId: src.id } });
    await t.db.leadSource.update({ where: { id: src.id }, data: { active: false } });
    expect((await poll(l.device_code)).json().error.code).toBe("INVALID_GRANT");
    await t.db.leadSource.update({ where: { id: src.id }, data: { active: true } });
    expect((await poll(l.device_code)).json().error.code).toBe("ACCESS_DENIED");
  });

  it("docs describe the new flows and errors", async () => {
    const spec = (await t.app.inject({ method: "GET", url: "/v1/openapi.json" })).json();
    expect(spec.paths["/v1/connect/device"].post.security).toEqual([]);
    expect(spec.components.schemas.Error.properties.error.properties.code.enum).toEqual(expect.arrayContaining(["KEY_EXPIRED", "IP_NOT_ALLOWED", "AUTHORIZATION_PENDING"]));
    const docs = (await t.app.inject({ method: "GET", url: "/docs" })).body;
    expect(docs).toContain("Connect by code");
    expect(docs).toContain("allowed addresses");
  });
});
