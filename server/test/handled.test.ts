import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { interestedNotInZoho } from "../src/activity/ownerCheck.js";
import type { CrmSync } from "../src/crm/sync.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});
const HOUR = 3600_000;
const phone = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const user = (team: string, name: string, role: "AGENT" | "MANAGER" = "AGENT") => t.db.user.create({ data: { email: uniqueEmail("hb"), role, team, name } });
const call = (userId: string, phoneE164: string, hoursAgo: number, data: object = {}) =>
  t.db.call.create({ data: { userId, phoneE164, direction: "OUTGOING", startedAt: new Date(Date.now() - hoursAgo * HOUR), durationS: 60, status: "TRANSCRIBED", originalSha256: sha256(randomBytes(8)), ...data } });
const setup = async () => {
  const team = `hb-${randomUUID().slice(0, 6)}`;
  const [mgr, owner, worker] = [await user(team, "Akshay", "MANAGER"), await user(team, "Sadhana"), await user(team, "Hardik")];
  const p = phone();
  const c = await t.db.contact.create({ data: { phoneE164: p, name: "Zaheer", ownerId: owner.id, status: "INTERESTED" } });
  return { mgr, owner, worker, p, c, url: `/api/contacts/${c.id}`, h: await t.sessionFor(mgr.email) };
};

describe("who handled this customer", () => {
  it("first call, everyone since with counts, and nothing for someone who can't open the contact", async () => {
    const { owner, worker, p, c, url, h } = await setup();
    await call(owner.id, p, 100, { direction: "INCOMING", durationS: 670 });
    await call(worker.id, p, 50);
    await call(worker.id, p, 20, { direction: "MISSED", durationS: 45 }); // ring time is not talk
    await call(worker.id, p, 10, { durationS: 5 });
    await t.db.activity.create({ data: { clientId: randomUUID(), userId: worker.id, contactId: c.id, type: "WHATSAPP", occurredAt: new Date() } });
    const r = await t.app.inject({ method: "GET", url: `${url}/handled`, headers: h });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ first: { who: "Sadhana", direction: "INCOMING", durationS: 670 }, ownerChanges: [], salesOsLeadAt: null, zohoOn: false });
    expect(r.json().people).toMatchObject([
      { who: "Sadhana", isOwner: true, calls: 1, answered: 1, talkS: 670, messages: 0 },
      { who: "Hardik", isOwner: false, calls: 3, answered: 1, talkS: 65, messages: 1 },
    ]);
    // Logged with an outcome only: counted, unless the phone's own call is there too (within 10 minutes).
    const log = (hoursAgo: number) => t.db.activity.create({ data: { clientId: randomUUID(), userId: worker.id, contactId: c.id, type: "CALL", durationS: 40, occurredAt: new Date(Date.now() - hoursAgo * HOUR) } });
    await log(10.05);
    expect((await t.app.inject({ method: "GET", url: `${url}/handled`, headers: h })).json().people[1]).toMatchObject({ calls: 3 });
    await log(200);
    const r2 = (await t.app.inject({ method: "GET", url: `${url}/handled`, headers: h })).json();
    expect(r2.first).toMatchObject({ who: "Hardik", direction: "LOGGED", durationS: 40 });
    expect(r2.people[0]).toMatchObject({ who: "Hardik", calls: 4, answered: 2, talkS: 105 });
    // Hardik doesn't own the contact, so he can't open it or its history.
    const w = await t.sessionFor(worker.email);
    expect((await t.app.inject({ method: "GET", url: `${url}/handled`, headers: w })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "POST", url: `${url}/zoho-check`, headers: w })).statusCode).toBe(404);
  });

  it("owner changes are kept whatever makes them: by whom on the dashboard, automatic elsewhere, also when a user is deleted", async () => {
    const { mgr, owner, worker, c, url, h } = await setup();
    expect((await t.app.inject({ method: "PATCH", url, headers: h, payload: { ownerId: worker.id } })).statusCode).toBe(200);
    // The same owner again, or another field: no row.
    await t.app.inject({ method: "PATCH", url, headers: h, payload: { ownerId: worker.id, city: "Mumbai" } });
    await t.db.contact.update({ where: { id: c.id }, data: { name: "Mohd Zaheer" } });
    // Not through the dashboard: the actor of the earlier request must not stick to the connection.
    await Promise.all(Array.from({ length: 12 }, () => t.db.$queryRaw`SELECT 1`));
    await t.db.contact.update({ where: { id: c.id }, data: { ownerId: owner.id } });
    const list = async () => (await t.db.contactOwnerChange.findMany({ where: { contactId: c.id }, orderBy: { createdAt: "asc" } })).map((x) => [x.fromId, x.toId, x.changedBy]);
    expect(await list()).toEqual([[owner.id, worker.id, mgr.id], [worker.id, owner.id, null]]);
    const row = await t.db.contactOwnerChange.findFirstOrThrow({ where: { contactId: c.id } });
    expect(Math.abs(row.createdAt.getTime() - Date.now())).toBeLessThan(5 * 60_000); // UTC, not local time
    const seen = (await t.app.inject({ method: "GET", url: `${url}/handled`, headers: h })).json().ownerChanges;
    expect(seen).toMatchObject([{ from: "Sadhana", to: "Hardik", by: "Akshay" }, { from: "Hardik", to: "Sadhana", by: null }]);
    await t.db.user.delete({ where: { id: owner.id } });
    expect((await list()).at(-1)).toEqual([owner.id, null, null]);
    const { handledBy } = await import("../src/activity/handled.js");
    expect((await handledBy(t.db, { id: c.id, phoneE164: c.phoneE164, ownerId: null })).ownerChanges.at(-1)).toMatchObject({ from: "a deleted user", to: null });
    // Deleting the contact takes its history along.
    await t.db.contact.delete({ where: { id: c.id } });
    expect(await list()).toEqual([]);
  });

  it("Check Zoho now: found clears 'Interested but not in Zoho'; not found and no answer are told apart", async () => {
    const { owner, p, c, url, h } = await setup();
    await call(owner.id, p, 2, { crmStatus: "NO_MATCH" });
    await t.db.activity.create({ data: { clientId: randomUUID(), userId: owner.id, contactId: c.id, type: "CALL", outcome: "INTERESTED", occurredAt: new Date() } });
    const listed = async () => (await interestedNotInZoho(t.db, { days: 30, markedBy: owner.id })).length;
    const check = () => t.app.inject({ method: "POST", url: `${url}/zoho-check`, headers: h });
    expect((await check()).statusCode).toBe(409); // Zoho not connected
    let answer: () => Promise<unknown> = async () => null;
    t.deps.crm = { findNow: (x: string) => (expect(x).toBe(p), answer()) } as unknown as CrmSync;
    try {
      expect((await check()).json()).toEqual({ found: null });
      expect(await listed()).toBe(1);
      answer = () => Promise.reject(new Error("down"));
      expect((await check()).statusCode).toBe(502);
      expect(await listed()).toBe(1);
      // Added as a Contact: it has no lead status, and still counts.
      answer = async () => ({ module: "Contacts", id: "863", name: "Zaheer", company: null, ownerName: "Sadhana", leadStatus: null });
      expect((await check()).json().found).toMatchObject({ module: "Contacts", owner: "Sadhana", url: expect.stringContaining("863") });
      expect(await listed()).toBe(0);
      // Deleted in Zoho later: the next call's check misses them, and the alert is back.
      await call(owner.id, p, 0, { crmStatus: "NO_MATCH", crmSyncedAt: new Date(Date.now() + 1000) });
      expect(await listed()).toBe(1);
      // Found as a Lead: its status is kept; gone again: cleared, so the alert isn't held back by an old status.
      answer = async () => ({ module: "Leads", id: "864", name: "Zaheer", company: null, ownerName: null, leadStatus: "Untouched Lead" });
      await check();
      expect((await t.db.contact.findUniqueOrThrow({ where: { id: c.id } })).zohoLeadStatus).toBe("Untouched Lead");
      answer = async () => null;
      await check();
      expect((await t.db.contact.findUniqueOrThrow({ where: { id: c.id } })).zohoLeadStatus).toBeNull();
      expect(await listed()).toBe(1);
    } finally {
      t.deps.crm = undefined;
    }
  });
});
