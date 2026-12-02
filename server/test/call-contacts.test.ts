import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKFILL_KEY, backfillContactsFromCalls } from "../src/activity/callContacts.js";
import { sha256, setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

/** A fresh Indian mobile number (10 digits) per test: the DB is shared. */
const num = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const e164 = (n: string) => `+91${n}`;
const at = (min: number) => new Date(Date.UTC(2026, 10, 20, 10, min, 0)).toISOString();
const postLog = (headers: Record<string, string>, entries: object[]) =>
  t.app.inject({ method: "POST", url: "/v1/calls/log", headers, payload: { entries } });

describe("contact from a call", () => {
  it("creates a 'call' contact with the rep's name and owner, and no side effects", async () => {
    const s = await t.loginDevice(uniqueEmail());
    const n = num();
    expect((await postLog(s.headers, [{ phoneNumber: n, type: "OUTGOING", startedAt: at(1), durationS: 30, contactName: "Hemlata Client" }])).statusCode).toBe(200);
    const c = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: e164(n) } });
    expect(c).toMatchObject({ name: "Hemlata Client", ownerId: s.user.id, source: "call", status: "NEW", nextFollowUpAt: null, crmQueuedAt: null });
    expect(c.lastActivityAt?.toISOString()).toBe(at(1));
    expect(await t.db.leadEvent.count({ where: { contactId: c.id } })).toBe(0);
    expect(await t.db.activity.count({ where: { contactId: c.id } })).toBe(0);
    expect(await t.db.followUpTask.count({ where: { phoneE164: e164(n) } })).toBe(0);

    // An older call doesn't move lastActivityAt back; a newer one moves it forward.
    await postLog(s.headers, [{ phoneNumber: n, type: "INCOMING", startedAt: at(0), durationS: 5 }]);
    await postLog(s.headers, [{ phoneNumber: n, type: "INCOMING", startedAt: at(9), durationS: 5 }]);
    const again = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: e164(n) } });
    expect(again.lastActivityAt?.toISOString()).toBe(at(9));
  });

  it("never overwrites a set name, owner or status", async () => {
    const s = await t.loginDevice(uniqueEmail());
    const other = await t.db.user.create({ data: { email: uniqueEmail("owner") } });
    const n = num();
    await t.db.contact.create({ data: { phoneE164: e164(n), name: "Manual Name", ownerId: other.id, status: "INTERESTED", source: "manual" } });
    await postLog(s.headers, [{ phoneNumber: n, type: "OUTGOING", startedAt: at(2), durationS: 10, contactName: "Phone Name" }]);
    const c = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: e164(n) } });
    expect(c).toMatchObject({ name: "Manual Name", ownerId: other.id, status: "INTERESTED", source: "manual" });
    expect(c.lastActivityAt?.toISOString()).toBe(at(2));
  });

  it("fills an unowned, unnamed contact", async () => {
    const s = await t.loginDevice(uniqueEmail());
    const n = num();
    await t.db.contact.create({ data: { phoneE164: e164(n), source: "csv" } });
    await postLog(s.headers, [{ phoneNumber: n, type: "OUTGOING", startedAt: at(3), durationS: 10, contactName: "From Phone" }]);
    expect(await t.db.contact.findUniqueOrThrow({ where: { phoneE164: e164(n) } })).toMatchObject({ name: "From Phone", ownerId: s.user.id, source: "csv" });
  });

  it("skips staff SIM numbers, DNC, excluded and short numbers", async () => {
    const s = await t.loginDevice(uniqueEmail());
    const colleague = await t.loginDevice(uniqueEmail("colleague"));
    const device = await t.db.device.findFirstOrThrow({ where: { userId: colleague.user.id } });
    const staff = num();
    await t.db.deviceSim.create({ data: { deviceId: device.id, simKey: randomUUID(), number: e164(staff) } });
    const dnc = num();
    await t.db.dncNumber.create({ data: { key: dnc, raw: dnc, phoneE164: e164(dnc) } });
    const personal = num();
    const bng = num();
    await t.db.user.update({ where: { id: s.user.id }, data: { excludedNumbers: [`0${personal}`] } });
    await postLog(s.headers, [
      { phoneNumber: staff, type: "OUTGOING", startedAt: at(4), durationS: 10, contactName: "UIC Colleague" },
      { phoneNumber: dnc, type: "OUTGOING", startedAt: at(5), durationS: 10 },
      { phoneNumber: personal, type: "OUTGOING", startedAt: at(6), durationS: 10 },
      { phoneNumber: "121", type: "OUTGOING", startedAt: at(7), durationS: 10 },
      { phoneNumber: bng, type: "OUTGOING", startedAt: at(8), durationS: 10, contactName: "BNG Nafis Sir" },
    ]);
    const found = await t.db.contact.findMany({ where: { phoneE164: { in: [e164(staff), e164(dnc), e164(personal), e164(bng)] } } });
    expect(found).toEqual([]);
    expect(await t.db.contact.count({ where: { phoneE164: { endsWith: "121" }, source: "call" } })).toBe(0);
  });

  it("an outcome logged with an earlier time than its call still sets the status", async () => {
    const s = await t.loginDevice(uniqueEmail());
    const n = num();
    await postLog(s.headers, [{ phoneNumber: n, type: "OUTGOING", startedAt: at(20), durationS: 60 }]);
    const res = await t.app.inject({
      method: "POST",
      url: "/v1/activities",
      headers: s.headers,
      payload: { clientId: randomUUID(), phone: n, type: "CALL", outcome: "INTERESTED", occurredAt: at(19) },
    });
    expect(res.statusCode).toBe(200);
    const c = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: e164(n) } });
    expect(c.status).toBe("INTERESTED");
    expect(c.lastActivityAt?.toISOString()).toBe(at(20));
  });

  it("'Never called' leaves out numbers with calls", async () => {
    const email = uniqueEmail("admin");
    const s = await t.loginDevice(email, "ADMIN");
    const called = num();
    const fresh = num();
    await postLog(s.headers, [{ phoneNumber: called, type: "OUTGOING", startedAt: at(30), durationS: 10 }]);
    await t.db.contact.create({ data: { phoneE164: e164(fresh), name: "Never", source: "manual" } });
    const res = await t.app.inject({ method: "GET", url: "/api/contacts?filter=never&limit=100", headers: await t.sessionFor(email) });
    expect(res.statusCode).toBe(200);
    const phones = (res.json().items as { phoneE164: string }[]).map((i) => i.phoneE164);
    expect(phones).toContain(e164(fresh));
    expect(phones).not.toContain(e164(called));
  });
});

describe("backfillContactsFromCalls", () => {
  it("owner = most calls, newest name, idempotent, runs once", async () => {
    const a = await t.db.user.create({ data: { email: uniqueEmail("a") } });
    const b = await t.db.user.create({ data: { email: uniqueEmail("b") } });
    const n = e164(num());
    const mk = (userId: string, min: number, name: string | null) =>
      t.db.call.create({
        data: { userId, phoneE164: n, contactName: name, startedAt: new Date(at(min)), originalSha256: sha256(randomUUID()), status: "NO_RECORDING" },
      });
    await mk(a.id, 1, "Old Name");
    await mk(b.id, 2, null);
    await mk(b.id, 3, "New Name");
    await mk(b.id, 4, " ");

    await t.db.alertState.deleteMany({ where: { key: BACKFILL_KEY } });
    const first = await backfillContactsFromCalls(t.db);
    expect(first?.written).toBeGreaterThan(0);
    const c = await t.db.contact.findUniqueOrThrow({ where: { phoneE164: n } });
    expect(c).toMatchObject({ ownerId: b.id, name: "New Name", source: "call", status: "NEW" });
    expect(c.lastActivityAt?.toISOString()).toBe(at(4));
    expect(await t.db.leadEvent.count({ where: { contactId: c.id } })).toBe(0);

    const total = await t.db.contact.count();
    expect(await backfillContactsFromCalls(t.db)).toBeNull(); // marked done
    const forced = await backfillContactsFromCalls(t.db, undefined, { force: true });
    expect(forced?.written).toBe(0);
    expect(await t.db.contact.count()).toBe(total);
  });
});
