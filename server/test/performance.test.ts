import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const mk = (role: "ADMIN" | "MANAGER" | "AGENT", name?: string) => t.db.user.create({ data: { email: uniqueEmail("perf"), role, name: name ?? null } });

describe("performance page access", () => {
  it("a department Head sees only their own department", async () => {
    const team = "Dept" + uniqueEmail("x").replace(/[^a-z]/g, "").slice(0, 6);
    const head = await t.db.user.create({ data: { email: uniqueEmail("perf"), role: "MANAGER", team, isHead: true } });
    const mine = await t.db.user.create({ data: { email: uniqueEmail("perf"), role: "AGENT", team } });
    const other = await t.db.user.create({ data: { email: uniqueEmail("perf"), role: "AGENT", team: team + "B" } });
    const adm = await t.db.user.create({ data: { email: uniqueEmail("perf"), role: "ADMIN", team } });
    const h = await t.sessionFor(head.email);
    const ids = (await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: h })).json().items.map((u: { id: string }) => u.id);
    expect(ids.sort()).toEqual([head.id, mine.id].sort());
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${other.id}/summary`, headers: h })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${adm.id}/summary`, headers: h })).statusCode).toBe(403);
  });

  it("admins only: they see every active rep and manager; nobody else gets in", async () => {
    const admin = await mk("ADMIN");
    const mgr = await mk("MANAGER", "Amit");
    const rep = await mk("AGENT", "Narpat");
    const gone = await t.db.user.create({ data: { email: uniqueEmail("perf"), role: "AGENT", active: false } });
    const a = await t.sessionFor(admin.email);
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: a })).json().perfViewer).toBe(true);
    const ids = (await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: a })).json().items.map((u: { id: string }) => u.id);
    expect(ids).toEqual(expect.arrayContaining([mgr.id, rep.id]));
    expect(ids).not.toContain(gone.id);
    expect(ids).not.toContain(admin.id);
    for (const u of [mgr, rep]) {
      const h = await t.sessionFor(u.email);
      // A rep or manager sees only their own stats.
      expect((await t.app.inject({ method: "GET", url: "/api/me", headers: h })).json().perfViewer).toBe(true);
      const own = (await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: h })).json().items.map((x: { id: string }) => x.id);
      expect(own).toEqual([u.id]);
      expect((await t.app.inject({ method: "GET", url: `/api/performance/${u.id}/summary`, headers: h })).statusCode).toBe(200);
      const otherId = u.id === rep.id ? mgr.id : rep.id;
      expect((await t.app.inject({ method: "GET", url: `/api/performance/${otherId}/summary`, headers: h })).statusCode).toBe(403);
    }
    // Admins can't open an admin's page (not a rep or manager): not their own, not another admin's.
    const other = await mk("ADMIN", "Other admin");
    const ids2 = (await t.app.inject({ method: "GET", url: "/api/performance/reps", headers: a })).json().items.map((u: { id: string }) => u.id);
    expect(ids2).not.toContain(other.id);
    for (const id of [admin.id, other.id]) {
      for (const part of ["summary", "calls", "delays", "email"]) {
        expect((await t.app.inject({ method: "GET", url: `/api/performance/${id}/${part}`, headers: a })).statusCode).toBe(403);
      }
    }
  });

  it("summary: calls and outcomes per India day (a 00:15 call lands on its own day); admins themselves are not listed", async () => {
    const viewer = await mk("ADMIN");
    const rep = await t.loginDevice(uniqueEmail("perfrep"));
    const outsider = await mk("ADMIN");
    const v = await t.sessionFor(viewer.email);
    const post = (at: string, outcome: string) =>
      t.app.inject({
        method: "POST", url: "/v1/activities", headers: rep.headers,
        payload: { clientId: randomUUID(), type: "CALL", phone: `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`, occurredAt: at, outcome, durationS: outcome === "NO_ANSWER" ? 0 : 60 },
      });
    expect((await post("2026-12-10T18:45:00.000Z", "INTERESTED")).statusCode).toBe(200); // 11 Dec 00:15 IST
    expect((await post("2026-12-10T18:20:00.000Z", "NO_ANSWER")).statusCode).toBe(200); // 10 Dec 23:50 IST
    const res = await t.app.inject({ method: "GET", url: `/api/performance/${rep.user.id}/summary?from=2026-12-10&to=2026-12-11`, headers: v });
    expect(res.statusCode, res.body).toBe(200);
    const b = res.json();
    expect(b.days.map((d: { day: string }) => d.day)).toEqual(["2026-12-10", "2026-12-11"]);
    expect(b.days[0]).toMatchObject({ calls: 1, connected: 0, outcomes: { "No answer": 1 } });
    expect(b.days[1]).toMatchObject({ calls: 1, connected: 1, outcomes: { Interested: 1 } });
    expect(b.totals).toMatchObject({ calls: 2, connected: 1, talkTimeS: 60, outcomes: { Interested: 1, "No answer": 1 } });
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${outsider.id}/summary`, headers: v })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${rep.user.id}/summary?from=2026-12-12&to=2026-12-10`, headers: v })).statusCode).toBe(400);
  });

  it("calls: what was discussed, newest first, with outcome, note and AI summary; paged; scoped", async () => {
    const viewer = await mk("ADMIN");
    const rep = await t.loginDevice(uniqueEmail("perfrep"));
    const v = await t.sessionFor(viewer.email);
    const phone = `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const call = await t.db.call.create({
      data: {
        id: randomUUID(), userId: rep.user.id, source: "LIVE", startedAt: new Date("2026-12-11T06:00:00Z"), originalSha256: createHash("sha256").update(randomBytes(8)).digest("hex"),
        status: "TRANSCRIBED", phoneE164: phone, direction: "OUTGOING", durationS: 120, filePath: "x/y.m4a",
      },
    });
    await t.db.transcript.create({ data: { callId: call.id, text: "hi", provider: "p", summary: "Wants GST filing quote", sentiment: "positive" } });
    const linked = await t.app.inject({
      method: "POST", url: "/v1/activities", headers: rep.headers,
      payload: { clientId: randomUUID(), type: "CALL", phone, callId: call.id, occurredAt: "2026-12-11T06:00:30Z", outcome: "INTERESTED", note: "Send quote", name: "Ravi Shah" },
    });
    expect(linked.statusCode, linked.body).toBe(200);
    const loose = await t.app.inject({
      method: "POST", url: "/v1/activities", headers: rep.headers,
      payload: { clientId: randomUUID(), type: "CALL", phone: "9812345670", occurredAt: "2026-12-11T09:00:00Z", outcome: "NO_ANSWER", note: "Rang out" },
    });
    expect(loose.statusCode).toBe(200);

    const url = `/api/performance/${rep.user.id}/calls?from=2026-12-11&to=2026-12-11`;
    const all = (await t.app.inject({ method: "GET", url, headers: v })).json();
    expect(all.items).toHaveLength(2);
    expect(all.items[0]).toMatchObject({ kind: "activity", outcome: "No answer", note: "Rang out", summary: null });
    expect(all.items[1]).toMatchObject({ kind: "call", id: call.id, name: "Ravi Shah", outcome: "Interested", note: "Send quote", summary: "Wants GST filing quote", sentiment: "positive", answered: true });
    expect(all.nextBefore).toBeNull();

    const p1 = (await t.app.inject({ method: "GET", url: `${url}&limit=1`, headers: v })).json();
    expect(p1.items.map((i: { kind: string }) => i.kind)).toEqual(["activity"]);
    const p2 = (await t.app.inject({ method: "GET", url: `${url}&limit=1&before=${encodeURIComponent(p1.nextBefore)}`, headers: v })).json();
    expect(p2.items.map((i: { id: string }) => i.id)).toEqual([call.id]);

    const other = await t.sessionFor((await mk("AGENT")).email);
    expect((await t.app.inject({ method: "GET", url, headers: other })).statusCode).toBe(403);
  });

  it("delays: late follow-ups (most late first) and new leads untouched past the threshold; viewers set it", async () => {
    const viewer = await mk("ADMIN");
    const rep = await t.loginDevice(uniqueEmail("perfrep"));
    const v = await t.sessionFor(viewer.email);
    const now = Date.now();
    const ph = () => `+9196${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
    const late = await t.db.contact.create({ data: { phoneE164: ph(), name: "Late Lata", ownerId: rep.user.id, nextFollowUpAt: new Date(now - 2 * 3600_000) } });
    await t.db.followUpTask.create({ data: { clientId: `missed:${randomUUID()}`, userId: rep.user.id, phoneE164: ph(), callerName: "Missed Mohan", occurredAt: new Date(now - 3600_000), dueAt: new Date(now - 3600_000) } });
    const lead = async (name: string, agoMin: number) => {
      const c = await t.db.contact.create({ data: { phoneE164: ph(), name, ownerId: rep.user.id } });
      await t.db.leadEvent.create({ data: { contactId: c.id, assignedToId: rep.user.id, status: "ASSIGNED", payload: { source: "manual" }, createdAt: new Date(now - agoMin * 60_000) } });
      return c;
    };
    await lead("Untouched Uma", 120);
    const called = await lead("Called Chetan", 120);
    await lead("Fresh Farah", 10);
    const touch = await t.app.inject({
      method: "POST", url: "/v1/activities", headers: rep.headers,
      payload: { clientId: randomUUID(), type: "CALL", phone: called.phoneE164, occurredAt: new Date(now - 110 * 60_000).toISOString(), outcome: "INTERESTED", durationS: 30 },
    });
    expect(touch.statusCode).toBe(200);

    const get = async () => (await t.app.inject({ method: "GET", url: `/api/performance/${rep.user.id}/delays`, headers: v })).json();
    const d = await get();
    expect(d.leadUntouchedMin).toBe(30);
    expect(d.followUps.map((f: { name: string }) => f.name)).toEqual(["Late Lata", "Missed Mohan"]);
    expect(d.followUps[0]).toMatchObject({ kind: "FOLLOW_UP", contactId: late.id });
    expect(d.followUps[0].lateMin).toBeGreaterThanOrEqual(119);
    const byName = Object.fromEntries(d.newLeads.map((l: { name: string }) => [l.name, l]));
    expect(byName["Untouched Uma"]).toMatchObject({ untouched: true, late: true, responseMin: null });
    expect(byName["Called Chetan"]).toMatchObject({ untouched: false, late: false, responseMin: 10 });
    expect(byName["Fresh Farah"]).toMatchObject({ untouched: true, late: false });

    // A viewer lowers the threshold: the fresh lead is now late too. A member can't change it.
    const admin = await t.sessionFor((await mk("AGENT")).email);
    expect((await t.app.inject({ method: "PUT", url: "/api/performance/settings", headers: admin, payload: { leadUntouchedMin: 5, replyLateHours: 4 } })).statusCode).toBe(403);
    const put = await t.app.inject({ method: "PUT", url: "/api/performance/settings", headers: v, payload: { leadUntouchedMin: 5, replyLateHours: 4 } });
    expect(put.statusCode, put.body).toBe(200);
    try {
      const d2 = await get();
      expect(d2.newLeads.find((l: { name: string }) => l.name === "Fresh Farah")).toMatchObject({ late: true });
    } finally {
      await t.db.setting.updateMany({ where: { id: 1 }, data: { performance: null as never } });
    }
  });

  it("email: what was done with each mail, reply time, late ones flagged; newsletters left out", async () => {
    const viewer = await mk("ADMIN");
    const repEmail = uniqueEmail("perfmail");
    const rep = await t.db.user.create({ data: { email: repEmail, role: "AGENT" } });
    const v = await t.sessionFor(viewer.email);
    await t.db.gmailConnection.create({ data: { userId: rep.id, email: repEmail, refreshTokenEnc: "x", lastSyncAt: new Date() } });
    const now = Date.now();
    let n = 0;
    const msg = (dir: "IN" | "OUT", thread: string, hoursAgo: number, o: { labels?: string[]; subject?: string; bulk?: boolean; to?: string[]; from?: string } = {}) =>
      t.db.emailMessage.create({
        data: {
          userId: rep.id, gmailId: `g${++n}`, threadId: thread, direction: dir, fromAddr: o.from ?? (dir === "IN" ? `c${n}@client.com` : repEmail),
          fromName: dir === "IN" ? `Client ${thread}` : null, toAddrs: o.to ?? [], subject: o.subject ?? `About ${thread}`,
          sentAt: new Date(now - hoursAgo * 3600_000), labels: o.labels ?? (dir === "IN" ? ["INBOX"] : ["SENT"]), bulk: o.bulk ?? false,
        },
      });
    await msg("IN", "A", 10);
    await msg("OUT", "A", 9, { to: ["c1@client.com"] });
    await msg("IN", "B", 30);
    await msg("OUT", "B", 20, { to: ["b@client.com", "c1@client.com"] });
    await msg("IN", "C", 6);
    await msg("IN", "D", 1);
    await msg("IN", "E", 5, { labels: [] });
    await msg("IN", "F", 8, { labels: ["TRASH"] });
    await msg("IN", "G", 3, { bulk: true });
    await msg("IN", "H", 7);
    await msg("OUT", "H", 6.5, { subject: "Fwd: About H", to: ["boss@usaindiacfo.com"] });

    const today = new Date(now + 330 * 60_000).toISOString().slice(0, 10);
    const from = new Date(now + 330 * 60_000 - 3 * 86400_000).toISOString().slice(0, 10);
    const res = await t.app.inject({ method: "GET", url: `/api/performance/${rep.id}/email?from=${from}&to=${today}`, headers: v });
    expect(res.statusCode, res.body).toBe(200);
    const b = res.json();
    expect(b.connection).toMatchObject({ connected: true, email: repEmail });
    const by = Object.fromEntries(b.mails.map((m: { fromName: string }) => [m.fromName.replace("Client ", ""), m]));
    expect(Object.keys(by).sort()).toEqual(["A", "B", "C", "D", "E", "F", "H"]); // G (newsletter) left out
    expect(by.A).toMatchObject({ action: "REPLIED", replyMin: 60, late: false });
    expect(by.B).toMatchObject({ action: "REPLIED", replyMin: 600, late: true });
    expect(by.C).toMatchObject({ action: "WAITING", late: true });
    expect(by.D).toMatchObject({ action: "WAITING", late: false });
    expect(by.E).toMatchObject({ action: "ARCHIVED", late: false });
    expect(by.F).toMatchObject({ action: "DELETED", late: false });
    expect(by.H).toMatchObject({ action: "FORWARDED", replyMin: 30 });
    expect(b.totals).toMatchObject({ received: 7, sent: 3, peopleEmailed: 3, replied: 3, medianReplyMin: 60, late: 2, waiting: 2 });

    const other = await t.sessionFor((await mk("AGENT")).email);
    expect((await t.app.inject({ method: "GET", url: `/api/performance/${rep.id}/email`, headers: other })).statusCode).toBe(403);
  });

  it("/api/me/days: the user's own last 7 India days for the Today chart", async () => {
    const rep = await t.loginDevice(uniqueEmail("perfme"));
    await t.app.inject({ method: "POST", url: "/v1/activities", headers: rep.headers, payload: { clientId: randomUUID(), type: "CALL", phone: "9811122233", occurredAt: new Date().toISOString(), outcome: "INTERESTED", durationS: 40 } });
    const r = (await t.app.inject({ method: "GET", url: "/api/me/days", headers: await t.sessionFor(rep.user.email) })).json();
    expect(r.days).toHaveLength(7);
    expect(r.days.at(-1)).toMatchObject({ calls: 1, connected: 1 });
    expect(r.days.slice(0, 6).every((d: { calls: number }) => d.calls === 0)).toBe(true);
  });
});
