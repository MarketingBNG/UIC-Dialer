import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { interestedNotInZoho, ownerCheckText, ownerMixups } from "../src/activity/ownerCheck.js";
import { followUpsToday } from "../src/activity/followups.js";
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
const user = (team: string, role: "AGENT" | "MANAGER" = "AGENT", name = "Rep") => t.db.user.create({ data: { email: uniqueEmail("oc"), role, team, name } });
const call = (userId: string, phoneE164: string, hoursAgo: number, data: object = {}) =>
  t.db.call.create({
    data: { userId, phoneE164, direction: "OUTGOING", startedAt: new Date(Date.now() - hoursAgo * HOUR), durationS: 120, status: "TRANSCRIBED", originalSha256: sha256(randomBytes(8)), crmStatus: "NO_MATCH", ...data },
  });

describe("customers that fall between people", () => {
  it("lists one worked by a colleague; Keep, Give and the owner calling again clear it; a manager sees only their own", async () => {
    const team = `oc-${randomUUID().slice(0, 6)}`;
    const mgr = await user(team, "MANAGER");
    const owner = await user(team, "AGENT", "Sadhana");
    const worker = await user(team, "AGENT", "Hardik");
    const outsider = await user(`${team}-b`, "MANAGER");
    const p = phone();
    const c = await t.db.contact.create({ data: { phoneE164: p, name: "Zaheer", ownerId: owner.id } });
    await call(owner.id, p, 100, { direction: "INCOMING" });
    await call(worker.id, p, 80);
    const mine = async (minCalls = 2) => (await ownerMixups(t.db, { days: 30, minCalls, userIds: [owner.id] })).map((m) => m.worker);
    expect(await mine()).toEqual([]); // one answered call isn't enough
    expect(await mine(1)).toEqual(["Hardik"]);
    await call(worker.id, p, 60, { durationS: 5 }); // too short to count
    expect(await mine()).toEqual([]);
    await call(worker.id, p, 40);
    expect(await mine()).toEqual(["Hardik"]);

    // A colleague's own number (saved as "BNG …") is nobody's customer.
    const staffP = phone();
    await t.db.contact.create({ data: { phoneE164: staffP, ownerId: owner.id } });
    for (const ago of [30, 20]) await call(worker.id, staffP, ago, { contactName: "BNG Kapil" });
    expect(await mine()).toEqual(["Hardik"]);

    const h = await t.sessionFor(mgr.email);
    const list = (await t.app.inject({ method: "GET", url: "/api/team/owner-check", headers: h })).json();
    expect(list.mixups).toMatchObject([{ contactId: c.id, owner: "Sadhana", worker: "Hardik", calls: 2, canGive: true }]);
    const other = await t.sessionFor(outsider.email);
    expect((await t.app.inject({ method: "GET", url: "/api/team/owner-check", headers: other })).json().mixups).toEqual([]);
    expect((await t.app.inject({ method: "POST", url: `/api/team/owner-check/${c.id}/keep`, headers: other })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/api/team/owner-check", headers: await t.sessionFor(worker.email) })).statusCode).toBe(403);

    // Keep: gone, until the colleague has that many answered calls again.
    expect((await t.app.inject({ method: "POST", url: `/api/team/owner-check/${c.id}/keep`, headers: h })).statusCode).toBe(200);
    expect(await mine()).toEqual([]);
    await t.db.contact.update({ where: { id: c.id }, data: { ownerConfirmedAt: null } });
    // Another department's rep joins in later: the owner's manager is told, can't give it away, and that rep's manager
    // doesn't see the customer.
    const far = await user(`${team}-b`, "AGENT", "Debesh");
    for (const ago of [10, 8]) await call(far.id, p, ago);
    const seen = (await t.app.inject({ method: "GET", url: "/api/team/owner-check", headers: h })).json().mixups;
    expect(seen).toMatchObject([{ contactId: c.id, worker: "Debesh", canGive: false }]);
    expect((await t.app.inject({ method: "GET", url: "/api/team/owner-check", headers: other })).json().mixups).toEqual([]);
    // Deactivated: the active colleague shows instead.
    await t.db.user.update({ where: { id: far.id }, data: { active: false } });
    expect(await mine()).toEqual(["Hardik"]);
    // The owner answering in between restarts the count, but doesn't hide later calls by the colleague.
    await call(owner.id, p, 6);
    expect(await mine()).toEqual([]);
    for (const ago of [5, 4]) await call(worker.id, p, ago);
    expect(await mine()).toEqual(["Hardik"]);
    // The owner talks to them again: theirs after all.
    const again = await call(owner.id, p, 1);
    expect(await mine()).toEqual([]);
    await t.db.call.delete({ where: { id: again.id } });
    // Give to the colleague.
    expect((await t.app.inject({ method: "PATCH", url: `/api/contacts/${c.id}`, headers: h, payload: { ownerId: worker.id } })).statusCode).toBe(200);
    expect((await ownerMixups(t.db, { days: 30, minCalls: 2, userIds: [owner.id, worker.id] })).length).toBe(0);
  });

  it("Interested but not in Zoho: on the marking rep's Today, not on others'; gone once Zoho has them", async () => {
    const team = `oc-${randomUUID().slice(0, 6)}`;
    const rep = await user(team);
    const other = await user(team);
    const p = phone();
    const c = await t.db.contact.create({ data: { phoneE164: p, name: "Zaheer", ownerId: other.id, status: "INTERESTED" } });
    await t.db.activity.create({ data: { clientId: randomUUID(), userId: rep.id, contactId: c.id, type: "CALL", outcome: "INTERESTED", occurredAt: new Date() } });
    const today = async (id: string) => (await followUpsToday(t.deps, id)).notInZoho.map((i) => i.contactId);
    expect(await today(rep.id)).toEqual([]); // not checked against Zoho yet
    const k = await call(rep.id, p, 1);
    expect(await today(rep.id)).toEqual([c.id]);
    expect(await today(other.id)).toEqual([]);
    expect((await interestedNotInZoho(t.db, { days: 30, userIds: [other.id] })).map((i) => i.contactId)).toEqual([c.id]);
    // A web-form lead's own id says nothing about Zoho; a Sales OS lead is a Zoho lead.
    const src = async (name: string) => (await t.db.leadSource.findUnique({ where: { name } })) ?? t.db.leadSource.create({ data: { name, tokenHash: sha256(randomBytes(8)), tokenHint: "test" } });
    const ev = await t.db.leadEvent.create({ data: { sourceId: (await src(`web-${team}`)).id, externalId: randomUUID(), contactId: c.id, status: "ASSIGNED", payload: {} } });
    expect(await today(rep.id)).toEqual([c.id]);
    await t.db.leadEvent.update({ where: { id: ev.id }, data: { sourceId: (await src("Sales OS")).id } });
    expect(await today(rep.id)).toEqual([]);
    await t.db.leadEvent.delete({ where: { id: ev.id } });
    // Not interested any more, or found in Zoho by status or by a later call.
    await t.db.contact.update({ where: { id: c.id }, data: { status: "NOT_INTERESTED" } });
    expect(await today(rep.id)).toEqual([]);
    await t.db.contact.update({ where: { id: c.id }, data: { status: "INTERESTED", zohoLeadStatus: "Untouched Lead" } });
    expect(await today(rep.id)).toEqual([]);
    await t.db.contact.update({ where: { id: c.id }, data: { zohoLeadStatus: null } });
    await t.db.call.update({ where: { id: k.id }, data: { crmStatus: "SYNCED" } });
    expect(await today(rep.id)).toEqual([]);
  });

  it("daily report line: only when there is something to sort out", () => {
    expect(ownerCheckText([], [])).toBe("");
    expect(ownerCheckText([{}] as never, [{}, {}] as never)).toBe(
      "To sort out (Team page in UIC Dialer): 1 customer is under one person but worked by another. 2 customers marked Interested aren't in Zoho.",
    );
  });
});
