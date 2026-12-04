import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { DEFAULT_DEVICE_CONFIG } from "../src/settings.js";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let rep: Awaited<ReturnType<Awaited<ReturnType<typeof setupTestApp>>["loginDevice"]>>;
let repEmail: string;
let repId: string;
let otherEmail: string;
let adminEmail: string;
let managerEmail: string;
let otherManagerEmail: string;

const setAi = (ai: object | typeof Prisma.DbNull) =>
  t.db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG, ai }, update: { ai } });
const closeOpen = () =>
  t.db.job.updateMany({ where: { status: { in: ["QUEUED", "RUNNING", "WAITING_BUDGET"] } }, data: { status: "DONE" } });

beforeAll(async () => {
  t = await setupTestApp({ BRIEFS_ENABLED: "true" });
  repEmail = uniqueEmail("br-rep");
  rep = await t.loginDevice(repEmail, "AGENT", "Sales");
  repId = (await t.db.user.findUniqueOrThrow({ where: { email: repEmail } })).id;
  otherEmail = uniqueEmail("br-other");
  await t.loginDevice(otherEmail);
  adminEmail = uniqueEmail("br-admin");
  await t.db.user.create({ data: { email: adminEmail, role: "ADMIN" } });
  managerEmail = uniqueEmail("br-mgr");
  await t.db.user.create({ data: { email: managerEmail, role: "MANAGER", team: "Sales", isHead: true } });
  otherManagerEmail = uniqueEmail("br-mgr2");
  await t.db.user.create({ data: { email: otherManagerEmail, role: "MANAGER", team: "Ops", isHead: true } });
});
afterAll(async () => {
  await closeOpen();
  await setAi(Prisma.DbNull);
  await t.app.close();
  await t.db.$disconnect();
});
beforeEach(async () => {
  await closeOpen();
  await setAi(Prisma.DbNull);
});

const randomPhone = () => `+9196${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;

async function call(phoneE164: string, startedAt: Date, summary: string | null = "S") {
  const c = await t.db.call.create({
    data: { userId: repId, startedAt, originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED", phoneE164 },
  });
  await t.db.transcript.create({ data: { callId: c.id, text: "namaste", provider: "p", summary } });
  return c;
}
async function brief(contactId: string, basedOnCallId: string, updatedAgoMs = 0) {
  await t.db.contactBrief.create({
    data: {
      contactId,
      basedOnCallId,
      callsUsed: 1,
      recap: "R",
      openItems: [{ text: "Quote", kind: "promise" }],
      opener: "Hi",
      talkingPoints: ["a", "b", "c"],
      avoid: [],
      goal: "Meet",
      model: "m",
    },
  });
  if (updatedAgoMs) {
    await t.db.$executeRaw`UPDATE "contact_briefs" SET "updated_at" = ${new Date(Date.now() - updatedAgoMs)} WHERE "contact_id" = ${contactId}::uuid`;
  }
}
const dash = async (method: "GET" | "POST", url: string, email: string) =>
  t.app.inject({ method, url, headers: await t.sessionFor(email) });

describe("next call plan routes", () => {
  it("scope: owner, their manager and admin see it; another rep or another department's manager get 404", async () => {
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: repId } });
    const c = await call(phone, new Date());
    await brief(contact.id, c.id);
    for (const email of [repEmail, managerEmail, adminEmail]) {
      const res = await dash("GET", `/api/contacts/${contact.id}/brief`, email);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ enabled: true, pending: false, brief: { goal: "Meet", stale: false, basedOnCallId: c.id } });
    }
    for (const email of [otherEmail, otherManagerEmail]) {
      expect((await dash("GET", `/api/contacts/${contact.id}/brief`, email)).statusCode).toBe(404);
    }
    const dev = await t.app.inject({ url: `/v1/contacts/${contact.id}/brief`, headers: rep.headers });
    expect(dev.statusCode).toBe(200);
    expect(dev.json().brief.talkingPoints).toEqual(["a", "b", "c"]);
    const other = await t.loginDevice(otherEmail);
    expect((await t.app.inject({ url: `/v1/contacts/${contact.id}/brief`, headers: other.headers })).statusCode).toBe(404);
  });

  it("a rep gets no plan when it was built from another rep's calls (same rule as the last summary)", async () => {
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: repId } });
    const mine = await call(phone, new Date(Date.now() - 60_000));
    const otherId = (await t.db.user.findUniqueOrThrow({ where: { email: otherEmail } })).id;
    const theirs = await t.db.call.create({
      data: { userId: otherId, startedAt: new Date(), originalSha256: sha256(randomBytes(8)), status: "TRANSCRIBED", phoneE164: phone },
    });
    await t.db.transcript.create({ data: { callId: theirs.id, text: "x", provider: "p", summary: "Their pricing talk" } });
    await brief(contact.id, theirs.id);
    expect((await dash("GET", `/api/contacts/${contact.id}/brief`, repEmail)).json()).toMatchObject({ enabled: true, brief: null });
    expect((await dash("GET", `/api/contacts/${contact.id}/brief`, adminEmail)).json().brief).toMatchObject({ goal: "Meet" });
    expect(mine.id).toBeTruthy();
  });

  it("stale once a newer summarized call exists; lastCoaching is the newest score the user may see", async () => {
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: repId } });
    const old = await call(phone, new Date(Date.now() - 86_400_000));
    await brief(contact.id, old.id);
    await call(phone, new Date(), null); // not summarized yet: still fresh
    expect((await dash("GET", `/api/contacts/${contact.id}/brief`, repEmail)).json().brief.stale).toBe(false);
    const newer = await call(phone, new Date());
    await t.db.callScore.create({
      data: { callId: newer.id, overall: 81, sentiment: "positive", objections: [], strengths: ["Clear"], improvements: ["Ask for a date"], nextStep: "Meet", model: "m" },
    });
    const res = (await dash("GET", `/api/contacts/${contact.id}/brief`, repEmail)).json();
    expect(res.brief.stale).toBe(true);
    expect(res.lastCoaching).toMatchObject({ callId: newer.id, overall: 81, strengths: ["Clear"], improvements: ["Ask for a date"], nextStep: "Meet" });
  });

  it("refresh: 404 when plans are off, 409 with no summarized calls, rate-limited, pending while a job is open", async () => {
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: repId } });
    const url = `/api/contacts/${contact.id}/brief/refresh`;
    const none = await dash("POST", url, repEmail);
    expect(none.statusCode).toBe(409);
    expect(none.json().error).toBe("No summarized calls yet");

    const c = await call(phone, new Date());
    await brief(contact.id, c.id); // just built
    expect((await dash("POST", url, repEmail)).json()).toEqual({ pending: false });
    expect(await t.db.job.count({ where: { callId: c.id, kind: "brief" } })).toBe(0);

    await t.db.$executeRaw`UPDATE "contact_briefs" SET "updated_at" = now() - interval '10 minutes' WHERE "contact_id" = ${contact.id}::uuid`;
    expect((await dash("POST", url, repEmail)).json()).toEqual({ pending: true });
    expect(await t.db.job.findMany({ where: { callId: c.id, kind: "brief" } })).toMatchObject([{ priority: 10, status: "QUEUED" }]);
    // A second click while the job is open: no new job.
    const dev = await t.app.inject({ method: "POST", url: `/v1/contacts/${contact.id}/brief/refresh`, headers: rep.headers });
    expect(dev.json()).toEqual({ pending: true });
    expect(await t.db.job.count({ where: { callId: c.id, kind: "brief" } })).toBe(1);
    expect((await dash("GET", `/api/contacts/${contact.id}/brief`, repEmail)).json().pending).toBe(true);

    await setAi({ coaching: false, briefs: false });
    expect((await dash("POST", url, repEmail)).statusCode).toBe(404);
    expect((await dash("GET", `/api/contacts/${contact.id}/brief`, repEmail)).json()).toMatchObject({ enabled: false, pending: false });
    expect((await dash("POST", url, otherEmail)).statusCode).toBe(404);
  });

  it("by-phone includes the plan and the last coaching", async () => {
    const phone = randomPhone();
    const contact = await t.db.contact.create({ data: { phoneE164: phone, ownerId: repId } });
    const c = await call(phone, new Date());
    await brief(contact.id, c.id);
    await t.db.callScore.create({
      data: { callId: c.id, overall: 55, sentiment: "neutral", objections: [], strengths: [], improvements: ["Slow down"], model: "m" },
    });
    const res = (await t.app.inject({ url: `/v1/contacts/by-phone?phone=${encodeURIComponent(phone)}`, headers: rep.headers })).json();
    expect(res.contact.id).toBe(contact.id);
    expect(res.brief).toMatchObject({ goal: "Meet", opener: "Hi", stale: false });
    expect(res.lastCoaching).toMatchObject({ callId: c.id, overall: 55, improvements: ["Slow down"] });

    await setAi({ coaching: true, briefs: false });
    const off = (await t.app.inject({ url: `/v1/contacts/by-phone?phone=${encodeURIComponent(phone)}`, headers: rep.headers })).json();
    expect(off.brief).toBeNull();
    expect(off.lastCoaching).not.toBeNull();
  });
});
