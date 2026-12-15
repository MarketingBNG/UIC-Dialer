import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_OUTCOME_IDS } from "../src/activity/outcomes.js";
import { runCnrFeed } from "../src/lists/cnrFeed.js";
import { opensText, slotState } from "../src/lists/slots.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

// 2026-12-07 is a Monday. 05:30 UTC = 11:00 IST.
const ist = (d: string, hm: string) => new Date(Date.parse(`${d}T${hm}:00+05:30`));

describe("pool time slots (India time)", () => {
  const slots = [{ days: [1, 2, 3, 4, 5], start: "11:00", end: "14:00" }];
  it("opens at the exact start, closes at the exact end, and says when it opens next", () => {
    expect(slotState(slots, ist("2026-12-07", "11:00")).open).toBe(true);
    expect(slotState(slots, ist("2026-12-07", "13:59")).open).toBe(true);
    const shut = slotState(slots, ist("2026-12-07", "14:00"));
    expect(shut.open).toBe(false);
    expect(shut.opensAt).toEqual(ist("2026-12-08", "11:00"));
    expect(slotState(slots, ist("2026-12-07", "00:00")).opensAt).toEqual(ist("2026-12-07", "11:00"));
    // Friday evening -> Monday.
    expect(slotState(slots, ist("2026-12-11", "15:00")).opensAt).toEqual(ist("2026-12-14", "11:00"));
    expect(opensText(ist("2026-12-07", "11:00"), ist("2026-12-07", "09:00"))).toBe("Opens at 11:00");
    expect(opensText(ist("2026-12-08", "11:00"), ist("2026-12-07", "15:00"))).toBe("Opens Tue 11:00");
  });
  it("no slots = always open", () => {
    expect(slotState([], new Date()).open).toBe(true);
    expect(slotState(null, new Date()).open).toBe(true);
  });
});

let t: Awaited<ReturnType<typeof setupTestApp>>;
let mgr: Record<string, string>;
let team: string;
beforeAll(async () => {
  t = await setupTestApp();
  team = `pool-${randomUUID().slice(0, 6)}`;
  const email = uniqueEmail("pmgr");
  await t.db.user.create({ data: { email, role: "MANAGER", team, isHead: true } });
  mgr = await t.sessionFor(email);
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

type H = Record<string, string>;
const mobile = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const inject = (method: "GET" | "POST" | "PATCH", url: string, headers: H, payload?: object) =>
  t.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
const rep = () => t.loginDevice(uniqueEmail("prep"), "AGENT", team);
const contact = () => t.db.contact.create({ data: { phoneE164: mobile(), name: "Pool" } });
const createList = async (assigneeIds: string[], extra: object, contactIds: string[] = []) => {
  const res = await inject("POST", "/api/call-lists", mgr, { name: `Pool ${randomUUID().slice(0, 4)}`, assigneeIds, contactIds, ...extra });
  expect(res.statusCode).toBe(201);
  return res.json();
};

describe("pool lists", () => {
  it("closed outside its slot: LIST_CLOSED for v2 and the dashboard, LIST_PAUSED for old apps", async () => {
    const r = await rep();
    const c = await contact();
    // A slot that is never open now: yesterday's weekday only, one minute long.
    const now = new Date();
    const dow = ((new Date(now.getTime() + 330 * 60_000).getUTCDay() + 6) % 7) + 1;
    const other = (dow % 7) + 1;
    const list = await createList([r.user.id], { slots: [{ days: [other], start: "00:00", end: "00:01" }] }, [c.id]);
    const old = await inject("POST", `/v1/call-lists/${list.id}/next`, r.headers, {});
    expect(old.statusCode).toBe(409);
    expect(old.json().code).toBe("LIST_PAUSED");
    const v2 = await inject("POST", `/v1/call-lists/${list.id}/next?v=2`, r.headers, {});
    expect(v2.json()).toMatchObject({ code: "LIST_CLOSED" });
    expect(v2.json().opensAt).toBeTruthy();
    expect(v2.json().error).toMatch(/^Opens /);
  });

  it("No answer goes back to the pool until max tries, retry gap apart", async () => {
    const r = await rep();
    const c = await contact();
    const list = await createList([r.user.id], { maxTries: 2, retryGapHours: 3 }, [c.id]);
    const save = (itemId: string) =>
      inject("POST", "/v1/activities", r.headers, {
        clientId: randomUUID(), phone: c.phoneE164, type: "CALL", outcomeId: DEFAULT_OUTCOME_IDS.NO_ANSWER,
        occurredAt: new Date().toISOString(), callListItemId: itemId, followUpAt: new Date(Date.now() + 86400_000).toISOString(),
      });
    const item = (await inject("POST", `/v1/call-lists/${list.id}/next`, r.headers, {})).json().item;
    expect((await save(item.id)).statusCode).toBeLessThan(300);
    const back = await t.db.callListItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(back.state).toBe("PENDING");
    const gapH = (back.retryAt!.getTime() - Date.now()) / 3600_000;
    expect(gapH).toBeGreaterThan(2.9);
    expect(gapH).toBeLessThan(3.1);
    await t.db.callListItem.update({ where: { id: item.id }, data: { retryAt: new Date(Date.now() - 1000) } });
    const again = (await inject("POST", `/v1/call-lists/${list.id}/next`, r.headers, {})).json().item;
    expect(again.id).toBe(item.id);
    await save(item.id);
    expect((await t.db.callListItem.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("DONE");
  });

  it("a contact another rep holds on another list is skipped", async () => {
    const a = await rep();
    const b = await rep();
    const c1 = await contact();
    const c2 = await contact();
    const own = await createList([a.user.id], {}, [c1.id]);
    const pool = await createList([b.user.id], {}, [c1.id, c2.id]);
    expect((await inject("POST", `/v1/call-lists/${own.id}/next`, a.headers, {})).json().item.contact.id).toBe(c1.id);
    expect((await inject("POST", `/v1/call-lists/${pool.id}/next`, b.headers, {})).json().item.contact.id).toBe(c2.id);
  });

  it("the feed adds new not-answered calls (No answer set to retry too), skips callbacks and the SDRs' own calls, and drops answered ones", async () => {
    const sdr = await rep();
    const other = await rep();
    const pool = await createList([sdr.user.id], { feed: "CNR" });
    const mkCall = (userId: string, phoneE164: string, durationS: number, startedAt = new Date()) =>
      t.db.call.create({ data: { id: randomUUID(), userId, phoneE164, direction: "OUTGOING", startedAt, durationS, status: "NO_RECORDING", originalSha256: sha256(randomBytes(8)) } });
    const cnr = await contact();
    const retried = await contact();
    const callback = await contact();
    const sdrsOwn = await contact();
    const answered = await contact();
    const noContact = mobile();
    await mkCall(other.user.id, cnr.phoneE164, 0);
    const rc = await mkCall(other.user.id, retried.phoneE164, 0);
    await t.db.activity.create({ data: { clientId: randomUUID(), userId: other.user.id, contactId: retried.id, type: "CALL", outcome: "NO_ANSWER", callId: rc.id, occurredAt: new Date(), followUpAt: new Date(Date.now() + 86400_000) } });
    await t.db.contact.update({ where: { id: callback.id }, data: { status: "CALL_BACK" } });
    await mkCall(other.user.id, callback.phoneE164, 0);
    await mkCall(sdr.user.id, sdrsOwn.phoneE164, 0);
    await mkCall(other.user.id, answered.phoneE164, 0, new Date(Date.now() - 60_000));
    await mkCall(other.user.id, answered.phoneE164, 45);
    await mkCall(other.user.id, noContact, 0);
    await runCnrFeed(t.db);
    const ids = async (state = "PENDING") =>
      (await t.db.callListItem.findMany({ where: { listId: pool.id, state: state as "PENDING" }, select: { contactId: true } })).map((i) => i.contactId).sort();
    expect(await ids()).toEqual([cnr.id, retried.id].sort());
    // Someone gets through to cnr: it leaves the pool.
    await mkCall(other.user.id, cnr.phoneE164, 30, new Date(Date.now() + 1000));
    await runCnrFeed(t.db, new Date(Date.now() + 2000));
    expect(await ids()).toEqual([retried.id]);
  });

  it("a number an SDR got through to comes back after a newer not-answered call, and stays", async () => {
    const sdr = await rep();
    const other = await rep();
    const pool = await createList([sdr.user.id], { feed: "CNR" });
    const mkCall = (userId: string, phoneE164: string, durationS: number, startedAt: Date) =>
      t.db.call.create({ data: { id: randomUUID(), userId, phoneE164, direction: "OUTGOING", startedAt, durationS, status: "NO_RECORDING", originalSha256: sha256(randomBytes(8)) } });
    const c = await contact();
    const base = Date.now();
    await t.db.callList.update({ where: { id: pool.id }, data: { feedSince: new Date(base - 4 * 3600_000) } });
    await mkCall(other.user.id, c.phoneE164, 0, new Date(base - 3 * 3600_000));
    await runCnrFeed(t.db, new Date(base - 3 * 3600_000 + 1000));
    const item = await t.db.callListItem.findFirstOrThrow({ where: { listId: pool.id, contactId: c.id } });
    await t.db.callListItem.update({ where: { id: item.id }, data: { createdAt: new Date(base - 3 * 3600_000 + 1000) } }); // joined then
    // The SDR gets through: done.
    await mkCall(sdr.user.id, c.phoneE164, 60, new Date(base - 2 * 3600_000));
    await t.db.callListItem.update({ where: { id: item.id }, data: { state: "DONE", doneAt: new Date(base - 2 * 3600_000 + 60_000) } });
    // Later another rep's call isn't answered: back in the pool (not removed again for the SDR's older answered call).
    await mkCall(other.user.id, c.phoneE164, 0, new Date(base - 3600_000));
    await runCnrFeed(t.db, new Date(base));
    expect((await t.db.callListItem.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("PENDING");
  });

});
