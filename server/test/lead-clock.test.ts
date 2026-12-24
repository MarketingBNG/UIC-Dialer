import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defaultsSalesOs, saveSalesOsSettings } from "../src/adminSettings/salesOs.js";
import { applyLateLeadReminders, followUpsToday, type FollowUpItem } from "../src/activity/followups.js";
import { addWorkMinutes, inLeadTeams } from "../src/leads/leadClock.js";
import { leadAlerts, salesOsSource } from "../src/salesos/sync.js";
import type { Deps } from "../src/context.js";
import { setupTestApp } from "./helpers.js";

const H = defaultsSalesOs().leadHours;
/** India time. 24 Dec 2026 is a Thursday, 26 a Saturday, 27 a Sunday. */
const ist = (s: string) => new Date(`${s}:00+05:30`);
const add = (from: string, min: number) => addWorkMinutes(ist(from), min, H).toISOString();

describe("working-time clock", () => {
  it("counts only 10:30 to 19:00, Monday to Saturday", () => {
    expect(add("2026-12-24T11:00", 30)).toBe(ist("2026-12-24T11:30").toISOString());
    expect(add("2026-12-24T02:00", 30)).toBe(ist("2026-12-24T11:00").toISOString()); // night
    expect(add("2026-12-24T18:50", 30)).toBe(ist("2026-12-25T10:50").toISOString()); // runs over closing
    expect(add("2026-12-24T18:30", 30)).toBe(ist("2026-12-24T19:00").toISOString()); // exactly closing
    expect(add("2026-12-24T19:00", 30)).toBe(ist("2026-12-25T11:00").toISOString());
    expect(add("2026-12-26T18:50", 50)).toBe(ist("2026-12-28T11:10").toISOString()); // over a Sunday
    expect(add("2026-12-27T12:00", 50)).toBe(ist("2026-12-28T11:20").toISOString());
    expect(add("2026-12-24T10:30", 600)).toBe(ist("2026-12-25T12:00").toISOString());
  });
  it("matches departments ignoring spaces and capitals", () => {
    expect(inLeadTeams("cfo3", ["CFO 3"])).toBe(true);
    expect(inLeadTeams("CFO 2", ["CFO 3"])).toBe(false);
    expect(inLeadTeams(null, ["CFO 3"])).toBe(false);
  });
  it("a night lead alerts the rep after opening, only with working hours", () => {
    const item = () => ({ kind: "NEW_LEAD", dueAt: ist("2026-12-24T02:00") }) as unknown as FollowUpItem;
    const [a, b] = [item(), item()];
    applyLateLeadReminders([a], 30, ist("2026-12-24T02:01"), H);
    applyLateLeadReminders([b], 30, ist("2026-12-24T02:01"));
    expect(a.remindAt).toEqual(ist("2026-12-24T11:00"));
    expect(b.remindAt).toEqual(ist("2026-12-24T02:30"));
  });
});

describe("manager alert on the dialer's own clock", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  let team: string;
  const deps = () => ({ db: t.db, config: t.config }) as Deps;
  const S = () => ({ ...defaultsSalesOs(), enabled: true, baseUrl: "https://sales.example.com", apiKey: "sos_live_abcdefghij1234", leadTeams: [team] });
  beforeAll(async () => {
    t = await setupTestApp();
  });
  afterAll(async () => {
    await saveSalesOsSettings(t.db, defaultsSalesOs());
    await t.app.close();
    await t.db.$disconnect();
  });
  beforeEach(() => {
    team = `Dept ${randomUUID().slice(0, 8)}`;
  });

  async function lead(given: Date, o: { team?: string; zohoStatus?: string; leftOpenAt?: Date } = {}) {
    const rep = await t.db.user.create({ data: { email: `${randomUUID()}@usaindiacfo.com`, name: "Prateek", team: o.team ?? team } });
    const phoneE164 = `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const contact = await t.db.contact.create({ data: { phoneE164, name: "Venu", ownerId: rep.id } });
    const src = await salesOsSource(deps());
    const event = await t.db.leadEvent.create({
      data: { sourceId: src.id, externalId: randomUUID(), contactId: contact.id, assignedToId: rep.id, status: "ASSIGNED", payload: {}, assignedAt: given, zohoStatus: o.zohoStatus ?? "Untouched Lead", leftOpenAt: o.leftOpenAt ?? null },
    });
    await t.db.followUpTask.create({ data: { userId: rep.id, contactId: contact.id, leadEventId: event.id, phoneE164, kind: "NEW_LEAD", clientId: randomUUID(), occurredAt: given, dueAt: given } });
    return { rep, contact, event, phoneE164 };
  }
  const run = async (now: Date, onCall?: (id: string) => boolean, ok = true) => {
    const sent: string[] = [];
    await leadAlerts(deps(), async (m) => (sent.push(m), ok), S(), now, onCall);
    return sent.filter((m) => m.startsWith("New lead not called yet"));
  };
  const given = ist("2026-12-24T10:35");
  const late = ist("2026-12-24T11:26");

  it("names the lead, the rep and the department head, once, with no Sales OS times", async () => {
    await t.db.user.create({ data: { email: `${randomUUID()}@usaindiacfo.com`, name: "Akshay", team, role: "MANAGER", isHead: true } });
    await lead(given);
    expect(await run(ist("2026-12-24T11:24"))).toEqual([]);
    expect(await run(late)).toEqual(["New lead not called yet: Venu, given to Prateek 50 working minutes ago. Manager: Akshay."]);
    expect(await run(late)).toEqual([]);
  });
  it("waits while the rep is on a call (to any lead), then sends", async () => {
    const { rep } = await lead(given);
    expect(await run(late, (id) => id === rep.id)).toEqual([]);
    expect(await run(late, () => false)).toHaveLength(1);
  });
  it("an outgoing call, even unanswered and from the phone's own dialer, means it was called", async () => {
    const { rep, phoneE164 } = await lead(given);
    await t.db.call.create({ data: { userId: rep.id, phoneE164, direction: "OUTGOING", source: "LIVE", via: "PHONE_DIALER", status: "NO_RECORDING", durationS: 0, originalSha256: randomUUID(), startedAt: ist("2026-12-24T10:50") } });
    expect(await run(late)).toEqual([]);
  });
  it("skips other departments, leads moved on in Zoho, and leads Sales OS no longer lists", async () => {
    await lead(given, { team: "Elsewhere" });
    await lead(given, { zohoStatus: "Not Reachable" });
    await lead(given, { leftOpenAt: given });
    expect(await run(late)).toEqual([]);
  });
  it("no Cliq channel yet: stays unsent, and no burst of old leads once there is one", async () => {
    const { event } = await lead(given);
    expect(await run(late, undefined, false)).toHaveLength(1);
    expect((await t.db.leadEvent.findUniqueOrThrow({ where: { id: event.id } })).slaAlertedAt).toBeNull();
    expect(await run(ist("2026-12-24T15:00"))).toEqual([]);
  });
  it("Today tells the phone to hold the alert during a call, only for these departments", async () => {
    await saveSalesOsSettings(t.db, S());
    const now = new Date();
    const a = await lead(now);
    const b = await lead(now, { team: "Elsewhere" });
    const get = async (id: string) => (await followUpsToday(deps(), id, now, { v2: true })).items.find((i) => i.kind === "NEW_LEAD");
    expect((await get(a.rep.id))?.holdOnCall).toBe(true);
    expect((await get(b.rep.id))?.holdOnCall).toBeUndefined();
  });
});
