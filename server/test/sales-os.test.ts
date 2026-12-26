import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_SALES_OS_URL, saveSalesOsSettings, defaultsSalesOs, getSalesOsSettings } from "../src/adminSettings/salesOs.js";
import { SalesOsClient, SalesOsError, type DialerCallPush, type SalesOsAssignment, type SalesOsLeadDetail, type SalesOsRep } from "../src/salesos/client.js";
import { SALES_OS_SOURCE, SalesOsLoop, leadAlerts, researchNote } from "../src/salesos/sync.js";
import { followUpsToday } from "../src/activity/followups.js";
import { dayPlan, markCallback } from "../src/activity/day.js";
import { istDay } from "../src/activity/service.js";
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
  /** Who Sales OS knows as a rep (by email); /allocation/mine for anyone else is refused (403). */
  reps: SalesOsRep[] = [];
  actAs: string[] = [];
  open: SalesOsAssignment[] = [];
  callbacks: (SalesOsAssignment & { callbackAt?: string })[] = [];
  leads = new Map<string, SalesOsLeadDetail>();
  leadCalls = 0;
  broken = new Set<string>();
  pushed: DialerCallPush[] = [];
  /** Sales OS's own lead for a phone: what it matches a call sent without a lead id to. */
  phoneLeads = new Map<string, string>();
  outcomes: { leadId: string; outcome: string; callbackAt?: string; callId?: string }[] = [];
  /** People (emails, lower case) over their own Sales OS limit: every call acting for them gets 429. */
  limited = new Set<string>();
  /** The 429's limit field ("person" / "key"; null = an older Sales OS that doesn't say). */
  limitKind: "person" | "key" | null = null;
  /** /callback writes, and the status they answer with (null = accepted). */
  callbackWrites: { leadId: string; callbackAt: string | null; actAs: string }[] = [];
  callbackStatus: number | null = null;
  /** /allocation/mine calls per person (lower case). */
  mineCalls = new Map<string, number>();
  /** Status /outcome answers with (e.g. 403: the lead is another rep's now); null = accepted. */
  outcomeStatus: number | null = null;
  outcomeTries = 0;
  /** Sales OS restarting: the proxy in front of it answers its own 404 page (not Sales OS's JSON). */
  down = false;
  /** Sales OS paused every call timer (/allocation/mine says timersPaused). */
  paused = false;
  /** /handover calls, and the status they answer with (null = accepted: the lead moves to that rep). */
  handovers: { leadId: string; rep: string; reason: string; actAs: string }[] = [];
  handoverStatus: number | null = null;
  private limit(email: string) {
    if (this.limited.has(email.toLowerCase())) throw new SalesOsError("Sales OS rate limit reached; trying again later", 429, "rate_limited", 30, this.limitKind);
  }
  asClient(): SalesOsClient {
    return {
      me: async () => ({ id: "api:k", role: "salesperson" }),
      mine: async (email: string) => {
        this.mineCalls.set(email.toLowerCase(), (this.mineCalls.get(email.toLowerCase()) ?? 0) + 1);
        if (this.down) throw new SalesOsError("Sales OS answered 404", 404, null, null, null, false);
        this.limit(email);
        const r = this.reps.find((x) => x.email?.toLowerCase() === email.toLowerCase());
        if (!r) throw new SalesOsError("Not a Sales OS user", 403, "forbidden");
        return { rep: r.key, open: this.open.filter((a) => a.rep === r.key), callbacks: this.callbacks.filter((a) => a.rep === r.key), timersPaused: this.paused };
      },
      lead: async (id: string, actAs: string) => {
        this.leadCalls++;
        this.actAs.push(actAs);
        this.limit(actAs);
        if (this.broken.has(id)) throw new SalesOsError("Sales OS answered 404", 404, "not_found");
        return this.leads.get(id)!;
      },
      pushCall: async (c: DialerCallPush) => {
        this.pushed.push(c);
        return c.leadId ?? this.phoneLeads.get(c.phone) ?? null;
      },
      setOutcome: async (leadId: string, outcome: string, actAs: string, callbackAt?: string, callId?: string) => {
        this.actAs.push(actAs);
        this.outcomeTries++;
        this.limit(actAs);
        if (this.outcomeStatus) throw new SalesOsError("Sales OS refused this (forbidden)", this.outcomeStatus, "forbidden");
        this.outcomes.push({ leadId, outcome, ...(callbackAt ? { callbackAt } : {}), ...(callId ? { callId } : {}) });
      },
      handover: async (leadId: string, rep: string, reason: string, actAs: string) => {
        this.handovers.push({ leadId, rep, reason, actAs });
        if (this.handoverStatus) throw new SalesOsError("Sales OS answered", this.handoverStatus, this.handoverStatus === 400 ? "unknown_rep" : "not_your_lead");
        const to = this.reps.find((x) => x.email?.toLowerCase() === rep.toLowerCase());
        for (const a of this.open) if (a.leadId === leadId && to) a.rep = to.key;
      },
      setCallback: async (leadId: string, callbackAt: string | null, actAs: string) => {
        this.limit(actAs);
        if (this.callbackStatus) throw new SalesOsError("Sales OS answered 409", this.callbackStatus, "not_a_callback");
        this.callbackWrites.push({ leadId, callbackAt, actAs });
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

describe("Settings > Sales OS: key only", () => {
  it("uses the built-in address; a saved key is checked, switches the link on, and a revoked key leaves it off", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), baseUrl: null });
    const put = (payload: object) => t.app.inject({ method: "PUT", url: "/api/settings/salesos", headers: admin, payload });
    expect((await t.app.inject({ method: "GET", url: "/api/settings/salesos", headers: admin })).json().settings.baseUrl).toBe(DEFAULT_SALES_OS_URL);

    let revoked = false;
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      seen.push(String(url));
      if (revoked) return new Response(JSON.stringify({ error: "unauthorized", message: "This API key was revoked" }), { status: 401 });
      const body = String(url).includes("/api/me") ? { id: "k", role: "ops_admin" } : { rep: null, open: [], callbacks: [], outcomePending: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    try {
      revoked = true;
      const bad = (await put({ apiKey: "sos_live_revokedrevoked1" })).json();
      expect(bad.check).toMatchObject({ ok: false, message: "Sales OS refused the API key (wrong, revoked or expired)" });
      expect(bad.settings.enabled).toBe(false);

      revoked = false;
      const good = (await put({ apiKey: "sos_live_goodgoodgood12" })).json();
      expect(good.check.ok).toBe(true);
      expect(good.check.message).toContain("No dialer user is a Sales OS rep yet");
      expect(good.settings.enabled).toBe(true);
      expect(seen.every((u) => u.startsWith(DEFAULT_SALES_OS_URL))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      await saveSalesOsSettings(t.db, defaultsSalesOs());
    }
  });
});

describe("Settings > Sales OS: instant updates set up by the dialer", () => {
  it("a saved key sets the Dialer link in Sales OS with a new token that the events webhook accepts; a refused one keeps the old token", async () => {
    await saveSalesOsSettings(t.db, defaultsSalesOs());
    const publicUrl = t.config.PUBLIC_URL;
    t.config.PUBLIC_URL = "https://calls.example.com";
    const put = (payload: object) =>
      t.app.inject({ method: "PUT", url: "/api/settings/salesos", headers: { ...admin, origin: "https://calls.example.com" }, payload });
    let sent: { url: string; token: string } | null = null;
    let refuse = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/dialer-link")) {
        if (refuse) return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
        expect(init?.method).toBe("PUT");
        expect((init?.headers as Record<string, string>)["x-act-as"]).toBeUndefined();
        sent = JSON.parse(String(init?.body));
        // Sales OS's test event, sent with the new token before it answers.
        const ev = await t.app.inject({ method: "POST", url: "/v1/sales-os/events", headers: { authorization: `Bearer ${sent!.token}` }, payload: { event: "test" } });
        return new Response(JSON.stringify({ ok: ev.statusCode === 202, status: ev.statusCode }), { status: 200 });
      }
      const body = String(url).includes("/api/me") ? { id: "k", role: "ops_admin" } : { rep: null, open: [], callbacks: [], outcomePending: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    try {
      const good = (await put({ apiKey: "sos_live_goodgoodgood12" })).json();
      expect(sent).toMatchObject({ url: "https://calls.example.com/v1/sales-os/events" });
      expect(good.check.message).toContain("Instant updates on.");
      expect(good.settings.link).toMatchObject({ ok: true, status: 202 });
      expect(good.settings.webhookToken).toEqual({ set: true, hint: null });
      expect(good.settings.usesKey).toBe(true);
      expect(JSON.stringify(good)).not.toContain(sent!.token);
      const token = sent!.token;
      // An ordinary API key named "Sales OS", managed by Settings > Sales OS.
      expect(token).toMatch(/^uic_/);
      const keyRow = await t.db.apiKey.findFirstOrThrow({ where: { id: (await getSalesOsSettings(t.db, { fresh: true })).keyId! } });
      expect(keyRow).toMatchObject({ name: "Sales OS", revokedAt: null, expiresAt: null, rateLimitPerMin: 600 });
      expect([...keyRow.scopes].sort()).toEqual(["reports:read", "salesos:events"]);

      refuse = true;
      const bad = (await put({ apiKey: "sos_live_goodgoodgood34" })).json();
      expect(bad.check.ok).toBe(true);
      expect(bad.check.message).toContain("Instant updates not set up (the key can't act for any person)");
      expect(bad.settings.link).toMatchObject({ ok: false, status: 403 });
      const ev = await t.app.inject({ method: "POST", url: "/v1/sales-os/events", headers: { authorization: `Bearer ${token}` }, payload: { event: "test" } });
      expect(ev.statusCode).toBe(202);
      // Same key row, nothing left half-changed.
      expect((await getSalesOsSettings(t.db, { fresh: true })).keyId).toBe(keyRow.id);
      expect((await t.db.apiKey.findUniqueOrThrow({ where: { id: keyRow.id } })).hash).toBe(keyRow.hash);
    } finally {
      vi.unstubAllGlobals();
      t.config.PUBLIC_URL = publicUrl;
      await saveSalesOsSettings(t.db, defaultsSalesOs());
    }
  });
});

describe("Sales OS: move from the older token to an API key", () => {
  it("Move to a key hands Sales OS a key and stops the old token only once taken; the key can't be edited or rotated in API & apps; revoking it turns instant updates off", async () => {
    const { createHash } = await import("node:crypto");
    const oldToken = `uics_${randomUUID()}`;
    await saveSalesOsSettings(t.db, {
      ...defaultsSalesOs(),
      enabled: true,
      baseUrl: "https://sales.example.com",
      apiKey: "sos_live_abcdefghij1234",
      webhookTokenHash: createHash("sha256").update(oldToken).digest("hex"),
      webhookTokenHint: oldToken.slice(-4),
    });
    const publicUrl = t.config.PUBLIC_URL;
    t.config.PUBLIC_URL = "https://calls.example.com";
    const ev = (tok: string) => t.app.inject({ method: "POST", url: "/v1/sales-os/events", headers: { "x-uic-salesos-token": tok }, payload: { event: "test" } });
    const move = () => t.app.inject({ method: "POST", url: "/api/settings/salesos/move-to-key", headers: { ...admin, origin: "https://calls.example.com" }, payload: {} });
    const o = { ...admin, origin: "https://calls.example.com" };
    const list = async () => (await t.app.inject({ method: "GET", url: "/api/api-keys", headers: admin })).json();
    let refuse = true;
    let sent: string | null = null;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/dialer-link")) {
        if (refuse) return new Response(JSON.stringify({ error: "nope" }), { status: 403 });
        sent = (JSON.parse(String(init?.body)) as { token: string }).token;
        const r = await ev(sent);
        return new Response(JSON.stringify({ ok: r.statusCode === 202, status: r.statusCode }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    try {
      const activeBefore = await t.db.apiKey.count({ where: { name: "Sales OS", revokedAt: null } });
      expect((await ev(oldToken)).statusCode).toBe(202);
      expect((await list()).legacy.salesOs).toMatchObject({ tokenHint: oldToken.slice(-4), canMove: true });

      // Refused: nothing changes, the old token keeps working, the new key doesn't.
      const r1 = (await move()).json();
      expect(r1.moved).toBe(false);
      expect((await ev(oldToken)).statusCode).toBe(202);
      const after1 = await getSalesOsSettings(t.db, { fresh: true });
      expect(after1.webhookTokenHash).not.toBeNull();
      expect(after1.keyId).toBeNull();
      expect(await t.db.apiKey.count({ where: { name: "Sales OS", revokedAt: null } })).toBe(activeBefore);

      // Taken: the key works, the old token stops, the older-connections row goes.
      refuse = false;
      const r2 = (await move()).json();
      expect(r2).toMatchObject({ moved: true, ok: true });
      expect(sent).toMatch(/^uic_/);
      expect((await ev(sent!)).statusCode).toBe(202);
      expect((await ev(oldToken)).statusCode).toBe(401);
      const l = await list();
      expect(l.legacy.salesOs).toBeNull();
      const mine = l.items.find((k: { managedBy: string | null; revokedAt: string | null }) => k.managedBy === "salesos" && !k.revokedAt);
      expect(mine).toBeTruthy();
      const spend = await t.app.inject({ method: "GET", url: `/api/integrations/sales-os/spend?month=2026-12`, headers: { "x-uic-salesos-token": sent! } });
      expect(spend.statusCode).toBe(200);

      // Keeps working with the API switched off (as the older token did); can't have webhooks.
      await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: o, payload: { enabled: false } });
      try {
        expect((await ev(sent!)).statusCode).toBe(202);
      } finally {
        await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: o, payload: { enabled: true } });
      }
      const hook = await t.app.inject({ method: "POST", url: "/v1/webhooks", headers: { authorization: `Bearer ${sent!}` }, payload: { url: "https://hooks.example.com/x", events: ["lead.created"] } });
      expect(hook.statusCode).toBe(403);
      expect(hook.body).toContain("Sales OS key");

      // Managed: not edited or rotated from API & apps.
      expect((await t.app.inject({ method: "PATCH", url: `/api/api-keys/${mine.id}`, headers: o, payload: { name: "x" } })).statusCode).toBe(409);
      expect((await t.app.inject({ method: "POST", url: `/api/api-keys/${mine.id}/rotate`, headers: o, payload: {} })).statusCode).toBe(409);

      // Check connection again (link ok) leaves it; a second Move would rotate the same key with a short grace.
      const first = sent!;
      expect((await move()).json().moved).toBe(true);
      expect(sent).not.toBe(first);
      expect((await getSalesOsSettings(t.db, { fresh: true })).keyId).toBe(mine.id);
      expect((await ev(first)).statusCode).toBe(202);

      // Revoked: both stop, the link shows off, and Check connection would make a new key.
      expect((await t.app.inject({ method: "POST", url: `/api/api-keys/${mine.id}/revoke`, headers: o, payload: {} })).statusCode).toBe(200);
      expect((await ev(sent!)).statusCode).toBe(401);
      expect(await getSalesOsSettings(t.db, { fresh: true })).toMatchObject({ link: { ok: false }, keyId: null });
      expect((await move()).json().moved).toBe(true);
      const again = await getSalesOsSettings(t.db, { fresh: true });
      expect(again.keyId).not.toBe(mine.id);
      expect((await ev(sent!)).statusCode).toBe(202);
    } finally {
      vi.unstubAllGlobals();
      t.config.PUBLIC_URL = publicUrl;
      await saveSalesOsSettings(t.db, defaultsSalesOs());
    }
  });
});

describe("Sales OS: move when Sales OS gives no clear answer", () => {
  it("a 5xx or timeout keeps both the older token and the new key working (Sales OS may have saved the key)", async () => {
    const { createHash } = await import("node:crypto");
    const oldToken = `uics_${randomUUID()}`;
    await saveSalesOsSettings(t.db, {
      ...defaultsSalesOs(),
      enabled: true,
      baseUrl: "https://sales.example.com",
      apiKey: "sos_live_abcdefghij1234",
      webhookTokenHash: createHash("sha256").update(oldToken).digest("hex"),
      webhookTokenHint: oldToken.slice(-4),
    });
    const publicUrl = t.config.PUBLIC_URL;
    t.config.PUBLIC_URL = "https://calls.example.com";
    let sent: string | null = null;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/dialer-link")) {
        sent = (JSON.parse(String(init?.body)) as { token: string }).token;
        return new Response(JSON.stringify({ error: "upstream" }), { status: 502 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    const ev = (tok: string) => t.app.inject({ method: "POST", url: "/v1/sales-os/events", headers: { "x-uic-salesos-token": tok }, payload: {} });
    try {
      const r = (await t.app.inject({ method: "POST", url: "/api/settings/salesos/move-to-key", headers: { ...admin, origin: "https://calls.example.com" }, payload: {} })).json();
      expect(r.moved).toBe(false);
      expect((await ev(oldToken)).statusCode).toBe(202);
      expect((await ev(sent!)).statusCode).toBe(202);
      const s1 = await getSalesOsSettings(t.db, { fresh: true });
      expect(s1.keyId).not.toBeNull();
      expect(s1.webhookTokenHash).not.toBeNull();
      // Again with no answer: the managed key's secret goes back, the newest one still works for a while.
      const first = sent!;
      await t.app.inject({ method: "POST", url: "/api/settings/salesos/move-to-key", headers: { ...admin, origin: "https://calls.example.com" }, payload: {} });
      expect(sent).not.toBe(first);
      expect((await ev(first)).statusCode).toBe(202);
      expect((await ev(sent!)).statusCode).toBe(202);
      expect((await getSalesOsSettings(t.db, { fresh: true })).keyId).toBe(s1.keyId);
    } finally {
      vi.unstubAllGlobals();
      t.config.PUBLIC_URL = publicUrl;
      await saveSalesOsSettings(t.db, defaultsSalesOs());
    }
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
    fake.reps = [
      { key: "rep1", name: "Rep One", email: rep.email.toUpperCase() },
      { key: "ghost", name: "Not in dialer", email: "ghost@nowhere.test" },
    ];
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
    expect(s1.lastRun).toMatchObject({ openLeads: 3, imported: 1, noPhone: 1, failed: 1 });
    expect(s1.reps.find((r) => r.key === "rep1")?.userId).toBe(rep.id);
    // Sales OS's "ghost" rep has no dialer user: never asked for, its lead never filed.
    expect(s1.reps.find((r) => r.key === "ghost")).toBeUndefined();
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

    // The outcome the rep picks goes on the quick send; a changed outcome is sent again, an unchanged one is not.
    const followUpAt = new Date(Date.now() + 86_400_000);
    const act = await t.db.activity.create({
      data: { clientId: randomUUID(), contactId: contact.id, userId: rep.id, type: "CALL", outcome: "CALL_BACK", followUpAt, callId: call.id, occurredAt: new Date() },
    });
    await loop.sendOnce();
    expect(fake.outcomes).toEqual([{ leadId, outcome: "callback", callbackAt: followUpAt.toISOString(), callId: call.id }]);
    await loop.sendOnce();
    expect(fake.outcomes).toHaveLength(1);
    await t.db.activity.update({ where: { id: act.id }, data: { outcome: "NOT_INTERESTED" } });
    await loop.sendOnce();
    expect(fake.outcomes.at(-1)).toEqual({ leadId, outcome: "not_fit", callId: call.id });
  });

  it("follows Sales OS when it gives an uncalled lead to another rep", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const [a, b] = await Promise.all([
      t.db.user.create({ data: { email: uniqueEmail("sosa") } }),
      t.db.user.create({ data: { email: uniqueEmail("sosb") } }),
    ]);
    const fake = new FakeSalesOs();
    fake.reps = [
      { key: "ra", name: "A", email: a.email },
      { key: "rb", name: "B", email: b.email },
    ];
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "Moved", phone: `+91${mobile}` }, research: null });
    fake.open = [{ leadId, tier: "A", rep: "ra", assignedAt: new Date().toISOString() }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce();
    const contact = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${mobile}` } });
    expect(contact.ownerId).toBe(a.id);
    fake.open = [{ leadId, tier: "A", rep: "rb", assignedAt: new Date().toISOString() }];
    const s = await loop.runOnce();
    expect(s.lastRun?.moved).toBe(1);
    expect((await t.db.contact.findUniqueOrThrow({ where: { id: contact.id } })).ownerId).toBe(b.id);
    expect(await t.db.followUpTask.count({ where: { contactId: contact.id, userId: b.id, state: "OPEN", kind: "NEW_LEAD" } })).toBe(1);
    expect(await t.db.followUpTask.count({ where: { contactId: contact.id, userId: a.id } })).toBe(0);
  });

  it("never moves a number another rep already owned (EXISTING_OWNER) when Sales OS reassigns the lead", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const [owner, a, b] = await Promise.all([
      t.db.user.create({ data: { email: uniqueEmail("sosx") } }),
      t.db.user.create({ data: { email: uniqueEmail("sosa") } }),
      t.db.user.create({ data: { email: uniqueEmail("sosb") } }),
    ]);
    const mobile = randomMobile();
    const contact = await t.db.contact.create({ data: { phoneE164: `+91${mobile}`, ownerId: owner.id, name: "Owned" } });
    const fake = new FakeSalesOs();
    fake.reps = [
      { key: "ra", name: "A", email: a.email },
      { key: "rb", name: "B", email: b.email },
    ];
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "Owned", phone: `+91${mobile}` }, research: null });
    fake.open = [{ leadId, tier: "A", rep: "ra", assignedAt: new Date().toISOString() }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce();
    const ev = await t.db.leadEvent.findFirstOrThrow({ where: { externalId: leadId } });
    expect(ev.status).toBe("EXISTING_OWNER");
    fake.open = [{ leadId, tier: "A", rep: "rb", assignedAt: new Date().toISOString() }];
    const s = await loop.runOnce();
    expect(s.lastRun?.moved).toBe(0);
    expect((await t.db.contact.findUniqueOrThrow({ where: { id: contact.id } })).ownerId).toBe(owner.id);
    expect((await t.db.leadEvent.findUniqueOrThrow({ where: { id: ev.id } })).status).toBe("EXISTING_OWNER");
  });

  it("does nothing while switched off", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: false, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const fake = new FakeSalesOs();
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const s = await loop.runOnce();
    expect(s.lastRunAt).toBeNull();
  });
});

describe("Sales OS rate limits and refusals", () => {
  const on = () => saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });

  it("a user Sales OS refused is asked again only after recheckUnknownHours, or at once after a Sales OS event", async () => {
    await on();
    const [rep, office] = await Promise.all([
      t.db.user.create({ data: { email: uniqueEmail("sosrep") } }),
      t.db.user.create({ data: { email: uniqueEmail("sosoffice") } }),
    ]);
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "kr", name: "Rep", email: rep.email }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const asked = (u: { email: string }) => fake.mineCalls.get(u.email.toLowerCase()) ?? 0;
    await loop.runOnce();
    expect(asked(office)).toBe(1);
    expect(asked(rep)).toBe(1);
    // Next pass: the rep is asked again, the user Sales OS refused is not (still counted as not in Sales OS).
    const s = await loop.runOnce();
    expect(asked(rep)).toBe(2);
    expect(asked(office)).toBe(1);
    expect(s.lastRun?.notInSalesOs).toBeGreaterThanOrEqual(1);
    // A Sales OS event (maybe this person just became a rep) asks everyone again.
    loop.notify();
    await new Promise((r) => setTimeout(r, 400));
    expect(asked(office)).toBe(2);
    // 0 hours: asked on every pass.
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234", recheckUnknownHours: 0 });
    const every = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await every.runOnce();
    await every.runOnce();
    expect(asked(office)).toBe(4);
    await on();
  });

  it("the proxy's 404 page while Sales OS restarts doesn't mark anyone as not in Sales OS: reps are held and asked on the next pass", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sosdown") } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "dn", name: "Rep", email: rep.email }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const asked = () => fake.mineCalls.get(rep.email.toLowerCase()) ?? 0;
    await loop.runOnce();
    expect(asked()).toBe(1);
    fake.down = true;
    const s = await loop.runOnce();
    expect(asked()).toBe(2);
    expect(s.lastError).toBeNull();
    expect(s.reps.map((r) => r.key)).toContain("dn");
    // Sales OS is back: the rep is asked on the very next pass, not hours later.
    fake.down = false;
    await loop.runOnce();
    expect(asked()).toBe(3);
  });

  it("a refusal only counts as Sales OS's own when it came as Sales OS's JSON", async () => {
    const page = new SalesOsClient({ baseUrl: "https://sales.example.com", apiKey: "k" }, async () =>
      new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain" } }),
    );
    await expect(page.mine("a@b.c")).rejects.toMatchObject({ status: 404, fromSalesOs: false });
    const own = new SalesOsClient({ baseUrl: "https://sales.example.com", apiKey: "k" }, async () =>
      new Response(JSON.stringify({ error: "forbidden" }), { status: 403, headers: { "content-type": "application/json" } }),
    );
    await expect(own.mine("a@b.c")).rejects.toMatchObject({ status: 403, fromSalesOs: true });
  });

  it("a lead whose number another rep owns stays with that rep, and Sales OS is asked (once) to hand it over", async () => {
    await on();
    const [holder, owner] = await Promise.all([
      t.db.user.create({ data: { email: uniqueEmail("soshold") } }),
      t.db.user.create({ data: { email: uniqueEmail("sosown") } }),
    ]);
    const mobile = randomMobile();
    await t.db.contact.create({ data: { phoneE164: `+91${mobile}`, name: "Owned", ownerId: owner.id } });
    const fake = new FakeSalesOs();
    fake.reps = [
      { key: "hd", name: "Holder", email: holder.email },
      { key: "ow", name: "Owner", email: owner.email },
    ];
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "Owned lead", phone: `+91${mobile}` }, research: null });
    fake.open = [{ leadId, tier: "A", rep: "hd", assignedAt: new Date().toISOString() }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const s = await loop.runOnce();
    expect(s.lastRun?.handedOver).toBe(1);
    expect(fake.handovers).toEqual([{ leadId, rep: owner.email, reason: `Number owned by another dialer rep: ${owner.email}`, actAs: holder.email }]);
    const ev = await t.db.leadEvent.findFirstOrThrow({ where: { externalId: leadId } });
    expect(ev).toMatchObject({ status: "EXISTING_OWNER", assignedToId: owner.id });
    expect((ev.payload as { handover?: { ok: boolean } }).handover?.ok).toBe(true);
    await loop.runOnce();
    expect(fake.handovers).toHaveLength(1);
    // Now Sales OS lists it with the owner, with its clock: the owner gets the countdown; once Sales OS stops listing it
    // (called outside UIC), the clock stops.
    const due = new Date(Date.now() + 15 * 60_000).toISOString();
    fake.open = [{ leadId, tier: "A", rep: "ow", assignedAt: new Date().toISOString(), slaDueAt: due, reassignAt: due }];
    await loop.runOnce();
    expect((await t.db.leadEvent.findUniqueOrThrow({ where: { id: ev.id } })).slaDueAt).not.toBeNull();
    fake.open = [];
    await loop.runOnce();
    expect((await t.db.leadEvent.findUniqueOrThrow({ where: { id: ev.id } })).slaDueAt).toBeNull();
    fake.open = [];

    // Refused (the owner isn't a Sales OS rep): kept on the event and not asked again.
    const m2 = randomMobile();
    await t.db.contact.create({ data: { phoneE164: `+91${m2}`, name: "Owned 2", ownerId: owner.id } });
    const l2 = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(l2, { lead: { id: l2, lastName: "Owned lead 2", phone: `+91${m2}` }, research: null });
    const due2 = new Date(Date.now() + 15 * 60_000).toISOString();
    fake.open.push({ leadId: l2, tier: "A", rep: "hd", assignedAt: new Date().toISOString(), slaDueAt: due2, reassignAt: due2 });
    fake.handoverStatus = 400;
    await loop.runOnce();
    await loop.runOnce();
    expect(fake.handovers.filter((h) => h.leadId === l2)).toHaveLength(1);
    const ev2 = await t.db.leadEvent.findFirstOrThrow({ where: { externalId: l2 } });
    expect((ev2.payload as { handover?: { ok: boolean; error?: string } }).handover).toMatchObject({ ok: false, error: "400 unknown_rep" });
    // Sales OS keeps it with the holder: that clock isn't the owner's (no countdown or manager alert for them).
    expect(ev2).toMatchObject({ slaDueAt: null, reassignAt: null });
  });

  it("while Sales OS has its call timers paused, filed leads carry no call-by or move time; they come back when it resumes", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sospause") } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "pz", name: "P", email: rep.email }];
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "Paused", phone: `+91${randomMobile()}` }, research: null });
    const due = new Date(Date.now() + 15 * 60_000).toISOString();
    fake.open = [{ leadId, tier: "A", rep: "pz", assignedAt: new Date().toISOString(), slaDueAt: due, reassignAt: due }];
    fake.paused = true;
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    expect((await loop.runOnce()).lastRun?.timersPaused).toBe(true);
    expect(await t.db.leadEvent.findFirstOrThrow({ where: { externalId: leadId } })).toMatchObject({ slaDueAt: null, reassignAt: null });
    fake.paused = false;
    await loop.runOnce();
    expect((await t.db.leadEvent.findFirstOrThrow({ where: { externalId: leadId } })).slaDueAt?.toISOString()).toBe(due);
  });

  it("Today shows new Sales OS leads created this month by default; older ones wait behind the filter", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sosage") } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "ag", name: "Age", email: rep.email }];
    const mk = (name: string, createdAt: string | undefined) => {
      const leadId = `zl_${randomUUID().slice(0, 8)}`;
      fake.leads.set(leadId, { lead: { id: leadId, lastName: name, phone: `+91${randomMobile()}` }, research: null });
      fake.open.push({ leadId, tier: "A", rep: "ag", assignedAt: new Date().toISOString(), ...(createdAt ? { createdAt } : {}) });
    };
    const now = new Date();
    const old = new Date(now.getTime() - 400 * 24 * 3600_000).toISOString();
    mk("Fresh", now.toISOString());
    mk("Last year", old);
    mk("No date", undefined);
    await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
    const today = (leads?: "month" | "3months" | "all") => followUpsToday(deps(), rep.id, now, { v2: true, leads });
    const def = await today();
    expect(def.leadAge).toBe("month");
    expect(def.items.map((i) => i.name).sort()).toEqual(["Fresh", "No date"]);
    expect(def.olderLeads).toBe(1);
    expect((await today("all")).items.map((i) => i.name).sort()).toEqual(["Fresh", "Last year", "No date"]);
    // Through the phone route, and the admin's default from Settings.
    await saveSalesOsSettings(t.db, { ...(await getSalesOsSettings(t.db, { fresh: true })), todayLeadAge: "all" });
    expect((await today()).olderLeads).toBe(0);
    await on();
  });

  it("only leads still Untouched in Zoho show as new leads; Not Reachable / Follow-up ones are filed but left off", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sosuntouched") } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "ut", name: "U", email: rep.email }];
    const mk = (name: string, rawStatus?: string) => {
      const leadId = `zl_${randomUUID().slice(0, 8)}`;
      fake.leads.set(leadId, { lead: { id: leadId, lastName: name, phone: `+91${randomMobile()}`, ...(rawStatus ? { rawStatus } : {}) }, research: null });
      fake.open.push({ leadId, tier: "A", rep: "ut", assignedAt: new Date().toISOString(), createdAt: new Date().toISOString() });
    };
    mk("Fresh", "Untouched Lead");
    mk("CNR", "Not Reachable");
    mk("Chasing", "Follow-up");
    mk("Unknown");
    await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
    const r = await followUpsToday(deps(), rep.id, new Date(), { v2: true });
    expect(r.items.map((i) => i.name).sort()).toEqual(["Fresh", "Unknown"]);
    expect(r.notNewLeads).toBe(2);
    expect(await t.db.leadEvent.count({ where: { externalId: { in: fake.open.map((a) => a.leadId) } } })).toBe(4);
    await saveSalesOsSettings(t.db, { ...(await getSalesOsSettings(t.db, { fresh: true })), onlyUntouched: false });
    expect((await followUpsToday(deps(), rep.id, new Date(), { v2: true })).items).toHaveLength(4);
    await on();

    // "Fresh" is moved on in Zoho (called outside UIC): read again after a while, it stops counting as new.
    const fresh = [...fake.leads.values()].find((l) => l.lead.lastName === "Fresh")!;
    fresh.lead = { ...fresh.lead, rawStatus: "Not Reachable" };
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce(new Date(Date.now() + 10 * 60_000)); // too soon: not read again
    expect((await followUpsToday(deps(), rep.id, new Date(), { v2: true })).items.map((i) => i.name)).toContain("Fresh");
    await loop.runOnce(new Date(Date.now() + 3 * 60 * 60_000));
    expect((await followUpsToday(deps(), rep.id, new Date(), { v2: true })).items.map((i) => i.name)).toEqual(["Unknown"]);
  });

  it("a rep over their own limit is skipped until Retry-After and keeps their list; the other reps go on", async () => {
    await on();
    const [a, b] = await Promise.all([
      t.db.user.create({ data: { email: uniqueEmail("sosla") } }),
      t.db.user.create({ data: { email: uniqueEmail("soslb") } }),
    ]);
    const fake = new FakeSalesOs();
    fake.reps = [
      { key: "la", name: "A", email: a.email },
      { key: "lb", name: "B", email: b.email },
    ];
    const at = new Date(Date.now() + 3 * 3600_000).toISOString();
    fake.callbacks = [{ leadId: "cb-a", tier: "A", rep: "la", assignedAt: new Date().toISOString(), callbackAt: at }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce();
    expect(loop.callbacksFor(a.id)?.items.map((c) => c.leadId)).toEqual(["cb-a"]);

    // A is now over their own limit; B gets a new lead.
    fake.limited.add(a.email.toLowerCase());
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "B lead", phone: `+91${mobile}` }, research: null });
    fake.open = [{ leadId, tier: "A", rep: "lb", assignedAt: new Date().toISOString() }];
    const s = await loop.runOnce();
    expect(s.lastError).toBeNull();
    expect(s.lastRun?.held).toBe(1);
    expect(s.reps.map((r) => r.key).sort()).toEqual(["la", "lb"]);
    expect(loop.callbacksFor(a.id)?.items.map((c) => c.leadId)).toEqual(["cb-a"]);
    expect((await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${mobile}` } })).ownerId).toBe(b.id);

    // Within Retry-After A isn't asked again.
    const asked = fake.mineCalls.get(a.email.toLowerCase());
    await loop.runOnce();
    expect(fake.mineCalls.get(a.email.toLowerCase())).toBe(asked);
  });

  it("several reps limited in a row means the key's own ceiling: the pass stops", async () => {
    await on();
    const users = await Promise.all([1, 2, 3].map(() => t.db.user.create({ data: { email: uniqueEmail("soscap") } })));
    const fake = new FakeSalesOs();
    fake.reps = users.map((u, i) => ({ key: `cap${i}`, name: `C${i}`, email: u.email }));
    for (const u of users) fake.limited.add(u.email.toLowerCase());
    const s = await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
    expect(s.lastError).toMatch(/rate limit/);
  });

  it("an outcome Sales OS refuses because the lead is another rep's now (403) is not sent again", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sos403") } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "r403", name: "R", email: rep.email }];
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "Taken", phone: `+91${mobile}` }, research: null });
    fake.open = [{ leadId, tier: "A", rep: "r403", assignedAt: new Date().toISOString() }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce();
    const contact = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${mobile}` } });
    const call = await t.db.call.create({
      data: { userId: rep.id, phoneE164: contact.phoneE164, direction: "OUTGOING", startedAt: new Date(), durationS: 30, originalSha256: randomUUID() },
    });
    await loop.runOnce();
    await t.db.activity.create({
      data: { clientId: randomUUID(), contactId: contact.id, userId: rep.id, type: "CALL", outcome: "NO_ANSWER", callId: call.id, occurredAt: new Date() },
    });
    fake.outcomeStatus = 403;
    const before = fake.outcomeTries;
    await loop.sendOnce();
    await loop.sendOnce();
    expect(fake.outcomeTries).toBe(before + 1);
    expect(await t.db.salesOsCallPush.findUnique({ where: { callId: call.id } })).toMatchObject({ outcome: "no_answer", outcomeError: null });

    // Accepted outcomes name the call (the id our call log sent).
    fake.outcomeStatus = null;
    const call2 = await t.db.call.create({
      data: { userId: rep.id, phoneE164: contact.phoneE164, direction: "OUTGOING", startedAt: new Date(), durationS: 40, originalSha256: randomUUID() },
    });
    await loop.sendOnce();
    await t.db.activity.create({
      data: { clientId: randomUUID(), contactId: contact.id, userId: rep.id, type: "CALL", outcome: "INTERESTED", callId: call2.id, occurredAt: new Date() },
    });
    await loop.sendOnce();
    expect(fake.outcomes.at(-1)).toMatchObject({ leadId, outcome: "connected", callId: call2.id });

    // A 0 s call (hung up before the lead answered): "Interested" goes as "no answer"; a callback time still goes.
    const call3 = await t.db.call.create({
      data: { userId: rep.id, phoneE164: contact.phoneE164, direction: "OUTGOING", startedAt: new Date(), durationS: 0, originalSha256: randomUUID() },
    });
    await loop.sendOnce();
    const a3 = await t.db.activity.create({
      data: { clientId: randomUUID(), contactId: contact.id, userId: rep.id, type: "CALL", outcome: "INTERESTED", callId: call3.id, occurredAt: new Date() },
    });
    await loop.sendOnce();
    expect(fake.outcomes.at(-1)).toMatchObject({ leadId, outcome: "no_answer", callId: call3.id });
    const at = new Date(Date.now() + 2 * 3600_000);
    await t.db.activity.update({ where: { id: a3.id }, data: { outcome: "CALL_BACK", followUpAt: at } });
    await t.db.activity.create({
      data: { clientId: randomUUID(), contactId: contact.id, userId: rep.id, type: "CALL", outcome: "CALL_BACK", followUpAt: at, callId: call3.id, occurredAt: new Date() },
    });
    await loop.sendOnce();
    expect(fake.outcomes.at(-1)).toMatchObject({ leadId, outcome: "callback", callbackAt: at.toISOString(), callId: call3.id });
  });

  it("limit \"person\" skips only that rep, even several in a row", async () => {
    await on();
    const users = await Promise.all([1, 2, 3].map(() => t.db.user.create({ data: { email: uniqueEmail("sosper") } })));
    const fake = new FakeSalesOs();
    fake.limitKind = "person";
    fake.reps = users.map((u, i) => ({ key: `per${i}`, name: `P${i}`, email: u.email }));
    for (const u of users) fake.limited.add(u.email.toLowerCase());
    const s = await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
    expect(s.lastError).toBeNull();
    expect(s.lastRun?.held).toBeGreaterThanOrEqual(3);
  });

  it("limit \"key\" stops the pass and pauses every Sales OS read until Retry-After", async () => {
    await on();
    const user = await t.db.user.create({ data: { email: uniqueEmail("soskey") } });
    const fake = new FakeSalesOs();
    fake.limitKind = "key";
    fake.reps = [{ key: "k1", name: "K", email: user.email }];
    fake.limited.add(user.email.toLowerCase());
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const s = await loop.runOnce();
    expect(s.lastError).toMatch(/rate limit/);
    const asked = [...fake.mineCalls.values()].reduce((a, b) => a + b, 0);
    fake.limited.clear();
    await loop.runOnce();
    expect([...fake.mineCalls.values()].reduce((a, b) => a + b, 0)).toBe(asked);
    expect(loop.status.lastError).toMatch(/rate limit/);
  });

  it("Day view Done / Snooze also clear / move the callback in Sales OS (as the rep); a refusal keeps the dialer's mark", async () => {
    await on();
    const email = uniqueEmail("soscbw");
    const rep = await t.db.user.create({ data: { email } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "cbw", name: "W", email }];
    const at = new Date(Date.now() + 2 * 3600_000);
    const [a, b] = [`zl_${randomUUID().slice(0, 8)}`, `zl_${randomUUID().slice(0, 8)}`];
    fake.callbacks = [a, b].map((leadId) => ({ leadId, tier: "A", rep: "cbw", assignedAt: new Date().toISOString(), callbackAt: at.toISOString() }));
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce();
    const d = { ...deps(), salesOs: loop } as unknown as Deps;
    const now = new Date();

    const soon = new Date(now.getTime() + 3600_000);
    expect(await markCallback(d, rep.id, a, { action: "snooze", until: soon.toISOString() }, now)).toEqual({ ok: true, salesOs: true });
    expect(await markCallback(d, rep.id, b, { action: "done" }, now)).toEqual({ ok: true, salesOs: true });
    expect(fake.callbackWrites).toEqual([
      { leadId: a, callbackAt: soon.toISOString(), actAs: email },
      { leadId: b, callbackAt: null, actAs: email },
    ]);

    // Sales OS refuses (e.g. no longer a callback): the dialer's own mark still applies.
    fake.callbackStatus = 409;
    expect(await markCallback(d, rep.id, a, { action: "done" }, now)).toEqual({ ok: true, salesOs: false });
    expect((await dayPlan(d, rep.id, now, loop.callbacksFor(rep.id))).items.some((i) => i.key === `salesos:${a}`)).toBe(false);
  });
});

describe("Sales OS speed-to-lead", () => {
  const on = (o: Partial<ReturnType<typeof defaultsSalesOs>> = {}) =>
    saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234", ...o });

  async function filed(fake: FakeSalesOs, rep: { id: string; email: string }, key: string, times: { slaDueAt?: string; reassignAt?: string }) {
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, firstName: "Asha", lastName: "Rao", company: "Rao Exports", phone: `+91${mobile}` }, research: null });
    fake.open.push({ leadId, tier: "A", rep: key, assignedAt: new Date().toISOString(), ...times });
    return { leadId, phone: `+91${mobile}` };
  }

  it("keeps Sales OS's call-by / reassign times on the lead and shows them (with the reminder time) in Today", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sossla") } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "sla1", name: "S", email: rep.email }];
    const due = new Date(Date.now() + 5 * 60_000);
    const away = new Date(Date.now() + 60 * 60_000);
    const { leadId } = await filed(fake, rep, "sla1", { slaDueAt: due.toISOString(), reassignAt: away.toISOString() });
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce();
    const ev = await t.db.leadEvent.findFirstOrThrow({ where: { externalId: leadId } });
    expect(ev.slaDueAt?.getTime()).toBe(due.getTime());
    expect(ev.reassignAt?.getTime()).toBe(away.getTime());
    const item = (await followUpsToday(deps(), rep.id, new Date(), { v2: true })).items.find((i) => i.kind === "NEW_LEAD")!;
    expect(item).toMatchObject({ slaDueAt: due, reassignAt: away, remindAt: due });

    // Sales OS moves the clock: the next pass picks it up. Reminders off: no remindAt.
    const later = new Date(due.getTime() + 10 * 60_000);
    fake.open[0]!.slaDueAt = later.toISOString();
    await loop.runOnce();
    expect((await t.db.leadEvent.findUniqueOrThrow({ where: { id: ev.id } })).slaDueAt?.getTime()).toBe(later.getTime());
    await on({ leadReminder: false });
    const off = (await followUpsToday(deps(), rep.id, new Date(), { v2: true })).items.find((i) => i.kind === "NEW_LEAD")!;
    expect(off).toMatchObject({ slaDueAt: later, remindAt: null });
  });

  it("alerts the channel once for a lead still not called before Sales OS takes it away; a called lead gets none", async () => {
    await on();
    const manager = await t.db.user.create({ data: { email: uniqueEmail("sosmgr"), name: "Mona Manager" } });
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sosalert"), name: "Ravi Rep", managerId: manager.id } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "al1", name: "R", email: rep.email }];
    const now = new Date();
    // Taken away in 4 min (alert 5 min before: due now); another in 30 min (not yet); a third called already.
    const soon = await filed(fake, rep, "al1", { reassignAt: new Date(now.getTime() + 4 * 60_000).toISOString() });
    await filed(fake, rep, "al1", { reassignAt: new Date(now.getTime() + 30 * 60_000).toISOString() });
    const called = await filed(fake, rep, "al1", { reassignAt: new Date(now.getTime() + 3 * 60_000).toISOString() });
    await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce(now);
    await t.db.followUpTask.updateMany({ where: { userId: rep.id, phoneE164: called.phone }, data: { state: "DONE", doneAt: now } });

    const sent: string[] = [];
    const s = await getSalesOsSettings(t.db, { fresh: true });
    // The channel refuses first: retried next time.
    expect(await leadAlerts(deps(), async () => false, s, now)).toBe(0);
    expect(await leadAlerts(deps(), async (m) => (sent.push(m), true), s, now)).toBe(1);
    expect(sent[0]).toMatch(/^Sales OS lead not called yet: Asha Rao \(Rao Exports\), given to Ravi Rep\. Sales OS takes it away at .* \(in 4 min\)\. Manager: Mona Manager\.$/);
    expect((await t.db.leadEvent.findFirstOrThrow({ where: { externalId: soon.leadId } })).slaAlertedAt).not.toBeNull();
    // Once only.
    expect(await leadAlerts(deps(), async (m) => (sent.push(m), true), s, new Date(now.getTime() + 60_000))).toBe(0);
    // Switched off: nothing.
    expect(await leadAlerts(deps(), async (m) => (sent.push(m), true), { ...s, leadManagerAlert: false }, new Date(now.getTime() + 25 * 60_000))).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("a lead called outside UIC (it leaves Sales OS's open list) loses its clock: no countdown, no manager alert", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sosgone"), name: "Gita Rep" } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "gn1", name: "G", email: rep.email }];
    const now = new Date();
    const due = new Date(now.getTime() + 2 * 60_000);
    const away = new Date(now.getTime() + 8 * 60_000);
    const { leadId } = await filed(fake, rep, "gn1", { slaDueAt: due.toISOString(), reassignAt: away.toISOString() });
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce(now);
    // Called from Sales OS / the Zoho app: Sales OS drops it from open[].
    fake.open = [];
    await loop.runOnce(now);
    const ev = await t.db.leadEvent.findFirstOrThrow({ where: { externalId: leadId } });
    expect(ev).toMatchObject({ slaDueAt: null, reassignAt: null });
    const s = await getSalesOsSettings(t.db, { fresh: true });
    expect(await leadAlerts(deps(), async () => true, s, now)).toBe(0);
    const item = (await followUpsToday(deps(), rep.id, now, { v2: true })).items.find((i) => i.kind === "NEW_LEAD")!;
    expect(item.remindAt ?? null).toBeNull();
    expect(item.slaDueAt ?? null).toBeNull();
  });

  it("a lead without times (timers paused): the 'not called yet' alarm stops once it leaves the open list, and is back if listed again", async () => {
    await on();
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sospaused"), name: "Hema Rep" } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "ps1", name: "H", email: rep.email }];
    await filed(fake, rep, "ps1", {});
    const listed = [...fake.open];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    const remindAt = async () => (await followUpsToday(deps(), rep.id, new Date(), { v2: true })).items.find((i) => i.kind === "NEW_LEAD")!.remindAt ?? null;
    await loop.runOnce();
    expect(await remindAt()).not.toBeNull();
    fake.open = [];
    await loop.runOnce();
    expect(await remindAt()).toBeNull();
    fake.open = listed;
    await loop.runOnce();
    expect(await remindAt()).not.toBeNull();
  });
});

describe("Sales OS event webhook", () => {
  it("needs the token; settings saves can't set it; 'closed' closes the lead's open task; notify files a new lead at once", async () => {
    const put = (payload: object) => t.app.inject({ method: "PUT", url: "/api/settings/salesos", headers: admin, payload });
    expect((await put({ webhookTokenHash: "a".repeat(64) })).statusCode).toBe(400);
    const made = await t.app.inject({ method: "POST", url: "/api/settings/salesos/webhook-token", headers: admin });
    expect(made.statusCode).toBe(200);
    const { token } = made.json() as { token: string };
    expect(token).toMatch(/^uic_/);
    const view = (await t.app.inject({ method: "GET", url: "/api/settings/salesos", headers: admin })).json();
    expect(view.settings.webhookToken).toEqual({ set: true, hint: null });
    expect(view.settings.usesKey).toBe(true);
    expect(JSON.stringify(view)).not.toContain(token);
    expect(view.webhookUrl).toMatch(/\/v1\/sales-os\/events$/);

    const post = (tok: string, payload: object) =>
      t.app.inject({ method: "POST", url: "/v1/sales-os/events", headers: { authorization: `Bearer ${tok}` }, payload });
    expect((await post("uics_wrong", {})).statusCode).toBe(401);
    await saveSalesOsSettings(t.db, {
      ...(await import("../src/adminSettings/salesOs.js").then((m) => m.getSalesOsSettings(t.db, { fresh: true }))),
      enabled: true,
      baseUrl: "https://sales.example.com",
      apiKey: "sos_live_abcdefghij1234",
    });

    // A filed lead whose task is still open: "closed" closes it.
    const rep = await t.db.user.create({ data: { email: uniqueEmail("sosev") } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "rev", name: "Ev", email: rep.email }];
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "Event", phone: `+91${mobile}` }, research: null });
    fake.open = [{ leadId, tier: "B", rep: "rev", assignedAt: new Date().toISOString() }];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    // notify() alone files it, within a fraction of a second.
    loop.notify();
    const t0 = Date.now();
    while (Date.now() - t0 < 3000 && !(await t.db.contact.findUnique({ where: { phoneE164: `+91${mobile}` } }))) await new Promise((r) => setTimeout(r, 50));
    const contact = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${mobile}` } });
    expect(await t.db.followUpTask.count({ where: { contactId: contact.id, state: "OPEN" } })).toBe(1);

    const res = await post(token, { event: "closed", leadId });
    expect(res.statusCode).toBe(202);
    expect(await t.db.followUpTask.count({ where: { contactId: contact.id, state: "OPEN" } })).toBe(0);
  });
});

describe("Sales OS leads switched off", () => {
  it("hides Sales OS leads already on a rep's Today list, and shows them again when switched back on", async () => {
    const { followUpsToday } = await import("../src/activity/followups.js");
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const rep = await t.db.user.create({ data: { email: uniqueEmail("soshide"), name: "Rep Hide" } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "rh", name: "Rep Hide", email: rep.email }];
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.open = [{ leadId, tier: "A", rep: "rh", assignedAt: new Date().toISOString() }];
    fake.leads.set(leadId, { lead: { id: leadId, firstName: "Hidden", lastName: "Lead", phone: `+91 ${randomMobile()}` }, research: null });
    await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
    const names = async () => (await followUpsToday(deps(), rep.id, new Date(), { v2: true })).items.map((i) => i.name);
    try {
      expect(await names()).toContain("Hidden Lead");
      await saveSalesOsSettings(t.db, { ...(await getSalesOsSettings(t.db, { fresh: true })), importLeads: false });
      expect(await names()).not.toContain("Hidden Lead");
      await saveSalesOsSettings(t.db, { ...(await getSalesOsSettings(t.db, { fresh: true })), importLeads: true });
      expect(await names()).toContain("Hidden Lead");
    } finally {
      await saveSalesOsSettings(t.db, defaultsSalesOs());
    }
  });

  it("off for everyone, a rep picked in Settings still gets (and sees) their own leads; the others' leads are not added", async () => {
    const [tester, other] = await Promise.all([
      t.db.user.create({ data: { email: uniqueEmail("sostester"), name: "Tester" } }),
      t.db.user.create({ data: { email: uniqueEmail("sosother"), name: "Other" } }),
    ]);
    const fake = new FakeSalesOs();
    fake.reps = [
      { key: "tt", name: "Tester", email: tester.email },
      { key: "ot", name: "Other", email: other.email },
    ];
    const [m1, m2] = [randomMobile(), randomMobile()];
    const [l1, l2] = [`zl_${randomUUID().slice(0, 8)}`, `zl_${randomUUID().slice(0, 8)}`];
    fake.leads.set(l1, { lead: { id: l1, firstName: "Test", lastName: "Lead", phone: `+91${m1}` }, research: null });
    fake.leads.set(l2, { lead: { id: l2, firstName: "Real", lastName: "Lead", phone: `+91${m2}` }, research: null });
    fake.open = [
      { leadId: l1, tier: "A", rep: "tt", assignedAt: new Date().toISOString() },
      { leadId: l2, tier: "A", rep: "ot", assignedAt: new Date().toISOString() },
    ];
    const base = { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234", importLeads: false };
    try {
      // Saved through Settings, as an admin does.
      await saveSalesOsSettings(t.db, base);
      const put = await t.app.inject({ method: "PUT", url: "/api/settings/salesos", headers: admin, payload: { importOnlyFor: [tester.id] } });
      expect(put.statusCode).toBe(200);
      expect(put.json().settings.importOnlyFor).toEqual([tester.id]);
      await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
      expect((await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${m1}` } })).ownerId).toBe(tester.id);
      expect(await t.db.contact.findUnique({ where: { phoneE164: `+91${m2}` } })).toBeNull();
      const names = async (id: string) => (await followUpsToday(deps(), id, new Date(), { v2: true })).items.map((i) => i.name);
      expect(await names(tester.id)).toContain("Test Lead");
      expect((await dayPlan(deps(), tester.id, new Date(), null, null)).salesOs.state).not.toBe("off");
      expect((await dayPlan(deps(), other.id, new Date(), null, null)).salesOs.state).toBe("off");
      // A lead filed to Other while it was on for everyone is hidden from them once only Tester is picked.
      await saveSalesOsSettings(t.db, { ...base, importLeads: true });
      await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
      expect(await names(other.id)).toContain("Real Lead");
      await saveSalesOsSettings(t.db, { ...base, importOnlyFor: [tester.id] });
      expect(await names(other.id)).not.toContain("Real Lead");
      expect(await names(tester.id)).toContain("Test Lead");
    } finally {
      await saveSalesOsSettings(t.db, defaultsSalesOs());
    }
  });
});

describe("Sales OS calls when leads aren't added here", () => {
  it("a Sales OS rep's call to a number with no lead here still goes to Sales OS (no lead id) for it to match; unknown numbers aren't sent again; non-reps' calls stay here", async () => {
    const [rep, outsider] = await Promise.all([
      t.db.user.create({ data: { email: uniqueEmail("sosnolead"), name: "Rep" } }),
      t.db.user.create({ data: { email: uniqueEmail("sosnotrep"), name: "Not a rep" } }),
    ]);
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "nl", name: "Rep", email: rep.email }];
    const [known, unknown] = [`+91${randomMobile()}`, `+91${randomMobile()}`];
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.phoneLeads.set(known, leadId);
    const mk = (userId: string, phoneE164: string) =>
      t.db.call.create({ data: { userId, phoneE164, direction: "OUTGOING", startedAt: new Date(), durationS: 30, originalSha256: randomUUID() } });
    const [c1, c2, c3] = [await mk(rep.id, known), await mk(rep.id, unknown), await mk(outsider.id, known)];
    // Leads are not added for anyone (the live setting on 21 Dec 2026).
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234", importLeads: false });
    try {
      const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
      await loop.runOnce();
      expect(fake.pushed.find((p) => p.callId === c1.id)).toEqual({ callId: c1.id, phone: known, startedAt: c1.startedAt.toISOString(), durationSec: 30, rep: "nl" });
      expect(await t.db.salesOsCallPush.findUnique({ where: { callId: c1.id } })).toMatchObject({ status: "SENT", salesOsLeadId: leadId });
      expect(await t.db.salesOsCallPush.findUnique({ where: { callId: c2.id } })).toMatchObject({ status: "NO_LEAD" });
      expect(fake.pushed.some((p) => p.callId === c3.id)).toBe(false);
      await loop.runOnce();
      expect(fake.pushed.filter((p) => p.callId === c1.id || p.callId === c2.id)).toHaveLength(2);
    } finally {
      await saveSalesOsSettings(t.db, defaultsSalesOs());
    }
  });
});

describe("Sales OS research on the phone", () => {
  it("Today items carry a heads-up brief and by-phone returns the research", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const email = uniqueEmail("sosphone");
    const phone = await t.loginDevice(email);
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "rph", name: "Ph", email }];
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, {
      lead: { id: leadId, lastName: "Brief", phone: `+91${mobile}` },
      research: { lastDone: { data: { outreach: { openingLine: "Saw your US launch." } } } },
    });
    fake.open = [{ leadId, tier: "A", tierReason: "CFO at a US subsidiary", rep: "rph", assignedAt: new Date().toISOString() }];
    await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();

    const today = (await t.app.inject({ method: "GET", url: "/v1/followups/today?v=2", headers: phone.headers })).json();
    const item = today.items.find((i: { phoneE164: string }) => i.phoneE164 === `+91${mobile}`);
    expect(item.brief).toBe("Sales OS · Tier A\nWhy: CFO at a US subsidiary\nSay: Saw your US launch.");

    const byPhone = (await t.app.inject({ method: "GET", url: `/v1/contacts/by-phone?phone=%2B91${mobile}`, headers: phone.headers })).json();
    expect(byPhone.salesOs).toMatchObject({ leadId, tier: "A" });
    expect(byPhone.salesOs.text).toContain("Say: Saw your US launch.");
  });
});

describe("Sales OS research on the desktop", () => {
  it("contact page and /sales-os return the research to the owner, not to another rep", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const email = uniqueEmail("sosdesk");
    await t.db.user.create({ data: { email, name: "Desk Rep" } });
    const fake = new FakeSalesOs();
    fake.reps = [{ key: "rdk", name: "Desk", email }];
    const mobile = randomMobile();
    const leadId = `zl_${randomUUID().slice(0, 8)}`;
    fake.leads.set(leadId, { lead: { id: leadId, lastName: "Desk", phone: `+91${mobile}` }, research: { lastDone: { data: { outreach: { openingLine: "Hello Texas." } } } } });
    fake.open = [{ leadId, tier: "B", rep: "rdk", assignedAt: new Date().toISOString() }];
    await new SalesOsLoop(deps(), { clientFor: () => fake.asClient() }).runOnce();
    const contact = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${mobile}` } });

    const mine = await t.sessionFor(email);
    const page = (await t.app.inject({ method: "GET", url: `/api/contacts/${contact.id}`, headers: mine })).json();
    expect(page.salesOs).toMatchObject({ leadId, tier: "B" });
    // "Open in Sales OS": the lead's own page; the address follows the setting, and clearing it goes back to the built-in one.
    const linkNow = async () => (await t.app.inject({ method: "GET", url: `/api/contacts/${contact.id}/sales-os`, headers: admin })).json().salesOs.url;
    const setWeb = (webUrl: string | null) => t.app.inject({ method: "PUT", url: "/api/settings/salesos", headers: admin, payload: { webUrl } });
    expect(await linkNow()).toBe(`https://leads.usaindiacfo.us/leads/${encodeURIComponent(leadId)}`);
    expect((await setWeb("https://sales.example.com/")).statusCode).toBe(200);
    expect(await linkNow()).toBe(`https://sales.example.com/leads/${encodeURIComponent(leadId)}`);
    expect((await setWeb("javascript:alert(1)")).statusCode).toBe(400);
    expect((await setWeb(null)).statusCode).toBe(200);
    expect(await linkNow()).toBe(`https://leads.usaindiacfo.us/leads/${encodeURIComponent(leadId)}`);
    expect(page.salesOs.text).toContain("Say: Hello Texas.");
    const one = (await t.app.inject({ method: "GET", url: `/api/contacts/${contact.id}/sales-os`, headers: mine })).json();
    expect(one.salesOs.text).toBe(page.salesOs.text);

    const otherEmail = uniqueEmail("sosother");
    await t.db.user.create({ data: { email: otherEmail } });
    const other = await t.app.inject({ method: "GET", url: `/api/contacts/${contact.id}/sales-os`, headers: await t.sessionFor(otherEmail) });
    expect(other.statusCode).toBe(404);
  });
});

describe("Day view", () => {
  it("shows today's follow-ups with the rep's Sales OS callbacks: dialer follow-up wins, a callback replaces the new-lead task", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const email = uniqueEmail("sosday");
    const rep = await t.db.user.create({ data: { email, name: "Day Rep" } });
    const otherEmail = uniqueEmail("sosday2");
    const other = await t.db.user.create({ data: { email: otherEmail } });
    const fake = new FakeSalesOs();
    fake.reps = [
      { key: "rday", name: "Day", email },
      { key: "rday2", name: "Other", email: otherEmail },
    ];
    const now = new Date();
    const { end } = istDay(now);
    const today = new Date(end.getTime() - 60_000).toISOString();
    const tomorrow = new Date(end.getTime() + 3600_000).toISOString();
    const id = () => `zl_${randomUUID().slice(0, 8)}`;
    const [a, b, c, d, e] = [id(), id(), id(), id(), id()];
    const [ma, mb] = [randomMobile(), randomMobile()];
    fake.leads.set(a, { lead: { id: a, lastName: "Alpha", phone: `+91${ma}` }, research: null });
    fake.leads.set(b, { lead: { id: b, lastName: "Bravo", phone: `+91${mb}` }, research: null });
    fake.open = [
      { leadId: a, tier: "A", rep: "rday", assignedAt: now.toISOString() },
      { leadId: b, tier: "B", rep: "rday", assignedAt: now.toISOString() },
    ];
    fake.callbacks = [
      { leadId: a, tier: "A", rep: "rday", assignedAt: now.toISOString(), callbackAt: today },
      { leadId: b, tier: "B", rep: "rday", assignedAt: now.toISOString(), callbackAt: today },
      { leadId: c, tier: "C", rep: "rday", assignedAt: now.toISOString(), callbackAt: today, leadName: "Charlie", company: "Not Filed Ltd" },
      { leadId: d, tier: "A", rep: "rday", assignedAt: now.toISOString(), callbackAt: tomorrow },
      { leadId: e, tier: "A", rep: "rday2", assignedAt: now.toISOString(), callbackAt: today },
    ];
    const loop = new SalesOsLoop(deps(), { clientFor: () => fake.asClient() });
    await loop.runOnce(now);
    const ca = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${ma}` } });
    const cb = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: `+91${mb}` } });
    // The rep moved Bravo's follow-up in the dialer: that time wins over Sales OS's callback.
    const moved = new Date(end.getTime() - 120_000);
    await t.db.contact.update({ where: { id: cb.id }, data: { nextFollowUpAt: moved } });

    const day = await dayPlan(deps(), rep.id, now, loop.callbacksFor(rep.id));
    expect(day.salesOs.state).toBe("ok");
    const keys = day.items.map((i) => i.key);
    expect(day.items.find((i) => i.kind === "SALES_OS_CALLBACK" && i.leadId === a)).toMatchObject({ contactId: ca.id, phoneE164: ca.phoneE164, tier: "A" });
    expect(day.items.some((i) => i.kind === "NEW_LEAD" && i.contactId === ca.id)).toBe(false);
    expect(keys).not.toContain(`salesos:${b}`);
    expect(day.items.find((i) => i.contactId === cb.id && i.kind === "FOLLOW_UP")?.dueAt).toEqual(moved);
    expect(day.items.find((i) => i.key === `salesos:${c}`)).toMatchObject({ contactId: null, phoneE164: null, name: "Charlie", company: "Not Filed Ltd" });
    expect(keys).not.toContain(`salesos:${d}`);
    expect(keys).not.toContain(`salesos:${e}`);
    expect(loop.callbacksFor(other.id)?.items.map((x) => x.leadId)).toEqual([e]);

    // No sync yet: the dialer's own items still come back, flagged. An old sync is flagged as stale.
    const waiting = await dayPlan(deps(), rep.id, now, null);
    expect(waiting.salesOs.state).toBe("waiting");
    expect(waiting.items.some((i) => i.contactId === cb.id)).toBe(true);
    expect((await dayPlan(deps(), rep.id, new Date(now.getTime() + 11 * 60_000), loop.callbacksFor(rep.id))).salesOs.state).toBe("stale");

    // "Add Sales OS leads to Today" off: no Sales OS callbacks either.
    await saveSalesOsSettings(t.db, { ...(await getSalesOsSettings(t.db, { fresh: true })), importLeads: false });
    const hidden = await dayPlan(deps(), rep.id, now, loop.callbacksFor(rep.id));
    expect(hidden.salesOs.state).toBe("off");
    expect(hidden.items.some((i) => i.kind === "SALES_OS_CALLBACK")).toBe(false);

    const res = await t.app.inject({ method: "GET", url: "/api/my/day", headers: await t.sessionFor(email) });
    expect(res.statusCode).toBe(200);
    expect(res.json().items.some((i: { contactId: string }) => i.contactId === cb.id)).toBe(true);
  });

  it("Done and Snooze on a Sales OS callback stay in the dialer; a new Sales OS time shows it again", async () => {
    await saveSalesOsSettings(t.db, { ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234" });
    const email = uniqueEmail("sosmark");
    const rep = await t.db.user.create({ data: { email } });
    const now = new Date();
    const { end } = istDay(now);
    const at = new Date(end.getTime() - 60_000);
    const [a, b] = [`zl_${randomUUID().slice(0, 8)}`, `zl_${randomUUID().slice(0, 8)}`];
    const cbs = (over: Partial<{ a: Date }> = {}) => ({
      items: [
        { leadId: a, leadName: "A", company: null, tier: "A", callbackAt: over.a ?? at },
        { leadId: b, leadName: "B", company: null, tier: "B", callbackAt: at },
      ],
      at: now,
    });
    const keys = async (c = cbs()) => (await dayPlan(deps(), rep.id, now, c)).items.map((i) => i.key);
    expect(await keys()).toEqual(expect.arrayContaining([`salesos:${a}`, `salesos:${b}`]));

    await markCallback(deps(), rep.id, a, { action: "done" }, now, cbs());
    expect(await keys()).not.toContain(`salesos:${a}`);
    // Sales OS sets a new callback time: it shows again.
    const later = new Date(at.getTime() - 30_000);
    expect(await keys(cbs({ a: later }))).toContain(`salesos:${a}`);

    // Snooze within today moves it; past the end of today drops it from today.
    const soon = new Date(now.getTime() + 60_000);
    await markCallback(deps(), rep.id, b, { action: "snooze", until: soon.toISOString() }, now, cbs());
    expect((await dayPlan(deps(), rep.id, now, cbs())).items.find((i) => i.key === `salesos:${b}`)?.dueAt).toEqual(soon);
    await markCallback(deps(), rep.id, b, { action: "snooze", until: new Date(end.getTime() + 3600_000).toISOString() }, now, cbs());
    expect(await keys()).not.toContain(`salesos:${b}`);

    // Not this rep's callback, a past time, or too far ahead: refused.
    await expect(markCallback(deps(), rep.id, "zl_other", { action: "done" }, now, cbs())).rejects.toMatchObject({ statusCode: 404 });
    await expect(markCallback(deps(), rep.id, b, { action: "snooze", until: new Date(now.getTime() - 1000).toISOString() }, now, cbs())).rejects.toMatchObject({ statusCode: 400 });
    await expect(markCallback(deps(), rep.id, b, { action: "snooze", until: new Date(now.getTime() + 8 * 86_400_000).toISOString() }, now, cbs())).rejects.toMatchObject({ statusCode: 400 });

    // Over HTTP without a sync yet (no callbacks known): 404, and the phone route needs a device sign-in.
    const web = await t.app.inject({ method: "POST", url: `/api/my/day/sales-os/${a}`, headers: await t.sessionFor(email), payload: { action: "done" } });
    expect(web.statusCode).toBe(404);
    const phone = await t.loginDevice(uniqueEmail("sosmarkph"));
    expect((await t.app.inject({ method: "GET", url: "/v1/my/day", headers: phone.headers })).statusCode).toBe(200);
  });
});
