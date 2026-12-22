import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CRM_FIELDS_BACKFILL_KEY, CrmSync, zohoDateTime } from "../src/crm/sync.js";
import { dayPlan } from "../src/activity/day.js";
import { istDay } from "../src/activity/service.js";
import { ZohoClient } from "../src/crm/zoho.js";
import { salesOsSource } from "../src/salesos/sync.js";
import type { Deps } from "../src/context.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

/** Fake Zoho (same shape as crm.test.ts): records every request; searches answer with the given records. */
type Req = { method: string; url: string; body: any };
interface FakeZoho {
  calls: Req[];
  contacts: any[];
  leads: any[];
  users: any[];
  /** Calls/search answers (the Zoho CRM phone app's own Calls). */
  appCalls: any[];
  /** GET Leads / Contacts ?ids= answers. */
  records: any[];
  nextId: number;
  recordError: { path: string; code: string; apiName: string } | null;
  fetch: typeof fetch;
  writes: (path: string) => Req[];
  searches: () => Req[];
}
function fakeZoho() {
  const f: FakeZoho = {
    calls: [] as Req[],
    contacts: [] as any[],
    leads: [] as any[],
    users: [] as any[],
    appCalls: [] as any[],
    records: [] as any[],
    nextId: 100,
    /** Per-record error for the next write to a path starting like this (e.g. "/Calls"). */
    recordError: null as { path: string; code: string; apiName: string } | null,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init?.body;
      f.calls.push({ method, url, body });
      if (url.includes("/oauth/v2/token")) return Response.json({ access_token: "tok", expires_in: 3600 });
      const path = new URL(url).pathname.replace("/crm/v8/", "");
      if (path === "Contacts/search") return f.contacts.length ? Response.json({ data: f.contacts }) : new Response(null, { status: 204 });
      if (path === "Leads/search") return f.leads.length ? Response.json({ data: f.leads }) : new Response(null, { status: 204 });
      if (path === "users") return Response.json({ users: f.users, info: { more_records: false } });
      if (path === "Calls/search") return f.appCalls.length ? Response.json({ data: f.appCalls }) : new Response(null, { status: 204 });
      if (method === "GET" && (path === "Leads" || path === "Contacts")) {
        const ids = (new URL(url).searchParams.get("ids") ?? "").split(",");
        const data = f.records.filter((r) => ids.includes(r.id));
        return data.length ? Response.json({ data }) : new Response(null, { status: 204 });
      }
      if (method !== "GET" && f.recordError && new URL(url).pathname.startsWith(`/crm/v8${f.recordError.path}`)) {
        const e = f.recordError;
        f.recordError = null;
        return Response.json({ data: [{ code: e.code, status: "error", message: "bad", details: { api_name: e.apiName } }] }, { status: 400 });
      }
      const ok = (id: string) => Response.json({ data: [{ code: "SUCCESS", status: "success", message: "ok", details: { id } }] });
      if (method === "POST") return ok(`z${f.nextId++}`);
      if (method === "PUT") return ok(path.split("/")[1]!);
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
    writes: (path: string): Req[] => f.calls.filter((c: Req) => c.method !== "GET" && new URL(c.url).pathname.endsWith(path)),
    searches: (): Req[] => f.calls.filter((c: Req) => c.url.includes("/search?")),
  };
  return f;
}

const client = (f: ReturnType<typeof fakeZoho>) =>
  new ZohoClient({
    clientId: "cid",
    clientSecret: "secret",
    refreshToken: "rt",
    accountsUrl: "https://accounts.zoho.in",
    apiUrl: "https://www.zohoapis.in",
    fetch: f.fetch,
    sleep: async () => {},
  });

const randomPhone = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

describe("Zoho Call fields, Contact accounts and Sales OS leads", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  let userId: string;
  let f: ReturnType<typeof fakeZoho>;
  const sync = (o: { fillCallFields?: boolean; callPurpose?: string } = {}) =>
    new CrmSync(t.db, client(f), { publicUrl: "https://rec.example.com", summarizeEnabled: false, createUnknownLeads: false, ...o });

  beforeAll(async () => {
    t = await setupTestApp();
    userId = (await t.db.user.create({ data: { email: uniqueEmail("crmf"), name: "Rep F" } })).id;
  });
  afterAll(async () => {
    await t.app.close();
    await t.db.$disconnect();
  });
  beforeEach(() => {
    f = fakeZoho();
  });

  async function newCall(o: { phone?: string; recording?: boolean; outcome?: "INTERESTED" | "CALL_BACK" | "NOT_INTERESTED" | "NO_ANSWER" } = {}) {
    const phone = o.phone ?? randomPhone();
    const call = await t.db.call.create({
      data: {
        id: randomUUID(),
        userId,
        phoneE164: phone,
        direction: "OUTGOING",
        startedAt: new Date(),
        durationS: 60,
        originalSha256: sha256(randomBytes(8)),
        status: o.recording === false ? "NO_RECORDING" : "TRANSCRIBED",
        via: "APP",
        ...(o.recording === false ? {} : { filePath: `rec/${randomUUID()}.m4a` }),
      },
    });
    if (o.outcome) {
      const contact = await t.db.contact.upsert({ where: { phoneE164: phone }, create: { phoneE164: phone }, update: {} });
      await t.db.activity.create({
        data: { clientId: randomUUID(), contactId: contact.id, userId, type: "CALL", outcome: o.outcome, callId: call.id, occurredAt: new Date() },
      });
    }
    return call;
  }

  it("fills Call_Result from the outcome and Voice_Recording__s with the recording link", async () => {
    f.leads = [{ id: "L1" }];
    const call = await newCall({ outcome: "NO_ANSWER" });
    expect((await sync().syncCall(call.id)).status).toBe("SYNCED");
    const rec = f.writes("/Calls")[0]!.body.data[0];
    expect(rec).toMatchObject({ By_UIC_Dialer: "Yes", Call_Result: "No response/Busy", Voice_Recording__s: `https://rec.example.com/calls/${call.id}` });
  });

  it("sets Call_Purpose from Settings, and leaves it out when empty", async () => {
    f.leads = [{ id: "L9" }];
    await sync({ callPurpose: "Prospecting" }).syncCall((await newCall({ outcome: "INTERESTED" })).id);
    expect(f.writes("/Calls")[0]!.body.data[0].Call_Purpose).toBe("Prospecting");
    await sync({ callPurpose: "" }).syncCall((await newCall({ outcome: "INTERESTED" })).id);
    expect(f.writes("/Calls")[1]!.body.data[0].Call_Purpose).toBeUndefined();
  });

  it("leaves both out without a recording / outcome, or when switched off in Settings", async () => {
    f.leads = [{ id: "L2" }];
    const bare = await newCall({ recording: false });
    await sync().syncCall(bare.id);
    const rec = f.writes("/Calls")[0]!.body.data[0];
    expect(rec.Call_Result).toBeUndefined();
    expect(rec.Voice_Recording__s).toBeUndefined();

    const off = await newCall({ outcome: "INTERESTED" });
    await sync({ fillCallFields: false }).syncCall(off.id);
    const rec2 = f.writes("/Calls")[1]!.body.data[0];
    expect(rec2.Call_Result).toBeUndefined();
    expect(rec2.Voice_Recording__s).toBeUndefined();
    expect(rec2.Subject).toContain("Interested");
  });

  it("a Call Zoho refuses because of Call_Result is sent again without the two fields", async () => {
    f.leads = [{ id: "L3" }];
    f.recordError = { path: "/Calls", code: "INVALID_DATA", apiName: "Call_Result" };
    const call = await newCall({ outcome: "CALL_BACK" });
    expect((await sync().syncCall(call.id)).status).toBe("SYNCED");
    const [first, second] = f.writes("/Calls");
    expect(first!.body.data[0].Call_Result).toBe("Requested call back");
    expect(second!.body.data[0].Call_Result).toBeUndefined();
    expect(second!.body.data[0].Voice_Recording__s).toBeUndefined();
  });

  it("a matched Contact goes in Who_Id with its Account in What_Id", async () => {
    f.contacts = [{ id: "C1", Account_Name: { id: "A1", name: "Acme" } }];
    const call = await newCall();
    await sync().syncCall(call.id);
    const rec = f.writes("/Calls")[0]!.body.data[0];
    expect(rec).toMatchObject({ Who_Id: { id: "C1" }, What_Id: { id: "A1" }, $se_module: "Accounts" });
  });

  it("a call to a Sales OS lead goes onto that Zoho Lead without a phone search; a lead Zoho no longer has falls back to the search", async () => {
    const deps = { db: t.db, config: t.config } as unknown as Deps;
    const source = await salesOsSource(deps);
    const link = async (phone: string, leadId: string) => {
      const contact = await t.db.contact.create({ data: { phoneE164: phone } });
      await t.db.leadEvent.create({
        data: { sourceId: source.id, externalId: leadId, contactId: contact.id, status: "ASSIGNED", payload: {}, createdAt: new Date(Date.now() - 3600_000) },
      });
    };
    const phone = randomPhone();
    const zohoLead = String(863422000000000000n + BigInt(Math.floor(Math.random() * 1e9)));
    await link(phone, zohoLead);
    f.contacts = [{ id: "C-other" }];
    const call = await newCall({ phone });
    expect((await sync().syncCall(call.id)).status).toBe("SYNCED");
    expect(f.writes("/Calls")[0]!.body.data[0]).toMatchObject({ What_Id: { id: zohoLead }, $se_module: "Leads" });
    expect(f.searches()).toHaveLength(0);
    expect(await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).toMatchObject({ crmRecordModule: "Leads", crmRecordId: zohoLead });

    // Converted / deleted in Zoho: Zoho refuses the id, and the same sync finds the record by phone instead.
    const phone2 = randomPhone();
    const gone = String(863422000000000000n + BigInt(Math.floor(Math.random() * 1e9)));
    await link(phone2, gone);
    const call2 = await newCall({ phone: phone2 });
    f.recordError = { path: "/Calls", code: "INVALID_DATA", apiName: "What_Id" };
    expect((await sync().syncCall(call2.id)).status).toBe("SYNCED");
    const writes = f.writes("/Calls");
    expect(writes.at(-1)!.body.data[0]).toMatchObject({ Who_Id: { id: "C-other" } });
    expect(await t.db.call.findUniqueOrThrow({ where: { id: call2.id } })).toMatchObject({ crmRecordModule: "Contacts", crmRecordId: "C-other", crmStatus: "SYNCED" });
  });

  it("older calls already in Zoho get the fields: the Call is updated in place, the Note is left alone", async () => {
    const call = await newCall({ outcome: "INTERESTED" });
    // Synced before the fill started; started "later" than any other test call so it is first in line.
    await t.db.call.update({
      where: { id: call.id },
      data: {
        startedAt: new Date(Date.now() + 365 * 86400_000),
        crmStatus: "SYNCED", crmCallId: "zc-old", crmNoteId: "zn-old", crmRecordModule: "Leads", crmRecordId: "L-old",
        crmSyncedAt: new Date(Date.now() - 86400_000),
      },
    });
    await t.db.transcript.create({ data: { callId: call.id, text: "hello", provider: "test" } });
    await t.db.alertState.upsert({ where: { key: CRM_FIELDS_BACKFILL_KEY }, create: { key: CRM_FIELDS_BACKFILL_KEY, resolvedAt: new Date() }, update: { resolvedAt: new Date() } });
    try {
      expect(await sync({ fillCallFields: false }).fillOldCalls(1)).toBe(0); // switched off: paused
      expect(await sync().fillOldCalls(1)).toBe(1);
      const put = f.writes("/Calls/zc-old");
      expect(put).toHaveLength(1);
      expect(put[0]!.method).toBe("PUT");
      expect(put[0]!.body.data[0]).toMatchObject({ Call_Result: "Interested", What_Id: { id: "L-old" } });
      expect(f.calls.filter((c) => c.url.includes("/Notes"))).toHaveLength(0);
      expect(f.searches()).toHaveLength(0);
      const after = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
      expect(after.crmSyncedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
      // Done once: not picked again.
      f.calls.length = 0;
      await sync().fillOldCalls(5);
      expect(f.writes("/Calls/zc-old")).toHaveLength(0);
    } finally {
      await t.db.alertState.delete({ where: { key: CRM_FIELDS_BACKFILL_KEY } });
      await t.db.call.update({ where: { id: call.id }, data: { startedAt: new Date() } });
    }
  });

  it("the older-calls fill leaves a Call deleted in Zoho deleted (no new Call)", async () => {
    const call = await newCall({ outcome: "INTERESTED" });
    await t.db.call.update({
      where: { id: call.id },
      data: {
        startedAt: new Date(Date.now() + 366 * 86400_000),
        crmStatus: "SYNCED", crmCallId: "zc-gone", crmRecordModule: "Leads", crmRecordId: "L-gone",
        crmSyncedAt: new Date(Date.now() - 86400_000),
      },
    });
    await t.db.alertState.upsert({ where: { key: CRM_FIELDS_BACKFILL_KEY }, create: { key: CRM_FIELDS_BACKFILL_KEY, resolvedAt: new Date() }, update: { resolvedAt: new Date() } });
    try {
      f.recordError = { path: "/Calls/zc-gone", code: "INVALID_DATA", apiName: "id" }; // Zoho: no such record
      expect(await sync().fillOldCalls(1)).toBe(1);
      expect(f.calls.filter((c) => c.method === "POST" && c.url.includes("/Calls"))).toHaveLength(0);
      const after = await t.db.call.findUniqueOrThrow({ where: { id: call.id } });
      expect(after).toMatchObject({ crmStatus: "SYNCED", crmCallId: "zc-gone", crmSyncError: null });
      // Done: not picked again.
      f.calls.length = 0;
      await sync().fillOldCalls(5);
      expect(f.writes("/Calls/zc-gone")).toHaveLength(0);
    } finally {
      await t.db.alertState.delete({ where: { key: CRM_FIELDS_BACKFILL_KEY } });
      await t.db.call.update({ where: { id: call.id }, data: { startedAt: new Date() } });
    }
  });

  it("a call the Zoho CRM phone app already logged is filled in, not added a second time", async () => {
    const email = (await t.db.user.findUniqueOrThrow({ where: { id: userId } })).email;
    f.users = [{ id: "zu-rep", email }];
    f.leads = [{ id: "L-app" }];
    const phone = randomPhone();
    const call = await newCall({ phone, outcome: "INTERESTED" });
    const at = (ms: number) => new Date(call.startedAt.getTime() + ms).toISOString();
    f.appCalls = [
      // Another number at almost the same time: a different call.
      { id: "app-other", Subject: "Outgoing call to Someone (+919000000001)", Call_Type: "Outbound", Call_Start_Time: at(1_000) },
      // Inbound: not this call.
      { id: "app-in", Subject: `Incoming call from X (${phone})`, Call_Type: "Inbound", Call_Start_Time: at(0) },
      { id: "app-mine", Subject: `Outgoing call to Y (${phone.slice(3)})`, Call_Type: "Outbound", Call_Start_Time: at(20_000), Who_Id: { id: "C-app" } },
    ];
    expect((await sync().syncCall(call.id)).status).toBe("SYNCED");
    expect(f.calls.some((c) => c.method === "POST" && new URL(c.url).pathname.endsWith("/Calls"))).toBe(false);
    const put = f.writes("/Calls/app-mine");
    expect(put).toHaveLength(1);
    // Ours replaces the app's link (it had linked a Contact; the dialer matched the Lead).
    expect(put[0]!.body.data[0]).toMatchObject({ What_Id: { id: "L-app" }, $se_module: "Leads", Who_Id: null, Call_Result: "Interested" });
    expect((await t.db.call.findUniqueOrThrow({ where: { id: call.id } })).crmCallId).toBe("app-mine");
    const search = f.calls.find((c) => c.url.includes("/Calls/search"))!;
    expect(decodeURIComponent(new URL(search.url).searchParams.get("criteria")!)).toContain("Created_By:equals:zu-rep");

    // A second dialer call at the same moment can't take the same Zoho Call: it gets its own.
    f.calls.length = 0;
    const twin = await newCall({ phone });
    await t.db.call.update({ where: { id: twin.id }, data: { startedAt: call.startedAt } });
    f.appCalls = [f.appCalls[2]];
    expect((await sync().syncCall(twin.id)).status).toBe("SYNCED");
    expect(f.calls.some((c) => c.method === "POST" && new URL(c.url).pathname.endsWith("/Calls"))).toBe(true);
    expect(f.writes("/Calls/app-mine")).toHaveLength(0);

    // No app copy: the call is simply added.
    f.calls.length = 0;
    f.appCalls = [];
    const third = await newCall();
    expect((await sync().syncCall(third.id)).status).toBe("SYNCED");
  });

  it("a missed call the Zoho CRM phone app already logged is filled in, not added a second time", async () => {
    const email = (await t.db.user.findUniqueOrThrow({ where: { id: userId } })).email;
    f.users = [{ id: "zu-rep", email }];
    f.contacts = [{ id: "C-miss" }];
    const phone = randomPhone();
    const call = await t.db.call.create({
      data: {
        id: randomUUID(), userId, phoneE164: phone, direction: "MISSED", startedAt: new Date(Date.now() - 20 * 60_000),
        durationS: 0, status: "NO_RECORDING", originalSha256: sha256(randomBytes(8)),
      },
    });
    f.appCalls = [{ id: "app-missed", Subject: `Missed call from Ravi (${phone})`, Call_Type: "Missed", Call_Start_Time: call.startedAt.toISOString(), Who_Id: { id: "C-miss" } }];
    expect((await sync().syncCall(call.id)).status).toBe("SYNCED");
    expect(f.calls.some((c) => c.method === "POST" && new URL(c.url).pathname.endsWith("/Calls"))).toBe(false);
    const put = f.writes("/Calls/app-missed")[0]!.body.data[0];
    expect(put).toMatchObject({ Who_Id: { id: "C-miss" } });
    expect(put.Call_Type).toBeUndefined(); // the app's Call is already Missed; Zoho refuses a Call_Type change
  });

  it("a dialer call logged before its recording arrived is sent again once the recording is in (even untranscribed)", async () => {
    const call = await newCall({ recording: false });
    const synced = new Date(Date.now() - 3600_000);
    await t.db.call.update({
      where: { id: call.id },
      data: { startedAt: new Date(Date.now() - 2 * 3600_000), crmStatus: "SYNCED", crmCallId: "zc-late", crmSyncedAt: synced },
    });
    expect(await sync().candidates(1_000_000)).not.toContain(call.id);
    await t.db.call.update({ where: { id: call.id }, data: { status: "UPLOADED", filePath: `rec/${randomUUID()}.m4a`, uploadedAt: new Date() } });
    expect(await sync().candidates(1_000_000)).toContain(call.id);
    f.leads = [{ id: "L-late" }];
    await t.db.call.update({ where: { id: call.id }, data: { crmRecordModule: "Leads", crmRecordId: "L-late" } });
    expect((await sync().syncCall(call.id)).status).toBe("SYNCED");
    expect(f.writes("/Calls/zc-late")[0]!.body.data[0].Voice_Recording__s).toBe(`https://rec.example.com/calls/${call.id}`);
    expect(await sync().candidates(1_000_000)).not.toContain(call.id);
  });

  it("a dialer follow-up becomes a Zoho scheduled call: moved with it, cancelled when cleared", async () => {
    const email = (await t.db.user.findUniqueOrThrow({ where: { id: userId } })).email;
    f.users = [{ id: "zu-rep", email }];
    const at = new Date(Date.now() + 3 * 3600_000);
    const c = await t.db.contact.create({
      data: { phoneE164: randomPhone(), name: "Meera Shah", ownerId: userId, nextFollowUpAt: at, crmRecordModule: "Leads", crmRecordId: "L-fu" },
    });
    await sync().followUpTick(500);
    const created = f.calls.find((x) => x.method === "POST" && x.body?.data?.[0]?.Subject === "Call scheduled with Meera Shah")!;
    expect(created.body.data[0]).toMatchObject({
      Call_Type: "Outbound",
      Outgoing_Call_Status: "Scheduled",
      Call_Agenda: "Follow-up set in the UIC Dialer.", // no activity set this time: no name guessed
      Call_Start_Time: zohoDateTime(at),
      Owner: { id: "zu-rep" },
      What_Id: { id: "L-fu" },
      $se_module: "Leads",
    });
    const id = (await t.db.contact.findUniqueOrThrow({ where: { id: c.id } })).crmFollowUpCallId!;
    expect(id).toBeTruthy();

    // Unchanged: nothing sent again. Moved: the same Zoho call moves.
    f.calls.length = 0;
    await sync().followUpTick(500);
    expect(f.writes(`/Calls/${id}`)).toHaveLength(0);
    const later = new Date(at.getTime() + 3600_000);
    await t.db.contact.update({ where: { id: c.id }, data: { nextFollowUpAt: later } });
    await sync().followUpTick(500);
    expect(f.writes(`/Calls/${id}`)[0]!.body.data[0]).toMatchObject({ By_UIC_Dialer: "Yes", Call_Start_Time: zohoDateTime(later), Outgoing_Call_Status: "Scheduled" });

    // Cleared: the Zoho call is cancelled and forgotten.
    await t.db.contact.update({ where: { id: c.id }, data: { nextFollowUpAt: null } });
    await sync().followUpTick(500);
    expect(f.writes(`/Calls/${id}`).at(-1)!.body.data[0]).toEqual({ Outgoing_Call_Status: "Cancelled" });
    expect(await t.db.contact.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ crmFollowUpCallId: null, crmFollowUpAt: null });

    // Switched off in Settings: nothing.
    await t.db.contact.update({ where: { id: c.id }, data: { nextFollowUpAt: later } });
    expect(await new CrmSync(t.db, client(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false, syncFollowUps: false }).followUpTick(500)).toBe(0);
    await t.db.contact.update({ where: { id: c.id }, data: { nextFollowUpAt: null } });
  });

  it("callbacks reps schedule in Zoho show in their day view, unless the dialer already has one for the number", async () => {
    const email = (await t.db.user.findUniqueOrThrow({ where: { id: userId } })).email;
    const now = new Date();
    const { start, end } = istDay(now);
    const due = new Date(Math.max(start.getTime() + 60_000, Math.min(now.getTime() + 60_000, end.getTime() - 60_000)));
    const [p1, p2] = [randomPhone(), randomPhone()];
    f.appCalls = [
      { id: "zs1", Subject: "Call scheduled with Kiran", Call_Start_Time: due.toISOString(), Call_Duration: null, Outgoing_Call_Status: "Scheduled", Owner: { email: email.toUpperCase() }, What_Id: { id: "L-k", name: "Kiran" }, $se_module: "Leads" },
      { id: "zs2", Subject: "Call scheduled with Done", Call_Start_Time: due.toISOString(), Call_Duration: "01:10", Outgoing_Call_Status: "Completed", Owner: { email }, What_Id: { id: "L-d" }, $se_module: "Leads" },
      { id: "zs3", Subject: "Call scheduled with Dup", Call_Start_Time: due.toISOString(), Call_Duration: null, Outgoing_Call_Status: "Overdue", Owner: { email }, Who_Id: { id: "C-dup", name: "Dup" } },
      // Cancelled or completed in Zoho with no duration: no longer a callback.
      { id: "zs4", Subject: "Call scheduled with Gone", Call_Start_Time: due.toISOString(), Call_Duration: null, Outgoing_Call_Status: "Cancelled", Owner: { email }, What_Id: { id: "L-k" }, $se_module: "Leads" },
      { id: "zs5", Subject: "Call scheduled with Made", Call_Start_Time: due.toISOString(), Call_Duration: null, Outgoing_Call_Status: "Completed", Owner: { email }, What_Id: { id: "L-k" }, $se_module: "Leads" },
    ];
    f.records = [{ id: "L-k", Mobile: p1 }, { id: "C-dup", Phone: p2 }];
    // The dialer already has a follow-up today for the second number: it wins.
    await t.db.contact.create({ data: { phoneE164: p2, ownerId: userId, nextFollowUpAt: due } });
    const s = sync();
    await s.refreshZohoCallbacks(now);
    expect(decodeURIComponent(f.calls.find((c) => c.url.includes("/Calls/search"))!.url)).toContain("(Outgoing_Call_Status:equals:Scheduled)or(Outgoing_Call_Status:equals:Overdue)");
    expect(s.zohoCallbacksFor(email)?.map((z) => z.id).sort()).toEqual(["zs1", "zs3"]);
    const plan = await dayPlan({ db: t.db, config: t.config } as unknown as Deps, userId, now, null, (e) => s.zohoCallbacksFor(e));
    const zoho = plan.items.filter((i) => i.kind === "ZOHO_CALLBACK");
    expect(zoho).toEqual([expect.objectContaining({ key: "zoho:zs1", phoneE164: p1, name: "Kiran", dueAt: due })]);
    // Switched off: none.
    const off = new CrmSync(t.db, client(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false, syncFollowUps: false });
    expect(off.zohoCallbacksFor(email)).toBeNull();
  });

  it("an id from Sales OS that isn't a Zoho id is not used", async () => {
    const deps = { db: t.db, config: t.config } as unknown as Deps;
    const source = await salesOsSource(deps);
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone } });
    await t.db.leadEvent.create({
      data: { sourceId: source.id, externalId: `zl_${randomUUID().slice(0, 8)}`, contactId: contact.id, status: "ASSIGNED", payload: {}, createdAt: new Date(Date.now() - 3600_000) },
    });
    f.leads = [{ id: "L-phone" }];
    const call = await newCall({ phone });
    await sync().syncCall(call.id);
    expect(f.writes("/Calls")[0]!.body.data[0]).toMatchObject({ What_Id: { id: "L-phone" } });
  });
});
