import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let admin: Record<string, string>;
let rep: Record<string, string>;
beforeAll(async () => {
  t = await setupTestApp();
  const a = uniqueEmail("apiadmin");
  await t.db.user.create({ data: { email: a, role: "ADMIN" } });
  admin = await t.sessionFor(a);
  const r = uniqueEmail("apirep");
  await t.db.user.create({ data: { email: r, role: "AGENT" } });
  rep = await t.sessionFor(r);
});
afterAll(async () => {
  await t.db.setting.updateMany({ data: { api: Prisma.DbNull } });
  await t.app.close();
  await t.db.$disconnect();
});

type H = Record<string, string>;
const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, headers: H, payload?: object) =>
  t.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

async function newSource() {
  const res = await req("POST", "/api/lead-sources", admin, { name: `Api src ${randomUUID().slice(0, 8)}` });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; token: string };
}
async function newKey(body: object) {
  const res = await req("POST", "/api/api-keys", admin, body);
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { key: string; item: { id: string; prefix: string }; docsUrl: string };
}

describe("public API", () => {
  it("only admins manage keys; the key is shown once and never listed", async () => {
    expect((await req("GET", "/api/api-keys", rep)).statusCode).toBe(403);
    const src = await newSource();
    const k = await newKey({ name: "Website", scopes: ["leads:write"], leadSourceId: src.id });
    expect(k.key).toMatch(/^uic_[\w-]{8}_[\w-]{40,}$/);
    expect(k.docsUrl).toMatch(/\/docs$/);
    const list = await req("GET", "/api/api-keys", admin);
    expect(list.body).not.toContain(k.key);
    expect(list.json().items.some((i: { prefix: string }) => i.prefix === k.item.prefix)).toBe(true);
    const log = await t.db.auditLog.findFirst({ where: { action: "API_KEY_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(log).not.toBeNull();
  });

  it("leads:write needs a lead source; unknown permissions are refused", async () => {
    expect((await req("POST", "/api/api-keys", admin, { name: "x", scopes: ["leads:write"] })).statusCode).toBe(400);
    expect((await req("POST", "/api/api-keys", admin, { name: "x", scopes: ["contacts:delete"] })).statusCode).toBe(400);
  });

  it("/v1/me, /v1/leads and the one error format", async () => {
    const src = await newSource();
    const k = await newKey({ name: "Form", scopes: ["leads:write"], leadSourceId: src.id });

    const me = await req("GET", "/v1/me", bearer(k.key));
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ name: "Form", scopes: ["leads:write"], leadSource: { id: src.id } });
    expect(me.headers["x-request-id"]).toBeTruthy();

    const bad = await req("GET", "/v1/me", bearer("uic_nope_nope"));
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toMatchObject({ error: { code: "UNAUTHORIZED" }, requestId: expect.any(String) });

    const lead = await req("POST", "/v1/leads", bearer(k.key), { phone: mobile(), name: "Api Lead", externalId: randomUUID() });
    expect(lead.statusCode, lead.body).toBe(200);
    expect(lead.json()).toMatchObject({ leadId: expect.any(String), contactId: expect.any(String) });
    expect(lead.json()).not.toHaveProperty("ok");

    const noPhone = await req("POST", "/v1/leads", bearer(k.key), { name: "No phone" });
    expect(noPhone.statusCode).toBe(400);
    expect(noPhone.json().error.code).toBe("INVALID_PHONE");

    const scope = await req("GET", "/v1/reports/spend?month=2026-12", bearer(k.key));
    expect(scope.statusCode).toBe(403);
    expect(scope.json().error.code).toBe("FORBIDDEN_SCOPE");
  });

  it("older lead-source tokens keep working, on the old and the new address", async () => {
    const src = await newSource();
    const old = await req("POST", "/v1/leads/inbound", { "x-uic-lead-token": src.token }, { phone: mobile() });
    expect(old.statusCode, old.body).toBe(200);
    expect(old.json().ok).toBe(true);
    const viaNew = await req("POST", "/v1/leads", bearer(src.token), { phone: mobile() });
    expect(viaNew.statusCode, viaNew.body).toBe(200);
    // A new key works on the old address too.
    const k = await newKey({ name: "Old address", scopes: ["leads:write"], leadSourceId: src.id });
    expect((await req("POST", "/v1/leads/inbound", bearer(k.key), { phone: mobile() })).statusCode).toBe(200);
  });

  it("rotate keeps the old key for the grace period; revoke stops both; switch-off stops keys", async () => {
    const k = await newKey({ name: "Reports", scopes: ["reports:read"] });
    expect((await req("GET", "/v1/reports/spend?month=2026-12", bearer(k.key))).statusCode).toBe(200);
    expect((await req("GET", "/v1/reports/spend?month=bad", bearer(k.key))).json().error.code).toBe("INVALID_REQUEST");

    const rot = (await req("POST", `/api/api-keys/${k.item.id}/rotate`, admin, {})).json() as { key: string };
    expect(rot.key.startsWith(k.item.prefix)).toBe(true);
    expect((await req("GET", "/v1/me", bearer(rot.key))).statusCode).toBe(200);
    expect((await req("GET", "/v1/me", bearer(k.key))).statusCode).toBe(200);

    // A second rotate during the switch-over would cut the original key off early.
    expect((await req("POST", `/api/api-keys/${k.item.id}/rotate`, admin, {})).statusCode).toBe(409);
    expect((await req("PUT", "/api/settings/api", admin, { enabled: false })).statusCode).toBe(200);
    const off = await req("GET", "/v1/me", bearer(rot.key));
    expect(off.statusCode).toBe(403);
    expect(off.json().error.code).toBe("API_OFF");
    expect((await req("PUT", "/api/settings/api", admin, { enabled: true })).statusCode).toBe(200);

    expect((await req("POST", `/api/api-keys/${k.item.id}/revoke`, admin, {})).statusCode).toBe(200);
    expect((await req("GET", "/v1/me", bearer(rot.key))).statusCode).toBe(401);
    expect((await req("GET", "/v1/me", bearer(k.key))).statusCode).toBe(401);
  });

  it("per-key rate limit answers 429 with Retry-After", async () => {
    const k = await newKey({ name: "Busy", scopes: ["reports:read"], rateLimitPerMin: 10 });
    let last;
    for (let i = 0; i < 11; i++) last = await req("GET", "/v1/me", bearer(k.key));
    expect(last!.statusCode).toBe(429);
    expect(last!.json().error.code).toBe("RATE_LIMITED");
    expect(Number(last!.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("unknown /v1 addresses and older addresses keep their formats", async () => {
    const k = await newKey({ name: "Typo", scopes: ["reports:read"] });
    const nf = await req("GET", "/v1/lead", bearer(k.key));
    expect(nf.statusCode).toBe(404);
    expect(nf.json().error.code).toBe("NOT_FOUND");
    const old = await req("POST", "/v1/leads/inbound", { "x-uic-lead-token": "wrong" }, { phone: mobile() });
    expect(old.statusCode).toBe(401);
    expect(old.json().error).toBe("Bad lead token");
    // A key of the wrong kind on an older address: 401 with the old message, as before.
    expect((await req("POST", "/v1/leads/inbound", bearer(k.key), { phone: mobile() })).json().error).toBe("Bad lead token");
    expect((await req("GET", "/api/integrations/sales-os/spend?month=2026-12", bearer(k.key))).statusCode).toBe(200);
  });

  it("docs and the OpenAPI spec are public", async () => {
    const docs = await req("GET", "/docs", {});
    expect(docs.statusCode).toBe(200);
    expect(docs.headers["content-type"]).toContain("text/html");
    expect(docs.body).toContain("/v1/leads");
    const spec = (await req("GET", "/v1/openapi.json", {})).json();
    expect(spec.openapi).toBe("3.1.0");
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(["/v1/me", "/v1/leads", "/v1/reports/spend"]));
  });
});
