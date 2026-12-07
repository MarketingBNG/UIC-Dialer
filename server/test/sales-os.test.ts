import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveSalesOsSettings, defaultsSalesOs } from "../src/adminSettings/salesOs.js";
import { SalesOsError, type DialerCallPush, type SalesOsAssignment, type SalesOsClient, type SalesOsLeadDetail } from "../src/salesos/client.js";
import { SALES_OS_SOURCE, SalesOsLoop, researchNote } from "../src/salesos/sync.js";
import type { Deps } from "../src/context.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let admin: Record<string, string>;
beforeAll(async () => {
  t = await setupTestApp();
  const email = uniqueEmail("sosadmin");
  await t.db.user.create({ data: { email, role: "ADMIN" } });
  admin = await t.sessionFor(email);
});
afterAll(async () => {
  await saveSalesOsSettings(t.db, defaultsSalesOs());
  await t.app.close();
  await t.db.$disconnect();
});

const deps = () => ({ db: t.db, config: t.config }) as unknown as Deps;
const randomMobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

class FakeSalesOs {
  /** email (lower case) -> rep key; anyone else is not a rep. Emails in `refused` get a 403 (null). */
  reps = new Map<string, string>();
  refused = new Set<string>();
  open: SalesOsAssignment[] = [];
  leads = new Map<string, SalesOsLeadDetail>();
  leadCalls = 0;
  actAs: string[] = [];
  broken = new Set<string>();
  pushed: DialerCallPush[] = [];
  asClient(): SalesOsClient {
    return {
      me: async (email: string) => ({ id: "u", role: "salesperson", email }),
      mine: async (email: string) => {
        const e = email.toLowerCase();
        if (this.refused.has(e)) return null;
        const rep = this.reps.get(e) ?? null;
        return { rep, open: rep ? this.open.filter((a) => a.rep === rep) : [] };
      },
      lead: async (id: string, actAs: string) => {
        this.leadCalls++;
        this.actAs.push(actAs);
        if (this.broken.has(id)) throw new SalesOsError("Sales OS answered 404", 404, "not_found");
        return this.leads.get(id)!;
      },
      pushCall: async (c: DialerCallPush) => {
        this.pushed.push(c);
        return c.leadId ?? null;
      },
    } as unknown as SalesOsClient;
  }
}

describe("researchNote", () => {
  it("builds a short plain-text brief from the research", () => {
    const note = researchNote(
      { tier: "A", tierReason: "US subsidiary, CFO title" },
      {
        lead: { id: "L1", email: "raj@acme.test", title: "CFO" },
        research: {
          lastDone: {
            data: {
              company: { summary: "Acme makes widgets.", industry: "Manufacturing" },
              poc: { decisionMaker: "yes", confirmedTitle: "Chief Financial Officer" },
              outreach: { openingLine: "Saw your US expansion.", talkingPoints: ["a", "b", "c", "d"], discoveryQuestions: ["q1", "q2", "q3"] },
              financeTeam: { note: "No finance head." },
            },
          },
        },
      },
    );
    expect(note).toBe(
      [
        "Sales OS · Tier A",
        "Company: Acme makes widgets. (Manufacturing)",
        "Contact: Chief Financial Officer · decision maker",
        "Why: US subsidiary, CFO title",
        "Say: Saw your US expansion.",
        "1. a",
        "2. b",
        "3. c",
        "Ask: q1 / q2",
        "Finance team: No finance head.",
        "Email: raj@acme.test",
      ].join("\n"),
    );
  });
});

describe("Settings > Sales OS", () => {
  it("never returns the key, refuses http and switching on without a key, audits", async () => {
    const put = (payload: object) => t.app.inject({ method: "PUT", url: "/api/settings/salesos", headers: admin, payload });
    expect((await put({ enabled: true })).statusCode).toBe(400);
    expect((await put({ baseUrl: "http://sales.example.com" })).statusCode).toBe(400);
    const res = await put({ baseUrl: "https://sales.example.com/", apiKey: "sos_live_abcdefghij1234" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.settings).toMatchObject({ baseUrl: "https://sales.example.com", apiKey: { set: true, hint: "1234" }, enabled: false });
    expect(JSON.stringify(body)).not.toContain("sos_live_");
    const log = await t.db.auditLog.findFirst({ where: { action: "SETTINGS_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(JSON.stringify(log?.detail)).not.toContain("sos_live_");
    expect((await put({ apiKey: "" })).json().settings.apiKey).toEqual({ set: false, hint: null });
    expect((await t.app.inject({ method: "GET", url: "/api/settings/salesos", headers: await t.sessionFor((await t.db.user.create({ data: { email: uniqueEmail("sosagent") } })).email) })).statusCode).toBe(403);
  });
});

describe("Sales OS sync", () => {
  it("files each matched rep's open leads once, with the research note, and sends their calls back once", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sosrep"), name: "Rep One" } });
    const fake = new FakeSalesOs();
    const refused = await t.db.user.create({ data: { email: uniqueEmail("sosgone") } });
    fake.reps.set(rep.email.toLowerCase(), "rep1");
    fake.reps.set(refused.email.toLowerCase(), "gone");
    fake.refused.add(refused.email.toLowerCase());
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    const noPhoneId = `zl_${randomUUID().slice(0, 8)}`;
    fake.broken.add("gone");
    fake.open = [
      { leadId: "gone", tier: "A", rep: "rep1", assignedAt: new Date().toISOString() },
      { leadId, tier: "B", rep: "rep1", assignedAt: new Date().toISOString(), company: "Acme" },
      { leadId: noPhoneId, tier: "C", rep: "rep1", assignedAt: new Date().toISOString() },
      { leadId: "other", tier: "A", rep: "ghost", assignedAt: new Date().toISOString() },
    ];
    fake.leads.set(leadId, { lead: { id: leadId, firstName: "Raj", lastName: "Mehta", company: "Acme Pvt Ltd", phone: `+91 ${mobile}` }, research: null });
    fake.leads.set(noPhoneId, { lead: { id: noPhoneId, lastName: "Nophone" }, research: null });

    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const s1 = await loop.runOnce();
    expect(s1.lastError).toBeNull();
    // The lead Sales OS can't return is skipped; the others still go through.
    // Only rep1's leads come back: the ghost rep isn't a dialer user and the refused (403) user is skipped.
    expect(s1.lastRun).toMatchObject({ openLeads: 3, imported: 1, noPhone: 1, failed: 1 });
    expect(s1.reps.find((r) => r.key === "rep1")?.userId).toBe(rep.id);
    expect(s1.reps.some((r) => r.key === "gone" || r.key === "ghost")).toBe(false);
    expect(new Set(fake.actAs)).toEqual(new Set([rep.email]));

    const contact = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${mobile}` } });
    expect(contact).toMatchObject({ ownerId: rep.id, name: "Raj Mehta", company: "Acme Pvt Ltd", source: SALES_OS_SOURCE });
    expect(await t.db.followUpTask.count({ where: { contactId: contact.id, userId: rep.id, kind: "NEW_LEAD", state: "OPEN" } })).toBe(1);
    const note = await t.db.activity.findFirstOrThrow({ where: { contactId: contact.id, type: "NOTE" } });
    expect(note.note).toContain("Sales OS · Tier B");

    // Second pass: only the failed lead is asked for again; nothing is filed twice.
    const before = fake.leadCalls;
    await loop.runOnce();
    expect(fake.leadCalls).toBe(before + 1);
    expect(await t.db.followUpTask.count({ where: { contactId: contact.id } })).toBe(1);

    // A call to the lead goes back to Sales OS once, with the lead id and the rep's Sales OS key. One made before the
    // lead was filed is not this lead's call and stays here.
    const early = await t.db.call.create({
      data: { userId: rep.id, phoneE164: contact.phoneE164, direction: "OUTGOING", startedAt: new Date(Date.now() - 3600_000), durationS: 5, originalSha256: randomUUID() },
    });
    const call = await t.db.call.create({
      data: { userId: rep.id, phoneE164: contact.phoneE164, direction: "OUTGOING", startedAt: new Date(), durationS: 42, originalSha256: randomUUID() },
    });
    await loop.runOnce();
    expect(fake.pushed.filter((p) => p.callId === call.id)).toEqual([
      { callId: call.id, leadId, phone: contact.phoneE164, startedAt: call.startedAt.toISOString(), durationSec: 42, rep: "rep1" },
    ]);
    expect(await t.db.salesOsCallPush.findUnique({ where: { callId: call.id } })).toMatchObject({ status: "SENT", salesOsLeadId: leadId });
    expect(fake.pushed.some((p) => p.callId === early.id)).toBe(false);
    await loop.runOnce();
    expect(fake.pushed.filter((p) => p.callId === call.id)).toHaveLength(1);
  });

  it("does nothing while switched off", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: false, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const fake = new FakeSalesOs();
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const s = await loop.runOnce();
    expect(s.lastRunAt).toBeNull();
  });
});
