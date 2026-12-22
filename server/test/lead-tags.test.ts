import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CrmSync } from "../src/crm/sync.js";
import { ZohoClient } from "../src/crm/zoho.js";
import { DEFAULT_ALLOWED_TAGS, LEAD_STATUSES } from "../src/leads/tags.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
const touched: string[] = [];
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  // Leave nothing queued for other files' CRM ticks; restore the default tag list.
  await t.db.contact.updateMany({ where: { id: { in: touched } }, data: { crmQueuedAt: null } });
  await t.db.setting.updateMany({ where: { id: 1 }, data: { lead: { allowedTags: DEFAULT_ALLOWED_TAGS } } });
  await t.app.close();
  await t.db.$disconnect();
});

const randomMobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

async function newContact(headers: Record<string, string>, extra: Record<string, unknown> = {}) {
  const res = await t.app.inject({
    method: "POST",
    url: "/v1/activities",
    headers,
    payload: { clientId: randomUUID(), type: "CALL", occurredAt: new Date().toISOString(), phone: randomMobile(), outcome: "INTERESTED", ...extra },
  });
  expect(res.statusCode, res.body).toBe(200);
  touched.push(res.json().contact.id);
  return res.json().contact;
}

describe("lead status and tags API", () => {
  it("an activity uploaded late doesn't put back an older lead status", async () => {
    const rep = await t.loginDevice(uniqueEmail("rep"));
    const phone = randomMobile();
    const now = Date.now();
    const c = await newContact(rep.headers, { phone, occurredAt: new Date(now).toISOString(), leadStatus: LEAD_STATUSES[2] });
    expect(c.leadStatus).toBe(LEAD_STATUSES[2]);
    const late = await t.app.inject({
      method: "POST", url: "/v1/activities", headers: rep.headers,
      payload: { clientId: randomUUID(), type: "CALL", occurredAt: new Date(now - 3600_000).toISOString(), phone, outcome: "INTERESTED", leadStatus: LEAD_STATUSES[1] },
    });
    expect(late.statusCode, late.body).toBe(200);
    expect(late.json().contact.leadStatus).toBe(LEAD_STATUSES[2]);
  });

  it("phone patch sets status and tags, validates them and queues the Zoho sync", async () => {
    const rep = await t.loginDevice(uniqueEmail("rep"));
    const c = await newContact(rep.headers);
    expect(c).toMatchObject({ leadStatus: null, tags: [], crm: { status: null, queued: false } });

    const ok = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { leadStatus: "Qualified", tags: ["CNR", "Prospect/Hot", "CNR"] } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ leadStatus: "Qualified", tags: ["CNR", "Prospect/Hot"], crm: { queued: true } });

    const badStatus = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { leadStatus: "Hot" } });
    expect(badStatus.statusCode).toBe(400);
    const badTag = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { tags: ["VIP"] } });
    expect(badTag.statusCode).toBe(400);

    // Clearing works; an unchanged value does not re-queue.
    await t.db.contact.update({ where: { id: c.id }, data: { crmQueuedAt: null } });
    const same = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { leadStatus: "Qualified" } });
    expect(same.json().crm.queued).toBe(false);
    const cleared = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { leadStatus: null, tags: [] } });
    expect(cleared.json()).toMatchObject({ leadStatus: null, tags: [], crm: { queued: true } });
  });

  it("another rep cannot set them on a contact they don't own", async () => {
    const a = await t.loginDevice(uniqueEmail("rep"));
    const b = await t.loginDevice(uniqueEmail("rep"));
    const c = await newContact(a.headers);
    const res = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: b.headers, payload: { leadStatus: "Qualified" } });
    expect(res.statusCode).toBe(404);
    const dashEmail = uniqueEmail("rep");
    await t.loginDevice(dashEmail);
    const dash = await t.app.inject({ method: "PATCH", url: `/api/contacts/${c.id}`, headers: await t.sessionFor(dashEmail), payload: { tags: ["CNR"] } });
    expect(dash.statusCode).toBe(404);
  });

  it("after-call activity carries them; a replayed activity does not overwrite newer values", async () => {
    const rep = await t.loginDevice(uniqueEmail("rep"));
    const clientId = randomUUID();
    const phone = randomMobile();
    const c = await newContact(rep.headers, { clientId, phone, leadStatus: "Follow-up", tags: ["Call Back"] });
    expect(c).toMatchObject({ leadStatus: "Follow-up", tags: ["Call Back"], crm: { queued: true } });
    await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { leadStatus: "Qualified" } });
    const replay = await t.app.inject({
      method: "POST",
      url: "/v1/activities",
      headers: rep.headers,
      payload: { clientId, type: "CALL", occurredAt: new Date().toISOString(), phone, outcome: "INTERESTED", leadStatus: "Follow-up" },
    });
    expect(replay.json().contact.leadStatus).toBe("Qualified");
    // A tag no longer allowed (outcome queued offline) is dropped; the outcome itself is still stored.
    const bad = await t.app.inject({
      method: "POST",
      url: "/v1/activities",
      headers: rep.headers,
      payload: { clientId: randomUUID(), type: "CALL", occurredAt: new Date().toISOString(), phone: randomMobile(), tags: ["Nope", "CNR"] },
    });
    expect(bad.statusCode).toBe(200);
    expect(bad.json().contact.tags).toEqual(["CNR"]);
  });

  it("dashboard patch and followups return them", async () => {
    const email = uniqueEmail("rep");
    const rep = await t.loginDevice(email);
    const c = await newContact(rep.headers, { outcome: "CALL_BACK", followUpAt: new Date(Date.now() - 60_000).toISOString() });
    const res = await t.app.inject({ method: "PATCH", url: `/api/contacts/${c.id}`, headers: await t.sessionFor(email), payload: { leadStatus: "Solution Meeting", tags: ["Meeting Schedule"] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ leadStatus: "Solution Meeting", tags: ["Meeting Schedule"] });
    const today = await t.app.inject({ method: "GET", url: "/v1/followups/today", headers: rep.headers });
    const item = today.json().items.find((i: { contactId: string }) => i.contactId === c.id);
    expect(item).toMatchObject({ leadStatus: "Solution Meeting", tags: ["Meeting Schedule"] });
  });

  it("only admins edit the allowed tag list; phones and contact editors get it", async () => {
    const adminEmail = uniqueEmail("admin");
    await t.loginDevice(adminEmail, "ADMIN");
    const repEmail = uniqueEmail("rep");
    const rep = await t.loginDevice(repEmail);

    const cfg = await t.app.inject({ method: "GET", url: "/v1/device/config", headers: rep.headers });
    expect(cfg.json()).toMatchObject({ allowedTags: DEFAULT_ALLOWED_TAGS, leadStatuses: [...LEAD_STATUSES] });

    const denied = await t.app.inject({ method: "PUT", url: "/api/settings/lead-tags", headers: await t.sessionFor(repEmail), payload: { allowedTags: ["X"] } });
    expect(denied.statusCode).toBe(403);
    const saved = await t.app.inject({ method: "PUT", url: "/api/settings/lead-tags", headers: await t.sessionFor(adminEmail), payload: { allowedTags: ["CNR", "VIP", "vip"] } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ allowedTags: ["CNR", "VIP"] });
    const settings = await t.app.inject({ method: "GET", url: "/api/settings", headers: await t.sessionFor(adminEmail) });
    expect(settings.json().lead.allowedTags).toEqual(["CNR", "VIP"]);
    const opts = await t.app.inject({ method: "GET", url: "/api/lead-options", headers: await t.sessionFor(repEmail) });
    expect(opts.json()).toEqual({ leadStatuses: [...LEAD_STATUSES], allowedTags: ["CNR", "VIP"] });

    // A tag already on the contact may stay after it leaves the list; a new one must be on the list.
    const c = await newContact(rep.headers, { tags: ["VIP"] });
    await t.app.inject({ method: "PUT", url: "/api/settings/lead-tags", headers: await t.sessionFor(adminEmail), payload: { allowedTags: ["CNR"] } });
    const keep = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { tags: ["VIP", "CNR"] } });
    expect(keep.statusCode).toBe(200);
    const add = await t.app.inject({ method: "PATCH", url: `/v1/contacts/${c.id}`, headers: rep.headers, payload: { tags: ["Busy"] } });
    expect(add.statusCode).toBe(400);
    await t.app.inject({ method: "PUT", url: "/api/settings/lead-tags", headers: await t.sessionFor(adminEmail), payload: { allowedTags: DEFAULT_ALLOWED_TAGS } });
  });
});

/** Fake Zoho recording every request. */
type ZCall = { method: string; url: string; body: any };
interface FakeZoho {
  calls: ZCall[];
  leads: any[];
  contacts: any[];
  nextId: number;
  fetch: typeof fetch;
  writes: () => ZCall[];
}
function fakeZoho() {
  const f: FakeZoho = {
    calls: [] as { method: string; url: string; body: any }[],
    leads: [] as any[],
    contacts: [] as any[],
    nextId: 500,
    fetch: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/oauth/v2/token")) return Response.json({ access_token: "tok", expires_in: 3600 });
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      f.calls.push({ method, url, body });
      const path = new URL(url).pathname.replace("/crm/v8/", "");
      if (path === "Leads/search") return f.leads.length ? Response.json({ data: f.leads }) : new Response(null, { status: 204 });
      if (path === "Contacts/search") return f.contacts.length ? Response.json({ data: f.contacts }) : new Response(null, { status: 204 });
      if (path === "users") return Response.json({ users: [], info: { more_records: false } });
      const ok = (id: string) => Response.json({ data: [{ code: "SUCCESS", status: "success", message: "ok", details: { id } }] });
      if (path.includes("/actions/")) return Response.json({ data: [{ code: "SUCCESS", status: "success", message: "tags updated", details: { id: path.split("/")[1] } }] });
      if (method === "POST") return ok(`L${f.nextId++}`);
      if (method === "PUT") return ok(path.split("/")[1]!);
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
    writes: (): { method: string; url: string; body: any }[] => f.calls.filter((c: { method: string; url: string; body: any }) => c.method !== "GET").map((c: { method: string; url: string; body: any }) => ({ method: c.method, url: c.url.replace("https://www.zohoapis.in/crm/v8/", ""), body: c.body })),
  };
  return f;
}
const zclient = (f: ReturnType<typeof fakeZoho>) =>
  new ZohoClient({ clientId: "c", clientSecret: "s", refreshToken: "r", accountsUrl: "https://accounts.zoho.in", apiUrl: "https://www.zohoapis.in", fetch: f.fetch, sleep: async () => {} });

describe("Zoho sync of lead status and tags", () => {
  let f: ReturnType<typeof fakeZoho>;
  let sync: CrmSync;
  beforeEach(() => {
    f = fakeZoho();
    sync = new CrmSync(t.db, zclient(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false });
  });

  // The lead's own changes; UIC's "changed by" note is checked on its own.
  const changes = () => f.writes().filter((w: { url: string }) => w.url !== "Notes");
  // A tag-only change ticks the "By UIC Dialer" column without running Zoho workflows.
  const tick = (url: string) => ({ method: "PUT", url, body: { data: [{ By_UIC_Dialer: true }], trigger: [] } });
  const contact = async (data: { leadStatus?: string | null; tags?: string[]; crmSyncedTags?: string[] }) => {
    const c = await t.db.contact.create({ data: { phoneE164: `+91${randomMobile()}`, name: "Asha", crmQueuedAt: new Date(), ...data } });
    touched.push(c.id);
    return c;
  };

  it("Lead: PUTs Lead_Status, adds new tags, removes tags dropped in UIC (allowed ones only)", async () => {
    f.leads = [{ id: "L1", Modified_Time: "2026-11-01T00:00:00+05:30" }];
    const c = await contact({ leadStatus: "Qualified", tags: ["Prospect/Hot", "Follow-up/Semi Hot", "CNR"], crmSyncedTags: ["CNR", "Busy", "ManualZohoTag"] });
    expect((await sync.syncContact(c.id)).status).toBe("SYNCED");
    expect(f.calls[0]!.url).toContain("Leads/search?phone=");
    expect(changes()).toEqual([
      { method: "PUT", url: "Leads/L1", body: { data: [{ Lead_Status: "Qualified", By_UIC_Dialer: true }] } },
      { method: "POST", url: "Leads/L1/actions/add_tags", body: { tags: [{ name: "Prospect/Hot" },{ name: "Follow-up/Semi Hot" }] } },
      { method: "POST", url: "Leads/L1/actions/remove_tags", body: { tags: [{ name: "Busy" }] } },
    ]);
    // And a note on the lead saying UIC Dialer made the change (no person kept for this test contact).
    const note = f.writes().find((w: { url: string }) => w.url === "Notes") as { body: { data: { Note_Content: string; Parent_Id: { id: string } }[] } } | undefined;
    expect(note?.body.data[0]?.Note_Content).toMatch(/^UIC Dialer set Lead Status to Qualified; added tags Prospect\/Hot, Follow-up\/Semi Hot; removed tag Busy on /);
    expect(note?.body.data[0]?.Parent_Id.id).toBe("L1");
    const row = await t.db.contact.findUniqueOrThrow({ where: { id: c.id } });
    expect(row).toMatchObject({ crmStatus: "SYNCED", crmRecordModule: "Leads", crmRecordId: "L1", crmQueuedAt: null, crmSyncError: null });
    expect(row.crmSyncedTags).toEqual(["Prospect/Hot", "Follow-up/Semi Hot", "CNR"]);

    // A tag-only change: the unchanged status is neither sent again nor named in the note.
    await t.db.contact.update({ where: { id: c.id }, data: { tags: ["Prospect/Hot", "Follow-up/Semi Hot", "CNR", "Whatsapp"], crmQueuedAt: new Date() } });
    f.calls.length = 0;
    expect((await sync.syncContact(c.id)).status).toBe("SYNCED");
    expect(changes()).toEqual([{ method: "POST", url: "Leads/L1/actions/add_tags", body: { tags: [{ name: "Whatsapp" }] } }, tick("Leads/L1")]);
    const tagNote = f.writes().find((w: { url: string }) => w.url === "Notes") as { body: { data: { Note_Content: string }[] } } | undefined;
    expect(tagNote?.body.data[0]?.Note_Content).toMatch(/^UIC Dialer added tag Whatsapp on /);
    await t.db.contact.update({ where: { id: c.id }, data: { tags: ["Prospect/Hot", "Follow-up/Semi Hot", "CNR"], crmSyncedTags: ["Prospect/Hot", "Follow-up/Semi Hot", "CNR"] } });

    // Next change reuses the linked record (no search) and only sends the difference.
    await t.db.contact.update({ where: { id: c.id }, data: { tags: ["CNR"], leadStatus: "Dead Lead", crmQueuedAt: new Date() } });
    f.calls.length = 0;
    expect((await sync.syncContact(c.id)).status).toBe("SYNCED");
    expect(changes()).toEqual([
      { method: "PUT", url: "Leads/L1", body: { data: [{ Lead_Status: "Dead Lead", By_UIC_Dialer: true }] } },
      { method: "POST", url: "Leads/L1/actions/remove_tags", body: { tags: [{ name: "Prospect/Hot" },{ name: "Follow-up/Semi Hot" }] } },
    ]);
  });

  it("Lead with no status in UIC: tags only, Zoho's status is left alone", async () => {
    f.leads = [{ id: "L7", Modified_Time: "2026-11-01T00:00:00+05:30" }];
    const c = await contact({ leadStatus: null, tags: ["CNR"] });
    expect((await sync.syncContact(c.id)).status).toBe("SYNCED");
    expect(changes()).toEqual([{ method: "POST", url: "Leads/L7/actions/add_tags", body: { tags: [{ name: "CNR" }] } }, tick("Leads/L7")]);
  });

  it("Contact module: tags only, no Lead_Status", async () => {
    f.contacts = [{ id: "C9" }];
    const c = await contact({ leadStatus: "Qualified", tags: ["Whatsapp"] });
    expect((await sync.syncContact(c.id)).status).toBe("SYNCED");
    expect(f.calls.map((x: { url: string }) => x.url.replace("https://www.zohoapis.in/crm/v8/", "").split("?")[0])).toEqual(["Leads/search", "Contacts/search", "Contacts/C9/actions/add_tags", "Contacts/C9", "Notes"]);
    expect(changes()).toEqual([{ method: "POST", url: "Contacts/C9/actions/add_tags", body: { tags: [{ name: "Whatsapp" }] } }, tick("Contacts/C9")]);
  });

  it("no Zoho record: NO_MATCH, or a new Lead with Lead_Status when creating is on", async () => {
    const c = await contact({ leadStatus: "Follow-up", tags: ["CNR"] });
    expect((await sync.syncContact(c.id)).status).toBe("NO_MATCH");
    expect(changes()).toEqual([]);
    expect(await t.db.contact.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ crmStatus: "NO_MATCH", crmQueuedAt: null });

    const creating = new CrmSync(t.db, zclient(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: true });
    await t.db.contact.update({ where: { id: c.id }, data: { crmQueuedAt: new Date() } });
    expect((await creating.syncContact(c.id)).status).toBe("SYNCED");
    const w = changes();
    expect(w[0]).toMatchObject({ method: "POST", url: "Leads", body: { data: [{ Last_Name: "Asha", Phone: c.phoneE164, Lead_Source: "UIC Dialer", Lead_Status: "Follow-up", By_UIC_Dialer: true }] } });
    expect(w[1]).toEqual({ method: "POST", url: "Leads/L500/actions/add_tags", body: { tags: [{ name: "CNR" }] } });
    expect(w).toHaveLength(2);
  });

  it("the By UIC Dialer column changed or removed in Zoho: the change still goes through without it", async () => {
    f.leads = [{ id: "L3" }];
    const orig = f.fetch;
    f.fetch = (async (input: string | URL, init?: RequestInit) =>
      init?.method === "PUT" && String(init.body).includes("By_UIC_Dialer")
        ? Response.json({ data: [{ code: "INVALID_DATA", status: "error", message: "invalid data", details: { api_name: "By_UIC_Dialer" } }] }, { status: 400 })
        : orig(input, init)) as typeof fetch;
    sync = new CrmSync(t.db, zclient(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false });
    const c = await contact({ leadStatus: "Qualified" });
    expect((await sync.syncContact(c.id)).status).toBe("SYNCED");
    expect(changes()).toEqual([{ method: "PUT", url: "Leads/L3", body: { data: [{ Lead_Status: "Qualified" }] } }]);
    await t.db.contact.update({ where: { id: c.id }, data: { tags: ["CNR"], crmQueuedAt: new Date() } });
    expect((await sync.syncContact(c.id)).status).toBe("SYNCED");
  });

  it("a per-record Zoho error is stored with backoff", async () => {
    f.leads = [{ id: "L2" }];
    const orig = f.fetch;
    f.fetch = (async (input: string | URL, init?: RequestInit) =>
      String(input).includes("/actions/add_tags")
        ? Response.json({ data: [{ code: "INVALID_DATA", status: "error", message: "bad tag", details: { api_name: "tag_names" } }] }, { status: 400 })
        : orig(input, init)) as typeof fetch;
    sync = new CrmSync(t.db, zclient(f), { publicUrl: "https://x", summarizeEnabled: false, createUnknownLeads: false });
    const c = await contact({ tags: ["CNR"] });
    expect((await sync.syncContact(c.id)).status).toBe("ERROR");
    const row = await t.db.contact.findUniqueOrThrow({ where: { id: c.id } });
    expect(row).toMatchObject({ crmStatus: "ERROR", crmAttempts: 1 });
    expect(row.crmSyncError).toContain("INVALID_DATA");
    expect(row.crmNextAttemptAt).not.toBeNull();
  });
});
