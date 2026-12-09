import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CRM_FIELDS_BACKFILL_KEY, CrmSync } from "../src/crm/sync.js";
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
  const sync = (o: { fillCallFields?: boolean } = {}) =>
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
    expect(rec).toMatchObject({ Call_Result: "No response/Busy", Voice_Recording__s: `https://rec.example.com/calls/${call.id}` });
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
