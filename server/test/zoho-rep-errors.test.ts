import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RepZoho } from "../src/crm/repZoho.js";
import { CrmSync } from "../src/crm/sync.js";
import { ZohoClient } from "../src/crm/zoho.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

/** Fake Zoho: searches find a Contact, writes succeed; `fail` decides per token whether a request errors. */
function fakeZoho(fail: (token: string, method: string) => Response | null) {
  const writes: string[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/oauth/v2/token") {
      const rt = new URLSearchParams(String(init?.body)).get("refresh_token")!;
      return Response.json({ access_token: rt.replace("-rt", "-tok"), expires_in: 3600 });
    }
    const method = init?.method ?? "GET";
    const token = String((init?.headers as Record<string, string> | undefined)?.["authorization"] ?? "").replace("Zoho-oauthtoken ", "");
    const bad = fail(token, method);
    if (bad) return bad;
    const path = url.pathname.replace("/crm/v8/", "");
    if (path === "users") return Response.json({ users: [], info: { more_records: false } });
    if (path === "Contacts/search") return Response.json({ data: [{ id: "c1" }] });
    if (path.endsWith("/search")) return new Response(null, { status: 204 });
    if (method !== "GET") {
      writes.push(token);
      return Response.json({ data: [{ code: "SUCCESS", status: "success", message: "ok", details: { id: `z${writes.length}` } }] });
    }
    return new Response("{}", { status: 404 });
  }) as typeof globalThis.fetch;
  const client = (rt: string) =>
    new ZohoClient({ clientId: "cid", clientSecret: "sec", refreshToken: rt, accountsUrl: "https://accounts.zoho.in", apiUrl: "https://www.zohoapis.in", fetch, sleep: async () => {} });
  return { writes, client };
}

describe("rep Zoho token errors", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  let userId: string;
  beforeAll(async () => {
    t = await setupTestApp();
    userId = (await t.db.user.create({ data: { email: uniqueEmail("zre"), name: "Rep E" } })).id;
  });
  afterAll(async () => {
    await t.app.close();
    await t.db.$disconnect();
  });

  const mkCall = async () => {
    const call = await t.db.call.create({
      data: { id: randomUUID(), userId, phoneE164: "+919822222222", direction: "OUTGOING", startedAt: new Date(), durationS: 30, status: "TRANSCRIBED", originalSha256: sha256(randomBytes(8)) },
    });
    await t.db.transcript.create({ data: { callId: call.id, text: "x", textEn: "hello", provider: "test" } });
    return call;
  };
  const setup = (fail: (token: string, method: string) => Response | null) => {
    const z = fakeZoho(fail);
    const failed: string[] = [];
    const reps = {
      clientFor: async () => z.client("rep-rt"),
      markUsed: async () => {},
      markFailed: async (id: string) => void failed.push(id),
    } as unknown as RepZoho;
    const sync = new CrmSync(t.db, z.client("shared-rt"), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, reps });
    return { z, failed, sync };
  };

  it("a shared-token failure doesn't mark the rep's own sign-in as failed", async () => {
    const { failed, sync } = setup((token) => (token === "shared-tok" ? Response.json({ code: "INVALID_TOKEN", status: "error", message: "bad" }, { status: 401 }) : null));
    expect((await sync.syncCall((await mkCall()).id)).status).toBe("ERROR");
    expect(failed).toEqual([]);
  });

  it("a rate limit on the rep's own token sends the call with the shared token instead of pausing everyone", async () => {
    const { z, failed, sync } = setup((token, method) => (token === "rep-tok" && method !== "GET" ? Response.json({ code: "TOO_MANY_REQUESTS", status: "error", message: "slow" }, { status: 429 }) : null));
    expect((await sync.syncCall((await mkCall()).id)).status).toBe("SYNCED");
    expect(z.writes.length).toBeGreaterThan(0);
    expect(z.writes.every((w) => w === "shared-tok")).toBe(true);
    expect(failed).toEqual([]);
  });
  const mkLead = () =>
    t.db.contact.create({
      data: { phoneE164: `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, ownerId: userId, leadStatus: "Contacted", tags: ["hot"], crmRecordModule: "Leads", crmRecordId: `l${randomUUID().slice(0, 6)}` },
    });

  it("a lead's status and tags go to Zoho as its owner (their own sign-in), not the shared user", async () => {
    const { z, sync } = setup(() => null);
    expect((await sync.syncContact((await mkLead()).id)).status).toBe("SYNCED");
    expect(z.writes.length).toBeGreaterThan(0);
    expect(z.writes.every((w) => w === "rep-tok")).toBe(true);
  });

  it("a lead change the owner's Zoho profile may not make goes with the shared token; their sign-in isn't marked failed", async () => {
    const { z, failed, sync } = setup((token, method) => (token === "rep-tok" && method !== "GET" ? Response.json({ code: "NO_PERMISSION", status: "error", message: "no" }, { status: 403 }) : null));
    expect((await sync.syncContact((await mkLead()).id)).status).toBe("SYNCED");
    expect(z.writes.length).toBeGreaterThan(0);
    expect(z.writes.every((w) => w === "shared-tok")).toBe(true);
    expect(failed).toEqual([]);
  });
});
