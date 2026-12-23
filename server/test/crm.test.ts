import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CRM_ALERT_KEY, CRM_MAX_ATTEMPTS, CrmGlobalError, CrmLoop, CrmSync, NOTE_MAX_CHARS, crmStats, noteContent, zohoDateTime, zohoDuration } from "../src/crm/sync.js";
import { REFRESH_FAIL_CACHE_MS, ZohoClient } from "../src/crm/zoho.js";
import { addActivity } from "../src/activity/service.js";
import type { Deps } from "../src/context.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

/** Fake Zoho: routes by "METHOD path" (path without /crm/v8/ and query), records every request. */
function fakeZoho() {
  const f = {
    calls: [] as { method: string; url: string; body: any }[],
    tokenRefreshes: 0,
    contacts: [] as any[],
    leads: [] as any[],
    users: [{ id: "zu-1", email: "rep@usaindiacfo.com" }] as any[],
    nextId: 100,
    /** Queued status overrides: the next request gets this status. */
    failNext: [] as { status: number; retryAfter?: string }[],
    deleted: new Set<string>(),
    /** Per-record error for the next write to a path ending like this (e.g. "/Calls"). */
    recordError: null as { path: string; code: string; apiName: string } | null,
    /** Token endpoint answers 200 { error } (bad refresh token). */
    tokenError: null as string | null,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init?.body;
      f.calls.push({ method, url, body });
      const fail = f.failNext.shift();
      if (fail) return new Response("{}", { status: fail.status, headers: fail.retryAfter ? { "retry-after": fail.retryAfter } : {} });
      if (url.includes("/oauth/v2/token")) {
        f.tokenRefreshes++;
        if (f.tokenError) return Response.json({ error: f.tokenError });
        return Response.json({ access_token: `tok-${f.tokenRefreshes}`, expires_in: 3600, api_domain: "https://www.zohoapis.in" });
      }
      const path = new URL(url).pathname.replace("/crm/v8/", "");
      if (path === "Contacts/search") return f.contacts.length ? Response.json({ data: f.contacts }) : new Response(null, { status: 204 });
      if (path === "Leads/search") return f.leads.length ? Response.json({ data: f.leads }) : new Response(null, { status: 204 });
      if (path === "users") return Response.json({ users: f.users, info: { more_records: false } });
      if (method !== "GET" && f.recordError && new URL(url).pathname.startsWith(`/crm/v8${f.recordError.path}`)) {
        const e = f.recordError;
        f.recordError = null;
        return Response.json({ data: [{ code: e.code, status: "error", message: "bad", details: { api_name: e.apiName } }] }, { status: 400 });
      }
      const ok = (id: string) => Response.json({ data: [{ code: "SUCCESS", status: "success", message: "ok", details: { id } }] });
      if (method === "POST") return ok(`z${f.nextId++}`);
      if (method === "PUT") {
        const id = path.split("/")[1]!;
        if (f.deleted.has(id)) return Response.json({ data: [{ code: "INVALID_DATA", status: "error", message: "the related id given seems to be invalid", details: { api_name: "id" } }] }, { status: 400 });
        return ok(id);
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
    writes: (path: string) => f.calls.filter((c) => c.method !== "GET" && new URL(c.url).pathname.endsWith(path)),
  };
  return f;
}

const client = (f: ReturnType<typeof fakeZoho>, now?: () => number) =>
  new ZohoClient({
    clientId: "cid",
    clientSecret: "secret",
    refreshToken: "rt",
    accountsUrl: "https://accounts.zoho.in",
    apiUrl: "https://www.zohoapis.in",
    fetch: f.fetch,
    sleep: async () => {},
    now,
  });

describe("ZohoClient", () => {
  it("caches the access token and refreshes it before expiry", async () => {
    const f = fakeZoho();
    let now = 0;
    const c = client(f, () => now);
    await c.searchByPhone("Leads", "9876543210");
    await c.searchByPhone("Leads", "9876543210");
    expect(f.tokenRefreshes).toBe(1);
    expect(f.calls[0]!.body).toContain("grant_type=refresh_token");
    now = 56 * 60_000; // inside the 5-minute margin
    await c.searchByPhone("Leads", "9876543210");
    expect(f.tokenRefreshes).toBe(2);
    const auth = (f.calls.at(-1) as any).url;
    expect(auth).toContain("/crm/v8/Leads/search?phone=9876543210");
  });

  it("treats 204 from search as not found", async () => {
    const f = fakeZoho();
    expect(await client(f).searchByPhone("Contacts", "9876543210")).toEqual([]);
  });

  it("retries 429 and 5xx, then succeeds", async () => {
    const f = fakeZoho();
    const c = client(f);
    await c.accessToken();
    f.failNext.push({ status: 429, retryAfter: "2" }, { status: 503 });
    f.contacts = [{ id: "c1" }];
    expect(await c.searchByPhone("Contacts", "9876543210")).toHaveLength(1);
    expect(f.calls.filter((x) => x.url.includes("Contacts/search"))).toHaveLength(3);
  });

  it("gives up after 4 tries", async () => {
    const f = fakeZoho();
    const c = client(f);
    await c.accessToken();
    f.failNext.push({ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 });
    await expect(c.searchByPhone("Contacts", "1")).rejects.toThrow(/500/);
  });

  it("re-refreshes once on 401", async () => {
    const f = fakeZoho();
    const c = client(f);
    await c.accessToken();
    f.failNext.push({ status: 401 });
    await c.searchByPhone("Leads", "9876543210");
    expect(f.tokenRefreshes).toBe(2);
  });
});

describe("formatting", () => {
  it("formats IST start time and mm:ss duration", () => {
    expect(zohoDateTime(new Date("2026-11-14T04:35:00Z"))).toBe("2026-11-14T10:05:00+05:30");
    expect(zohoDuration(125, false)).toBe("02:05");
    expect(zohoDuration(0, false)).toBe("00:01");
    expect(zohoDuration(null, true)).toBe("00:00");
  });
  it("truncates long notes", () => {
    const n = noteContent({ summary: "s", actionItems: ["a"], text: "x".repeat(50_000), textEn: null }, "http://l");
    expect(n.length).toBe(NOTE_MAX_CHARS);
    expect(n).toMatch(/^Summary:\ns\n\nAction items:\n- a\n\nRecording: http:\/\/l/);
  });
});

describe("CrmSync", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  let userId: string;
  let f: ReturnType<typeof fakeZoho>;
  let sync: CrmSync;
  const repEmail = uniqueEmail("rep");

  beforeAll(async () => {
    t = await setupTestApp();
    userId = (await t.db.user.create({ data: { email: repEmail, name: "Rep One" } })).id;
  });
  afterAll(async () => {
    await t.app.close();
    await t.db.$disconnect();
  });
  beforeEach(() => {
    f = fakeZoho();
    f.users = [{ id: "zu-rep", email: repEmail.toUpperCase() }];
    sync = new CrmSync(t.db, client(f), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false });
  });

  async function newCall(opts: { phone?: string; summary?: string } = {}) {
    const call = await t.db.call.create({
      data: {
        id: randomUUID(),
        userId,
        phoneE164: opts.phone ?? "+919876543210",
        direction: "OUTGOING",
        startedAt: new Date(),
        durationS: 95,
        originalSha256: sha256(randomBytes(8)),
        status: "TRANSCRIBED",
      },
    });
    await t.db.transcript.create({ data: { callId: call.id, text: "namaste", textEn: "hello", provider: "test", summary: opts.summary ?? null } });
    return call;
  }

  it("prefers a Contact over a Lead, newest first, and maps the owner by email", async () => {
    f.leads = [{ id: "lead1" }];
    f.contacts = [
      { id: "old", Modified_Time: "2025-01-01T00:00:00+05:30" },
      { id: "new", Modified_Time: "2026-01-01T00:00:00+05:30" },
    ];
    const call = await newCall({ summary: "Asked for a quote" });
    expect((await sync.syncCall(call.id)).status).toBe("SYNCED");
    const [callPost] = f.writes("/Calls");
    const rec = callPost!.body.data[0];
    expect(rec).toMatchObject({ Who_Id: { id: "new" }, Call_Type: "Outbound", Call_Duration: "01:35", Owner: { id: "zu-rep" } });
    expect(rec.Description).toContain(`https://rec.example.com/calls/${call.id}`);
    expect(rec.Description).toContain("Asked for a quote");
    expect(f.calls.some((c) => c.url.includes("Contacts/search?phone=9876543210"))).toBe(true);
    const [notePost] = f.writes("/Notes");
    expect(notePost!.body.data[0].Parent_Id).toEqual({ module: { api_name: "Contacts" }, id: "new" });
    expect(notePost!.body.data[0].Note_Content).toContain("hello");
    const row = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(row).toMatchObject({ crmStatus: "SYNCED", crmRecordModule: "Contacts", crmRecordId: "new", crmAttempts: 0 });
    expect(row.crmCallId).toBeTruthy();
    expect(row.crmNoteId).toBeTruthy();
  });

  it("links Leads through What_Id + $se_module and falls back to the default owner", async () => {
    f.users = [];
    f.leads = [{ id: "lead9" }];
    const call = await newCall();
    await sync.syncCall(call.id);
    const rec = f.writes("/Calls")[0]!.body.data[0];
    expect(rec).toMatchObject({ What_Id: { id: "lead9" }, $se_module: "Leads" });
    expect(rec.Owner).toBeUndefined();
  });

  it("puts the outcome label in Subject and Description; a late outcome re-queues a SYNCED call", async () => {
    f.contacts = [{ id: "c-out" }];
    const phone = `+9198${String(Date.now()).slice(-8)}`;
    const call = await newCall({ phone, summary: "Asked for a demo" });
    expect((await sync.syncCall(call.id)).status).toBe("SYNCED");
    expect(f.writes("/Calls")[0]!.body.data[0].Subject).toBe("Outbound call by Rep One");
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmQueuedAt).toBeNull();

    // The rep saves a custom outcome after the call was already in Zoho.
    const def = await t.db.outcomeDef.create({ data: { label: "Demo booked", color: "#123456", baseOutcome: "INTERESTED", rule: "NONE" } });
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: userId } });
    const deps = { db: t.db, config: t.config } as unknown as Deps;
    const a = await addActivity(deps, userId, contact.id, { type: "CALL", outcomeId: def.id, note: "Thursday 3 pm", occurredAt: call.startedAt });
    expect(a.callId).toBe(call.id);
    const queued = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(queued.crmQueuedAt).not.toBeNull();
    expect(queued.crmAttempts).toBe(0);

    expect((await sync.syncCall(call.id)).status).toBe("SYNCED");
    const put = f.calls.filter((c) => c.method === "PUT" && c.url.includes("/Calls/")).at(-1)!;
    const rec = put.body.data[0];
    expect(rec.Subject).toBe("Outbound call by Rep One – Demo booked");
    // First paragraph: who logged it, from UIC Dialer; then the outcome.
    expect(rec.Description).toMatch(/^Logged by .+ from UIC Dialer\.\n\n/);
    expect(rec.Description.split("\n\n").slice(1).join("\n\n").startsWith("Outcome: Demo booked\nNote: Thursday 3 pm\n\nAsked for a demo")).toBe(true);
    expect(rec.Call_Result).toBe("Interested"); // custom outcome mapped by its base outcome
  });

  it("an outcome logged while the first sync is running re-queues the call", async () => {
    f.contacts = [{ id: "c-race" }];
    const phone = `+9197${String(Date.now()).slice(-8)}`;
    const call = await newCall({ phone, summary: "Asked for pricing" });
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: userId } });
    const deps = { db: t.db, config: t.config } as unknown as Deps;
    // The rep saves the outcome while the sync is talking to Zoho (after it read the call's activities).
    const inner = f.fetch;
    let logged = false;
    f.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (!logged && init?.method === "POST" && String(input).includes("/Calls")) {
        logged = true;
        await addActivity(deps, userId, contact.id, { type: "CALL", outcome: "INTERESTED", occurredAt: call.startedAt });
      }
      return inner(input, init);
    }) as typeof fetch;
    const racing = new CrmSync(t.db, client(f), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false });
    expect((await racing.syncCall(call.id)).status).toBe("SYNCED");
    expect(logged).toBe(true);
    // Still queued, so the next sync sends the outcome.
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmQueuedAt).not.toBeNull();
    expect((await racing.syncCall(call.id)).status).toBe("SYNCED");
    const put = f.calls.filter((c) => c.method === "PUT" && c.url.includes("/Calls/")).at(-1)!;
    expect(put.body.data[0].Subject).toBe("Outbound call by Rep One – Interested");
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmQueuedAt).toBeNull();
  });

  it("updates instead of duplicating on resync", async () => {
    f.contacts = [{ id: "c1" }];
    const call = await newCall();
    await sync.syncCall(call.id);
    const first = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    await t.db.transcript.update({ where: { callId: call.id }, data: { textEn: "hello again" } });
    expect((await sync.resync(call.id)).status).toBe("SYNCED");
    expect(f.calls.filter((c) => c.method === "POST" && !c.url.includes("oauth") && !c.url.includes("/actions/"))).toHaveLength(2); // one Call + one Note, ever
    // Tagged "UIC Dialer" once, when the Call is first logged: the filter for every call type in Zoho.
    const tags = f.calls.filter((c) => c.url.includes("/actions/add_tags"));
    expect(tags.map((c) => [new URL(c.url).pathname, c.body])).toEqual([[`/crm/v8/Calls/${first.crmCallId}/actions/add_tags`, { tags: [{ name: "UIC Dialer" }] }]]);
    const puts = f.calls.filter((c) => c.method === "PUT");
    expect(puts.map((p) => new URL(p.url).pathname)).toEqual([`/crm/v8/Calls/${first.crmCallId}`, `/crm/v8/Notes/${first.crmNoteId}`]);
    expect(puts[1]!.body.data[0].Note_Content).toContain("hello again");
    expect(puts[1]!.body.data[0].Parent_Id).toBeUndefined();
    // The same record is reused without searching again (the one Calls search is the first write's Zoho-app check).
    expect(f.calls.filter((c) => c.url.includes("/search") && !c.url.includes("/Calls/search")).length).toBe(1);
    expect(f.calls.filter((c) => c.url.includes("/Calls/search")).length).toBeLessThanOrEqual(1);
  });

  it("recreates a Call deleted in Zoho", async () => {
    f.contacts = [{ id: "c1" }];
    const call = await newCall();
    await sync.syncCall(call.id);
    const first = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    f.deleted.add(first.crmCallId!);
    await sync.resync(call.id);
    const after = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(after.crmCallId).not.toBe(first.crmCallId);
  });

  it("whoIs (caller card): the Zoho Contact / Lead as name, company, owner, lead status; cached; a Zoho failure is not", async () => {
    f.contacts = [{ id: "c-who", Full_Name: "Asha Rao", Account_Name: { name: "Rao Exports" }, Owner: { name: "Kan Singh Rawat" } }];
    expect(await sync.whoIs("+919812345678")).toEqual({ name: "Asha Rao", company: "Rao Exports", ownerName: "Kan Singh Rawat", leadStatus: null });
    const searches = () => f.calls.filter((c) => c.url.includes("/search")).length;
    const n = searches();
    expect(await sync.whoIs("+919812345678")).toMatchObject({ name: "Asha Rao" });
    expect(searches()).toBe(n); // from the cache
    f.contacts = [];
    f.leads = [{ id: "l-who", First_Name: "Ravi", Last_Name: "K", Company: "RK", Lead_Status: "Contacted", Owner: { name: "Madhu" } }];
    expect(await sync.whoIs("+919800000001")).toEqual({ name: "Ravi K", company: "RK", ownerName: "Madhu", leadStatus: "Contacted" });
    // Zoho down: null, and the next ring asks again.
    f.failNext = Array.from({ length: 8 }, () => ({ status: 500 }));
    expect(await sync.whoIs("+919800000002")).toBeNull();
    f.failNext = [];
    expect(await sync.whoIs("+919800000002")).toMatchObject({ name: "Ravi K" });
  });

  it("marks unmatched numbers NO_MATCH, or creates a Lead when enabled", async () => {
    const call = await newCall({ phone: "+919811111111" });
    expect((await sync.syncCall(call.id)).status).toBe("NO_MATCH");
    expect(f.calls.filter((c) => c.method !== "GET" && !c.url.includes("oauth"))).toHaveLength(0);

    const creating = new CrmSync(t.db, client(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: true });
    expect((await creating.resync(call.id)).status).toBe("SYNCED");
    const lead = f.writes("/Leads")[0]!.body.data[0];
    expect(lead).toMatchObject({ Phone: "+919811111111", Lead_Source: "UIC Dialer" });
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmRecordModule).toBe("Leads");
  });

  it("logs dialer calls without a recording, creates a Lead for unknown numbers, and adds the Note when a transcript lands", async () => {
    const mk = (data: { via?: "APP" | "LAPTOP" | null; status: "NO_RECORDING" | "UPLOADED"; minsAgo?: number; durationS?: number }) =>
      t.db.call.create({
        data: {
          id: randomUUID(), userId, phoneE164: "+919822222222", direction: "OUTGOING",
          startedAt: new Date(Date.now() - (data.minsAgo ?? 1) * 60_000), durationS: data.durationS ?? 0,
          status: data.status, via: data.via ?? null, originalSha256: sha256(randomBytes(8)),
        },
      });
    const dialed = await mk({ via: "APP", status: "NO_RECORDING" });
    const native = await mk({ status: "NO_RECORDING" });
    const waiting = await mk({ via: "LAPTOP", status: "UPLOADED", minsAgo: 10, durationS: 40 });
    const stale = await mk({ via: "LAPTOP", status: "UPLOADED", minsAgo: 180, durationS: 40 });
    const old = await mk({ via: "APP", status: "NO_RECORDING", minsAgo: 20 * 24 * 60 });
    const tooOld = await mk({ via: "APP", status: "NO_RECORDING", minsAgo: 40 * 24 * 60 });
    const ready = await sync.candidates(1_000_000);
    expect(ready).toContain(dialed.id);
    expect(ready).toContain(stale.id);
    expect(ready).not.toContain(native.id);
    expect(ready).not.toContain(waiting.id);
    expect(ready).toContain(old.id);
    expect(ready).not.toContain(tooOld.id);

    // Lead creation for unknown numbers is off by default, even for dialer calls.
    expect((await sync.syncCall(dialed.id)).status).toBe("NO_MATCH");
    expect(f.writes("/Leads")).toHaveLength(0);
    await t.db.call.update({ where: { id: dialed.id }, data: { crmStatus: null, crmSyncedAt: null, crmQueuedAt: new Date() } });
    sync = new CrmSync(t.db, client(f), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: true });
    expect((await sync.syncCall(dialed.id)).status).toBe("SYNCED");
    expect(f.writes("/Leads")[0]!.body.data[0]).toMatchObject({ Phone: "+919822222222", Lead_Source: "UIC Dialer" });
    expect(f.writes("/Calls")[0]!.body.data[0].Subject).toContain("(not answered)");
    expect(f.writes("/Notes")).toHaveLength(0);

    // The recording arrives and is transcribed later: the same Zoho Call gets updated plus a Note.
    await t.db.call.update({ where: { id: dialed.id }, data: { status: "TRANSCRIBED", durationS: 60 } });
    await t.db.transcript.create({ data: { callId: dialed.id, text: "x", textEn: "later", provider: "test" } });
    expect(await sync.candidates(1_000_000)).toContain(dialed.id);
    expect((await sync.syncCall(dialed.id)).status).toBe("SYNCED");
    expect(f.writes("/Leads")).toHaveLength(1);
    expect(f.writes("/Notes")).toHaveLength(1);
    // Don't leave ready calls behind for later tests in this file.
    await t.db.call.deleteMany({ where: { id: { in: [dialed.id, native.id, waiting.id, stale.id, old.id, tooOld.id] } } });
  });

  it("a call uploaded as a phone-dialer call but logged from the UIC dialer goes to Zoho, and becomes a UIC call", async () => {
    const phone = `+9196${String(Date.now()).slice(-8)}`;
    const mk = (minsAgo: number) =>
      t.db.call.create({
        data: {
          id: randomUUID(), userId, phoneE164: phone, direction: "OUTGOING", startedAt: new Date(Date.now() - minsAgo * 60_000),
          durationS: 50, status: "UPLOADED", via: "PHONE_DIALER", originalSha256: sha256(randomBytes(8)),
        },
      });
    const logged = await mk(120);
    const plain = await mk(240); // a real phone-dialer call: still waits for its transcript
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: userId } });
    const deps = { db: t.db, config: t.config } as unknown as Deps;
    const a = await addActivity(deps, userId, contact.id, { type: "CALL", outcome: "INTERESTED", via: "APP", occurredAt: logged.startedAt });
    expect(a.callId).toBe(logged.id);
    expect((await t.db.call.findUniqueOrThrow({ where: { id: logged.id } })).via).toBe("APP");
    expect((await t.db.call.findUniqueOrThrow({ where: { id: plain.id } })).via).toBe("PHONE_DIALER");
    // Calls already stored as phone-dialer calls (before this fix) are picked up through their dialer activity.
    await t.db.call.update({ where: { id: logged.id }, data: { via: "PHONE_DIALER" } });
    const ready = await sync.candidates(1_000_000);
    expect(ready).toContain(logged.id);
    expect(ready).not.toContain(plain.id);
    await t.db.activity.deleteMany({ where: { contactId: contact.id } });
    await t.db.call.deleteMany({ where: { id: { in: [logged.id, plain.id] } } });
  });

  it("never sends Call_Type when updating a Call (Zoho: 'Call type cannot be modified')", async () => {
    f.contacts = [{ id: "c-type" }];
    const call = await newCall();
    await sync.syncCall(call.id);
    expect(f.writes("/Calls")[0]!.body.data[0].Call_Type).toBe("Outbound");
    await t.db.call.update({ where: { id: call.id }, data: { direction: "INCOMING" } });
    expect((await sync.resync(call.id)).status).toBe("SYNCED");
    const put = f.calls.filter((c) => c.method === "PUT" && c.url.includes("/Calls/")).at(-1)!;
    expect(put.body.data[0].Call_Type).toBeUndefined();
    expect(put.body.data[0].Subject).toContain("Inbound");
  });

  it("sends recent missed calls to Zoho as Missed (never creating a Lead), unless switched off", async () => {
    const mk = (phone: string, minsAgo = 1) =>
      t.db.call.create({
        data: {
          id: randomUUID(), userId, phoneE164: phone, direction: "MISSED", startedAt: new Date(Date.now() - minsAgo * 60_000),
          durationS: 0, status: "NO_RECORDING", originalSha256: sha256(randomBytes(8)),
        },
      });
    const known = await mk("+919833333333", 20);
    const unknown = await mk("+919844444444", 20);
    const old = await mk("+919855555555", 3 * 24 * 60);
    // Just missed: waits the settle time, so the Zoho CRM app's own copy is there to fill in.
    const fresh = await mk("+919877777777", 2);
    sync = new CrmSync(t.db, client(f), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: true });
    const ready = await sync.candidates(1_000_000);
    expect(ready).toEqual(expect.arrayContaining([known.id, unknown.id]));
    expect(ready).not.toContain(old.id);
    expect(ready).not.toContain(fresh.id);

    f.leads = [{ id: "lead-m" }];
    expect((await sync.syncCall(known.id)).status).toBe("SYNCED");
    const rec = f.writes("/Calls")[0]!.body.data[0];
    expect(rec).toMatchObject({ Subject: "Missed call by Rep One", Call_Type: "Missed", Call_Duration: "00:00", What_Id: { id: "lead-m" } });
    expect(rec.Outgoing_Call_Status).toBeUndefined();
    expect(rec.Voice_Recording__s).toBeUndefined();
    expect(rec.Description).toMatch(new RegExp(`^Logged by .+ from UIC Dialer\\.\\n\\nCall details: https://rec\\.example\\.com/calls/${known.id}$`));

    // Not in Zoho: skipped even with "create a Lead for unknown numbers" on.
    f.leads = [];
    expect((await sync.syncCall(unknown.id)).status).toBe("NO_MATCH");
    expect(f.writes("/Leads")).toHaveLength(0);

    const again = await mk("+919866666666", 20);
    const off = new CrmSync(t.db, client(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false, syncMissedCalls: false });
    expect(await off.candidates(1_000_000)).not.toContain(again.id);
    await t.db.call.deleteMany({ where: { id: { in: [known.id, unknown.id, old.id, again.id, fresh.id] } } });
  });

  it("stores errors with backoff and retries later", async () => {
    f.contacts = [{ id: "c1" }];
    const call = await newCall();
    f.recordError = { path: "/Calls", code: "INVALID_DATA", apiName: "Call_Duration" }; // a per-call problem
    expect((await sync.syncCall(call.id)).status).toBe("ERROR");
    const row = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(row.crmStatus).toBe("ERROR");
    expect(row.crmAttempts).toBe(1);
    expect(row.crmNextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await sync.candidates(1_000_000)).not.toContain(call.id);
    await t.db.call.update({ where: { id: call.id }, data: { crmNextAttemptAt: new Date(Date.now() - 1000) } });
    expect(await sync.candidates(1_000_000)).toContain(call.id);
    expect((await sync.syncCall(call.id)).status).toBe("SYNCED");
  });

  it("waits for open translate/summary jobs and for the summary when summaries are on", async () => {
    const call = await newCall();
    const job = await t.db.job.create({ data: { callId: call.id, kind: "translate", status: "QUEUED" } });
    expect(await sync.candidates(1_000_000)).not.toContain(call.id);
    await t.db.job.update({ where: { id: job.id }, data: { status: "DONE" } });
    expect(await sync.candidates(1_000_000)).toContain(call.id);

    const waiting = new CrmSync(t.db, client(f), { publicUrl: "https://x", summarizeEnabled: true, createUnknownLeads: false });
    expect(await waiting.candidates(1_000_000)).not.toContain(call.id);
    await t.db.transcript.update({ where: { callId: call.id }, data: { summary: "done" } });
    expect(await waiting.candidates(1_000_000)).toContain(call.id);
    // Parked on budget: a transcribed call still waits for it.
    await t.db.job.update({ where: { id: job.id }, data: { status: "WAITING_BUDGET" } });
    expect(await sync.candidates(1_000_000)).not.toContain(call.id);
    await t.db.call.delete({ where: { id: call.id } });
  });

  it("a dialer call whose transcription waits for budget still goes to Zoho (with its recording link); a queued one waits", async () => {
    const call = await t.db.call.create({
      data: {
        id: randomUUID(), userId, phoneE164: "+919833300011", direction: "OUTGOING", startedAt: new Date(Date.now() - 30 * 60_000),
        durationS: 60, status: "UPLOADED", via: "APP", originalSha256: sha256(randomBytes(8)), filePath: `rec/${randomUUID()}.m4a`,
      },
    });
    const job = await t.db.job.create({ data: { callId: call.id, kind: "transcribe", status: "WAITING_BUDGET" } });
    expect(await sync.candidates(1_000_000)).toContain(call.id);
    await t.db.job.update({ where: { id: job.id }, data: { status: "QUEUED" } });
    expect(await sync.candidates(1_000_000)).not.toContain(call.id);
    await t.db.call.delete({ where: { id: call.id } });
  });

  it("re-syncs when the transcript changes after a sync", async () => {
    f.contacts = [{ id: "c1" }];
    const call = await newCall();
    await sync.syncCall(call.id);
    expect(await sync.candidates(1_000_000)).not.toContain(call.id);
    await new Promise((r) => setTimeout(r, 5));
    await t.db.transcript.update({ where: { callId: call.id }, data: { textEn: "re-transcribed" } });
    expect(await sync.candidates(1_000_000)).toContain(call.id);
    // A summary someone tapped for later (AI on click; saved with updateMany) re-sends the call too.
    await sync.syncCall(call.id);
    expect(await sync.candidates(1_000_000)).not.toContain(call.id);
    await new Promise((r) => setTimeout(r, 5));
    await t.db.transcript.updateMany({ where: { callId: call.id }, data: { summary: "Tapped summary." } });
    expect(await sync.candidates(1_000_000)).toContain(call.id);
  });

  it("admin routes: stats, resync and backfill (audited)", async () => {
    const admin = uniqueEmail("crmadmin");
    await t.db.user.create({ data: { email: admin, role: "ADMIN" } });
    const s = await t.sessionFor(admin);
    // The test app has no Zoho configured.
    const stats = await t.app.inject({ method: "GET", url: "/api/crm", headers: s });
    expect(stats.json()).toMatchObject({ enabled: false });
    const call = await newCall();
    const res = await t.app.inject({ method: "POST", url: `/api/admin/crm/resync/${call.id}`, headers: s, payload: {} });
    expect(res.statusCode).toBe(409);
    const detail = await t.app.inject({ method: "GET", url: `/api/calls/${call.id}`, headers: s });
    expect(detail.json().crm).toMatchObject({ enabled: false, status: null });
    expect(detail.json().crmCallId).toBeUndefined();
  });

  it("backfill queues unsynced calls from the last 30 days", async () => {
    const call = await newCall();
    await t.db.transcript.update({ where: { callId: call.id }, data: { updatedAt: new Date(Date.now() - 10 * 86400_000) } });
    await t.db.call.update({ where: { id: call.id }, data: { startedAt: new Date(Date.now() - 10 * 86400_000) } });
    expect(await sync.candidates(1_000_000)).not.toContain(call.id);
    expect(await sync.queueBackfill()).toBeGreaterThan(0);
    expect(await sync.candidates(1_000_000)).toContain(call.id);
  });

  it("creates only one Lead when the Call fails after the Lead was created", async () => {
    const creating = new CrmSync(t.db, client(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: true });
    const call = await newCall({ phone: "+919822222222" });
    f.recordError = { path: "/Calls", code: "INVALID_DATA", apiName: "Call_Duration" };
    expect((await creating.syncCall(call.id)).status).toBe("ERROR");
    const mid = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(mid).toMatchObject({ crmRecordModule: "Leads", crmCallId: null });
    expect(mid.crmRecordId).toBeTruthy();
    expect((await creating.resync(call.id)).status).toBe("SYNCED");
    expect(f.writes("/Leads")).toHaveLength(1);
    expect(f.writes("/Calls")[1]!.body.data[0].What_Id).toEqual({ id: mid.crmRecordId });
  });

  it("does not recreate on update errors other than not-found", async () => {
    f.contacts = [{ id: "c1" }];
    const call = await newCall();
    await sync.syncCall(call.id);
    const first = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    f.recordError = { path: `/Calls/${first.crmCallId}`, code: "INVALID_DATA", apiName: "Call_Start_Time" };
    expect((await sync.resync(call.id)).status).toBe("ERROR");
    const after = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(after.crmCallId).toBe(first.crmCallId);
    expect(f.writes("/Calls").filter((c) => c.method === "POST")).toHaveLength(1);
  });

  describe("global failures", () => {
    beforeEach(async () => {
      // Other tests leave ready calls behind; park them so ticks only see this block's calls.
      await t.db.call.updateMany({ data: { crmQueuedAt: null, crmStatus: "SYNCED", crmSyncedAt: new Date(Date.now() + 86400_000) } });
      await t.db.alertState.deleteMany({ where: { key: CRM_ALERT_KEY } });
    });

    it("caches a failed token refresh for a few minutes", async () => {
      let now = 1_000_000;
      const c = client(f, () => now);
      f.tokenError = "invalid_code";
      await expect(c.accessToken()).rejects.toThrow(/invalid_code/);
      await expect(c.accessToken()).rejects.toThrow(/invalid_code/);
      expect(f.tokenRefreshes).toBe(1);
      now += REFRESH_FAIL_CACHE_MS + 1;
      f.tokenError = null;
      await c.accessToken();
      expect(f.tokenRefreshes).toBe(2);
    });

    it("aborts the tick without using up per-call attempts, backs off, alerts once, then resolves", async () => {
      f.contacts = [{ id: "c1" }];
      const a = await newCall();
      const b = await newCall();
      f.tokenError = "invalid_code";
      let now = new Date();
      const sent: string[] = [];
      const loop = new CrmLoop(sync, { db: t.db, onError: () => {}, alert: async (m) => (sent.push(m), true), now: () => now });
      await expect(sync.tick()).rejects.toBeInstanceOf(CrmGlobalError);
      for (const id of [a.id, b.id]) {
        const row = await t.db.call.findUniqueOrThrow({ where: { id } });
        expect(row).toMatchObject({ crmAttempts: 0, crmStatus: null, crmLockedUntil: null });
      }

      expect(await loop.runOnce()).toBeNull();
      expect(loop.health.failingSince).not.toBeNull();
      expect(loop.health.nextRunAt!.getTime() - now.getTime()).toBe(5 * 60_000);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/Zoho CRM sync failing: .*invalid_code/);
      // Still backing off: skipped, no Zoho traffic.
      const before = f.calls.length;
      expect(await loop.runOnce()).toBeNull();
      expect(f.calls.length).toBe(before);
      expect((await crmStats(t.db, true, loop.health)).failing).toBe(true);

      // Fixed: next run (after the backoff and the refresh-failure cache) syncs and resolves the alert.
      f.tokenError = null;
      now = new Date(now.getTime() + REFRESH_FAIL_CACHE_MS + 60_000);
      sync = new CrmSync(t.db, client(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false });
      const fixed = new CrmLoop(sync, { db: t.db, onError: () => {}, alert: async (m) => (sent.push(m), true) });
      Object.assign(fixed.health, loop.health, { nextRunAt: null });
      await t.db.alertState.update({ where: { key: CRM_ALERT_KEY }, data: { active: true } });
      // At least a and b; a leftover call from an earlier test can become ready too (depends on timing).
      expect(await fixed.runOnce()).toBeGreaterThanOrEqual(2);
      expect(fixed.health.failingSince).toBeNull();
      expect(sent.at(-1)).toMatch(/^Resolved: Zoho CRM sync is working again/);
      for (const id of [a.id, b.id]) expect((await t.db.call.findUniqueOrThrow({ where: { id } })).crmStatus).toBe("SYNCED");
    });

    it("treats 5xx after retries as global", async () => {
      const call = await newCall();
      await client(f).accessToken();
      const c = client(f);
      await c.accessToken();
      sync = new CrmSync(t.db, c, { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false });
      f.failNext.push({ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 });
      await expect(sync.tick()).rejects.toBeInstanceOf(CrmGlobalError);
      expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmAttempts).toBe(0);
    });

    it("claims atomically: two servers never get the same call, and a leased call is BUSY", async () => {
      const ids = new Set<string>();
      for (let i = 0; i < 6; i++) ids.add((await newCall()).id);
      const other = new CrmSync(t.db, client(fakeZoho()), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false });
      const [x, y] = await Promise.all([sync.claim(4), other.claim(4)]);
      const mine = [...x, ...y].filter((id) => ids.has(id));
      expect(new Set(mine).size).toBe(mine.length);
      expect(mine.length).toBe(6);
      const leased = x[0]!;
      expect(await sync.candidates(1_000_000)).not.toContain(leased);
      expect((await other.syncCall(leased)).status).toBe("BUSY");
      // An expired lease (crashed server) is claimable again.
      await t.db.call.update({ where: { id: leased }, data: { crmLockedUntil: new Date(Date.now() - 1000) } });
      expect(await sync.candidates(1_000_000)).toContain(leased);
    });
  });

  it("queued count skips calls out of attempts, and running out clears the queue flag", async () => {
    f.contacts = [{ id: "c1" }];
    const call = await newCall();
    await sync.queueBackfill();
    const before = (await crmStats(t.db, true)).queued;
    await t.db.call.update({ where: { id: call.id }, data: { crmAttempts: CRM_MAX_ATTEMPTS - 1 } });
    // Last allowed try fails: queue flag is cleared.
    f.recordError = { path: "/Calls", code: "INVALID_DATA", apiName: "Call_Duration" };
    await t.db.call.update({ where: { id: call.id }, data: { crmAttempts: CRM_MAX_ATTEMPTS - 1 } });
    const r = await sync.syncCall(call.id);
    expect(r.status).toBe("ERROR");
    const row = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
    expect(row.crmAttempts).toBe(CRM_MAX_ATTEMPTS);
    expect(row.crmQueuedAt).toBeNull();
    expect((await crmStats(t.db, true)).queued).toBe(before - 1);
    // A maxed row that still has the flag (older data) isn't counted either.
    await t.db.call.update({ where: { id: call.id }, data: { crmQueuedAt: new Date() } });
    expect((await crmStats(t.db, true)).queued).toBe(before - 1);
  });
});
