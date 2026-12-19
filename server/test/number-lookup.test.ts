import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";
import { hashKey, numberKey } from "../src/privacy/clientNumbers.js";
import { PREFIX_LEN, invalidateNumberBuckets } from "../src/routes/numberLookup.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let admin: Record<string, string>;
beforeAll(async () => {
  t = await setupTestApp();
  const a = uniqueEmail("nladmin");
  await t.db.user.create({ data: { email: a, role: "ADMIN" } });
  admin = await t.sessionFor(a);
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const mobile = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const hashOf = (phone: string) => hashKey(numberKey(phone));
const lookup = (headers: Record<string, string>, prefixes: string[]) =>
  t.app.inject({ method: "POST", url: "/v1/device/number-lookup", headers, payload: { prefixes } });
const setData = (patch: object) => t.app.inject({ method: "PUT", url: "/api/settings/data", headers: admin, payload: patch });

describe("number lookup (phones no longer get the whole lists)", () => {
  it("answers a group with the full hashes of listed numbers in it, never more", async () => {
    const rep = await t.loginDevice(uniqueEmail("nlrep"));
    const client = mobile();
    const dnc = mobile();
    await t.db.clientNumber.create({ data: { raw: client, key: numberKey(client) } });
    await t.app.inject({ method: "POST", url: "/api/dnc", headers: admin, payload: { phone: dnc } });
    invalidateNumberBuckets();
    // A change shows in the very next lookup (the server's copy is dropped on every change).
    const late = mobile();
    await lookup(rep.headers, [hashOf(late).slice(0, PREFIX_LEN)]);
    await t.app.inject({ method: "POST", url: "/api/dnc", headers: admin, payload: { phone: late } });
    const now = await lookup(rep.headers, [hashOf(late).slice(0, PREFIX_LEN)]);
    expect(now.json().buckets[hashOf(late).slice(0, PREFIX_LEN)].dnc).toContain(hashOf(late));
    const hc = hashOf(client);
    const hd = hashOf(dnc);
    const res = await lookup(rep.headers, [hc.slice(0, PREFIX_LEN), hd.slice(0, PREFIX_LEN)]);
    expect(res.statusCode, res.body).toBe(200);
    const b = res.json().buckets;
    expect(b[hc.slice(0, PREFIX_LEN)].client).toContain(hc);
    expect(b[hd.slice(0, PREFIX_LEN)].dnc).toContain(hd);
    // Only hashes from the asked groups come back.
    for (const g of Object.values(b) as { client: string[]; dnc: string[] }[]) {
      for (const h of [...g.client, ...g.dnc]) expect([hc.slice(0, PREFIX_LEN), hd.slice(0, PREFIX_LEN)]).toContain(h.slice(0, PREFIX_LEN));
    }
    // Bad input and no sign-in.
    expect((await lookup(rep.headers, ["XYZ"])).statusCode).toBe(400);
    expect((await lookup(rep.headers, [hc])).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: "/v1/device/number-lookup", payload: { prefixes: ["00000"] } })).statusCode).toBe(401);
  });

  it("a phone can only look up so many groups a day (and the admin hears of it)", async () => {
    await setData({ numberLookupsPerDay: 100 });
    try {
      const email = uniqueEmail("nlhog");
      const rep = { ...(await t.loginDevice(email)), email };
      const groups = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(PREFIX_LEN, "0"));
      expect((await lookup(rep.headers, groups.slice(0, 100))).statusCode).toBe(200);
      // Asking again for groups already seen today is free.
      expect((await lookup(rep.headers, groups.slice(0, 50))).statusCode).toBe(200);
      const over = await lookup(rep.headers, groups.slice(100));
      expect(over.statusCode).toBe(429);
      // Signing in again (a new phone for the same person) doesn't give a fresh allowance.
      const again = await t.loginDevice(rep.email ?? "");
      expect((await lookup(again.headers, groups.slice(100))).statusCode).toBe(429);
      const audits = await t.db.auditLog.findMany({ where: { action: "DNC_CHANGE" }, orderBy: { createdAt: "desc" }, take: 5 });
      expect(audits.some((a) => JSON.stringify(a.detail).includes("numberLookupLimit"))).toBe(true);
    } finally {
      await setData({ numberLookupsPerDay: 5000 });
    }
  });

  it("older apps: full lists are still served (and the phone is noted) until an admin switches them off", async () => {
    const email = uniqueEmail("nlold");
    const rep = await t.loginDevice(email);
    const deviceId = (await t.db.device.findFirstOrThrow({ where: { user: { email } } })).id;
    expect((await t.app.inject({ method: "GET", url: "/v1/dnc/hashes", headers: rep.headers })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/v1/device/client-numbers", headers: rep.headers })).statusCode).toBe(200);
    const list = await t.app.inject({ method: "GET", url: "/api/devices/full-lists", headers: admin });
    expect(list.json().items.some((d: { id: string }) => d.id === deviceId)).toBe(true);

    await setData({ fullListsForOldPhones: false });
    try {
      const off = await t.app.inject({ method: "GET", url: "/v1/dnc/hashes", headers: rep.headers });
      expect(off.statusCode).toBe(410);
      expect((await t.app.inject({ method: "GET", url: "/v1/device/client-numbers", headers: rep.headers })).statusCode).toBe(410);
      // The new way keeps working.
      expect((await lookup(rep.headers, ["00000"])).statusCode).toBe(200);
    } finally {
      await setData({ fullListsForOldPhones: true });
    }
  });
});
