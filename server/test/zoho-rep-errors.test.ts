import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RepZoho } from "../src/crm/repZoho.js";
import { CrmSync } from "../src/crm/sync.js";
import { ZohoClient } from "../src/crm/zoho.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

/** Fake Zoho: searches find a Contact, writes succeed; `fail` decides per token whether a request errors. */
function fakeZoho(fail: (token: string, method: string) => Response | null) {
  const writes: string[] = [];
  /** Every write: who sent it, where, and what (for checking the shared-token Note). */
  const log: { token: string; path: string; body: string }[] = [];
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
      log.push({ token, path, body: String(init?.body ?? "") });
      return Response.json({ data: [{ code: "SUCCESS", status: "success", message: "ok", details: { id: `z${writes.length}` } }] });
    }
    return new Response("{}", { status: 404 });
  }) as typeof globalThis.fetch;
  const client = (rt: string) =>
    new ZohoClient({ clientId: "cid", clientSecret: "sec", refreshToken: rt, accountsUrl: "https://accounts.zoho.in", apiUrl: "https://www.zohoapis.in", fetch, sleep: async () => {} });
  return { writes, log, client };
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

  it("a rate limit on the rep's own token retries just that call later, as them: nothing goes as the shared user, nobody is paused", async () => {
    const { z, failed, sync } = setup((token, method) => (token === "rep-tok" && method !== "GET" ? Response.json({ code: "TOO_MANY_REQUESTS", status: "error", message: "slow" }, { status: 429 }) : null));
    const call = await mkCall();
    const r = await sync.syncCall(call.id);
    expect(r.status).toBe("ERROR");
    expect(r.error ?? "").not.toMatch(/paused/i);
    expect(z.writes).toEqual([]);
    expect(failed).toEqual([]);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmSyncError).toContain("Zoho as Rep E");
  });

  it("a rep who hasn't connected Zoho: their call waits (nothing as the shared user) and goes as them once they connect", async () => {
    const z = fakeZoho(() => null);
    let connected = false;
    const reps = { clientFor: async () => (connected ? z.client("rep-rt") : null), markUsed: async () => {}, markFailed: async () => {} } as unknown as RepZoho;
    const sync = new CrmSync(t.db, z.client("shared-rt"), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, reps });
    const call = await mkCall();
    expect((await sync.syncCall(call.id)).status).toBe("WAITING_ZOHO");
    const held = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(held.crmSyncError).toBe("Waiting for Rep E to connect Zoho");
    expect(held.crmAttempts).toBe(0);
    expect(z.writes).toEqual([]);
    // Out of the queue: a normal pass doesn't pick it up again, until the rep has a working sign-in. It stays queued,
    // so even days later (outside the recent windows) it is picked up once released.
    expect(await sync.claim(1000)).not.toContain(call.id);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmQueuedAt).not.toBeNull();
    await t.db.call.update({ where: { id: call.id }, data: { startedAt: new Date(Date.now() - 40 * 86_400_000) } });
    await t.db.transcript.update({ where: { callId: call.id }, data: { createdAt: new Date(Date.now() - 40 * 86_400_000) } });
    await t.db.call.updateMany({ where: { crmLockedUntil: { not: null } }, data: { crmLockedUntil: null } });
    await t.db.zohoConnection.upsert({
      where: { userId },
      create: { userId, zohoUserId: "zu2", zohoEmail: "rep2@zoho.test", refreshTokenEnc: "x", accountsUrl: "https://accounts.zoho.in", apiUrl: "https://www.zohoapis.in" },
      update: { failedAt: null },
    });
    await sync.claim(0);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmStatus).toBeNull();
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmSyncError).toBeNull();
    expect(await sync.candidates(1_000_000)).toContain(call.id);
    connected = true;
    expect((await sync.syncCall(call.id)).status).toBe("SYNCED");
    expect(z.log.find((l) => l.path === "Calls")?.body).toContain("Logged by Rep E from UIC Dialer.");
    expect(z.writes.length).toBeGreaterThan(0);
    expect(z.writes.every((w) => w === "rep-tok")).toBe(true);
    await t.db.zohoConnection.deleteMany({ where: { userId } }); // the other tests' rep isn't connected
  });

  it("a call the rep's Zoho profile may not write is saved with the shared token plus a Note on the Call saying why", async () => {
    const { z, sync } = setup((token, method) => (token === "rep-tok" && method !== "GET" ? Response.json({ code: "NO_PERMISSION", status: "error", message: "no" }, { status: 403 }) : null));
    const call = await mkCall();
    expect((await sync.syncCall(call.id)).status).toBe("SYNCED");
    expect(z.writes.every((w) => w === "shared-tok")).toBe(true);
    const note = z.log.find((l) => l.path === "Notes" && l.body.includes("why this change shows"));
    expect(note?.body).toContain("logged this call");
    expect(note?.body).toContain('logged this call: HTTP 403 NO_PERMISSION: \\"Zoho POST Calls: NO_PERMISSION no\\", at ');
    expect(note?.body).toContain('"api_name":"Calls"');
  });

  const mkLead = () =>
    t.db.contact.create({
      data: { phoneE164: `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, ownerId: userId, crmChangedById: userId, leadStatus: "Contacted", tags: ["hot"], crmRecordModule: "Leads", crmRecordId: `l${randomUUID().slice(0, 6)}` },
    });

  it("a lead's status and tags go to Zoho as its owner (their own sign-in), not the shared user", async () => {
    const { z, sync } = setup(() => null);
    expect((await sync.syncContact((await mkLead()).id)).status).toBe("SYNCED");
    expect(z.writes.length).toBeGreaterThan(0);
    expect(z.writes.every((w) => w === "rep-tok")).toBe(true);
    // A note says who changed it, from UIC Dialer.
    const note = z.log.find((l) => l.path === "Notes");
    expect(note?.body).toContain("Rep E from UIC Dialer set Lead Status to Contacted; added tag hot on ");
    expect(note?.token).toBe("rep-tok");
  });

  it("a lead change the owner's Zoho profile may not make is saved with the shared token plus a Note on the lead saying why; their sign-in isn't marked failed", async () => {
    const { z, failed, sync } = setup((token, method) => (token === "rep-tok" && method !== "GET" ? Response.json({ code: "NO_PERMISSION", status: "error", message: "no" }, { status: 403 }) : null));
    const lead = await mkLead();
    const r = await sync.syncContact(lead.id);
    expect([r.status, r.error ?? null]).toEqual(["SYNCED", null]);
    expect(z.writes.length).toBeGreaterThan(0);
    expect(z.writes.every((w) => w === "shared-tok")).toBe(true);
    expect(failed).toEqual([]);
    const note = z.log.find((l) => l.path === "Notes" && l.body.includes("why this change shows"));
    expect(note).toBeDefined();
    expect(note!.body).toContain("tried with Rep E's own Zoho sign-in, and Zoho refused it");
    // The proof: Zoho's own answer, word for word, with the time.
    expect(note!.body).toContain('set Lead Status to Contacted: HTTP 403 NO_PERMISSION: \\"Zoho PUT Leads/');
    expect(note!.body).toContain("set Lead Status to Contacted");
    expect(note!.body).toContain(lead.crmRecordId!);
  });

  it("a rate limit on the owner's own sign-in fails only that lead (retried later as them), nothing goes as the shared user", async () => {
    const { z, sync } = setup((token, method) => (token === "rep-tok" && method !== "GET" ? Response.json({ code: "TOO_MANY_REQUESTS", status: "error", message: "slow" }, { status: 429 }) : null));
    const lead = await mkLead();
    expect((await sync.syncContact(lead.id)).status).toBe("ERROR");
    expect(z.writes).toEqual([]);
    expect((await t.db.contact.findUniqueOrThrow({ where: { id: lead.id } })).crmSyncError).toContain("Zoho as Rep E");
  });


  it("an owner who hasn't connected Zoho, or no owner: the change waits (nothing written as the shared user) and goes as them once they connect", async () => {
    const z = fakeZoho(() => null);
    let connected = false;
    const reps = {
      clientFor: async () => (connected ? z.client("rep-rt") : null),
      markUsed: async () => {},
      markFailed: async () => {},
    } as unknown as RepZoho;
    const sync = new CrmSync(t.db, z.client("shared-rt"), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, reps });
    const lead = await mkLead();
    expect((await sync.syncContact(lead.id)).status).toBe("WAITING_ZOHO");
    const held = await t.db.contact.findUniqueOrThrow({ where: { id: lead.id } });
    expect(held.crmSyncError).toBe("Waiting for Rep E to connect Zoho");
    // Out of the queue: a normal pass doesn't pick it up again.
    expect(await sync.claimContacts(1000)).not.toContain(lead.id);
    expect(z.writes).toEqual([]);
    // The banner tells them.
    const me = await t.sessionFor((await t.db.user.findUniqueOrThrow({ where: { id: userId } })).email);
    t.deps.repZoho ??= reps;
    const st = (await t.app.inject({ method: "GET", url: "/api/me/zoho", headers: me })).json();
    expect(st.available).toBe(true);
    expect(st.waiting).toBeGreaterThanOrEqual(1);
    // No owner: waits too.
    const orphan = await t.db.contact.create({ data: { phoneE164: `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, leadStatus: "Contacted", crmRecordModule: "Leads", crmRecordId: "lx1" } });
    expect((await sync.syncContact(orphan.id)).status).toBe("WAITING_ZOHO");
    expect((await t.db.contact.findUniqueOrThrow({ where: { id: orphan.id } })).crmSyncError).toContain("a rep to own this lead");
    // They connect: released at once and written as them.
    connected = true;
    const { RepZoho: RealRepZoho } = await import("../src/crm/repZoho.js");
    await RealRepZoho.prototype.releaseWaiting.call({ db: t.db }, userId);
    expect((await t.db.contact.findUniqueOrThrow({ where: { id: lead.id } })).crmStatus).toBeNull();
    expect((await sync.syncContact(lead.id)).status).toBe("SYNCED");
    expect(z.writes.length).toBeGreaterThan(0);
    expect(z.writes.every((w) => w === "rep-tok")).toBe(true);
  });
  it("a held follow-up goes to Zoho as the owner once the lead's owner has a working sign-in (e.g. moved to a connected rep)", async () => {
    const z = fakeZoho(() => null);
    const reps = { clientFor: async () => z.client("rep-rt"), markUsed: async () => {}, markFailed: async () => {} } as unknown as RepZoho;
    const sync = new CrmSync(t.db, z.client("shared-rt"), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, reps });
    const next = new Date(Date.now() + 2 * 86_400_000);
    const lead = await t.db.contact.create({
      data: {
        phoneE164: `+9196${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, ownerId: userId, crmRecordModule: "Leads", crmRecordId: "lf1",
        nextFollowUpAt: next, crmFollowUpAt: next, crmFollowUpError: "Waiting for Someone to connect Zoho",
      },
    });
    // Not connected yet: stays held.
    await sync.followUpTick(500);
    expect((await t.db.contact.findUniqueOrThrow({ where: { id: lead.id } })).crmFollowUpCallId).toBeNull();
    await t.db.zohoConnection.upsert({
      where: { userId },
      create: { userId, zohoUserId: "zu1", zohoEmail: "rep@zoho.test", refreshTokenEnc: "x", accountsUrl: "https://accounts.zoho.in", apiUrl: "https://www.zohoapis.in" },
      update: { failedAt: null },
    });
    await sync.followUpTick(500);
    const after = await t.db.contact.findUniqueOrThrow({ where: { id: lead.id } });
    expect(after.crmFollowUpError).toBeNull();
    expect(after.crmFollowUpCallId).not.toBeNull();
    expect(z.writes.every((w) => w === "rep-tok")).toBe(true);
  });
});
