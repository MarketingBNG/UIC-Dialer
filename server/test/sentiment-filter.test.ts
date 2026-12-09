import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const mobile = () => `+9198${Math.floor(10000000 + Math.random() * 89999999)}`;

describe("Customer (AI summary) filter", () => {
  it("filters calls, contacts and a list built from contacts by the customer's mood", async () => {
    const email = uniqueEmail("mood");
    const u = await t.db.user.create({ data: { email, role: "ADMIN" } });
    const sess = await t.sessionFor(email);
    const word = `moodword${randomUUID().slice(0, 6).replace(/\d/g, "x")}`;
    const [pPos, pNeg, pScore, pNone, pLater] = [mobile(), mobile(), mobile(), mobile(), mobile()];
    let n = 0;
    const call = async (phone: string, mood: { t?: string | null; s?: string }, ago = 0) => {
      const c = await t.db.call.create({
        data: { userId: u.id, phoneE164: phone, originalSha256: sha256(`${word}-${n++}`), startedAt: new Date(Date.now() - ago), status: "TRANSCRIBED", direction: "OUTGOING" },
      });
      if (mood.t !== undefined) await t.db.transcript.create({ data: { callId: c.id, text: `hello ${word}`, provider: "test", sentiment: mood.t } });
      if (mood.s) await t.db.callScore.create({ data: { callId: c.id, overall: 7, sentiment: mood.s, objections: [], strengths: [], improvements: [], model: "test" } });
      return c;
    };
    const pos = await call(pPos, { t: "positive", s: "negative" }); // the summary wins over the score
    const neg = await call(pNeg, { t: "negative" });
    const byScore = await call(pScore, { t: null, s: "positive" }); // no summary mood: the score's counts
    await call(pNone, { t: null });
    // This number's newest call is negative, an older one positive: the contact is "negative".
    await call(pLater, { t: "positive" }, 3_600_000);
    const later = await call(pLater, { t: "negative" });

    const calls = async (qs: string) => {
      const res = await t.app.inject({ url: `/api/calls?v=2&userId=${u.id}&${qs}`, headers: { cookie: sess.cookie } });
      expect(res.statusCode).toBe(200);
      return res.json().items.map((c: { id: string }) => c.id).sort();
    };
    const positiveCalls = (await t.db.call.findMany({ where: { userId: u.id, transcript: { sentiment: "positive" } }, select: { id: true } })).map((c) => c.id);
    expect(await calls("sentiment=positive")).toEqual([...positiveCalls, byScore.id].sort());
    expect(await calls("sentiment=negative")).toEqual([neg.id, later.id].sort());
    expect(positiveCalls).toContain(pos.id);
    // The text-search path (raw SQL) gives the same answer.
    expect(await calls(`q=${word}&sentiment=positive`)).toEqual([...positiveCalls, byScore.id].sort());
    expect(await calls(`q=${word}&sentiment=negative`)).toEqual([neg.id, later.id].sort());
    expect((await t.app.inject({ url: "/api/calls?sentiment=happy", headers: { cookie: sess.cookie } })).statusCode).toBe(400);

    // Contacts: the newest call with a mood decides.
    const ids: Record<string, string> = {};
    for (const p of [pPos, pNeg, pScore, pNone, pLater]) ids[p] = (await t.db.contact.create({ data: { phoneE164: p, ownerId: u.id, name: word } })).id;
    const contacts = async (qs: string) => {
      const res = await t.app.inject({ url: `/api/contacts?ownerId=${u.id}&${qs}`, headers: { cookie: sess.cookie } });
      expect(res.statusCode).toBe(200);
      return res.json().items.map((c: { id: string }) => c.id).sort();
    };
    expect(await contacts("sentiment=positive")).toEqual([ids[pPos], ids[pScore]].sort());
    expect(await contacts("sentiment=negative")).toEqual([ids[pNeg], ids[pLater]].sort());

    // A call list built from "Customer: Positive" holds only those contacts.
    const res = await t.app.inject({
      method: "POST", url: "/api/call-lists", headers: sess,
      payload: { name: `Positive ${word}`, assigneeIds: [u.id], filter: { ownerId: u.id, sentiment: "positive" } },
    });
    expect(res.statusCode).toBeLessThan(300);
    const items = await t.db.callListItem.findMany({ where: { listId: res.json().id }, select: { contactId: true } });
    expect(items.map((i) => i.contactId).sort()).toEqual([ids[pPos], ids[pScore]].sort());
  });
});
