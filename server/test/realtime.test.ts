import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { groupChanges, Realtime, topicFor, type ChangeEvent } from "../src/realtime.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let base: string;
beforeAll(async () => {
  t = await setupTestApp();
  await t.app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const randomMobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

/** Opens /api/events and collects "change" events. */
function listen(headers: Record<string, string>) {
  const events: { topic: string; userId: string | null }[] = [];
  const rings: { state: string; phone: string | null }[] = [];
  const dials: { id: string; phone: string; at: number }[] = [];
  const acks: { id: string; ok: boolean; error?: string }[] = [];
  let status = 0;
  let req!: http.ClientRequest;
  const ready = new Promise<void>((resolve, reject) => {
    req = http.get(`${base}/api/events`, { headers }, (res) => {
      status = res.statusCode ?? 0;
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.includes("event: ready")) resolve();
          const data = /^event: change\ndata: (.*)$/m.exec(block);
          if (data) events.push(JSON.parse(data[1]!));
          const ring = /^event: ringing\ndata: (.*)$/m.exec(block);
          if (ring) rings.push(JSON.parse(ring[1]!));
          const dial = /^event: dial\ndata: (.*)$/m.exec(block);
          if (dial) dials.push(JSON.parse(dial[1]!));
          const ack = /^event: dialack\ndata: (.*)$/m.exec(block);
          if (ack) acks.push(JSON.parse(ack[1]!));
        }
      });
      if (status !== 200) resolve();
    });
    req.on("error", reject);
  });
  return { events, rings, dials, acks, ready, status: () => status, close: () => req.destroy() };
}

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("topicFor", () => {
  it("maps writes to topics and ignores reads and noise", () => {
    expect(topicFor("POST", "/v1/activities/batch")).toBe("activity");
    expect(topicFor("PATCH", "/api/contacts/:id")).toBe("contacts");
    expect(topicFor("POST", "/v1/calls")).toBe("calls");
    expect(topicFor("POST", "/v1/calls/log")).toBe("calls");
    expect(topicFor("POST", "/internal/jobs/:jobId/result")).toBe("calls");
    expect(topicFor("POST", "/internal/jobs/claim")).toBeNull();
    expect(topicFor("POST", "/internal/jobs/:jobId/heartbeat")).toBeNull();
    expect(topicFor("POST", "/v1/device/heartbeat")).toBeNull();
    expect(topicFor("GET", "/api/contacts")).toBeNull();
  });
});

describe("groupChanges", () => {
  it("turns a flood of notices into one every few seconds, without losing the last or delaying other kinds", () => {
    vi.useFakeTimers();
    try {
      const got: ChangeEvent[] = [];
      const g = groupChanges("me", (e) => got.push(e));
      for (let i = 0; i < 300; i++) {
        g.send({ topic: "calls", userId: `rep${i}` }); // a minute of transcripts, 5 a second
        vi.advanceTimersByTime(200);
      }
      expect(got.length).toBeGreaterThanOrEqual(12);
      expect(got.length).toBeLessThanOrEqual(13);
      vi.advanceTimersByTime(5_000);
      expect(got.at(-1)!.userId).toBe("rep299");

      // In the middle of a flood: the person's own change, a ringing phone and a dial still go out at once.
      got.length = 0;
      g.send({ topic: "calls", userId: "x" });
      g.send({ topic: "calls", userId: "me" });
      g.send({ topic: "presence", userId: "x" });
      g.send({ topic: "presence", userId: "x" });
      g.send({ topic: "ringing", userId: "me", ring: { state: "ringing", phone: null } });
      g.send({ topic: "ringing", userId: "me", ring: { state: "ended", phone: null } });
      expect(got.filter((e) => e.userId === "me").length).toBe(3);
      expect(got.filter((e) => e.topic === "presence").length).toBe(2);

      const n = got.length;
      g.send({ topic: "calls", userId: "y" });
      g.stop();
      vi.advanceTimersByTime(60_000);
      expect(got.length).toBe(n);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("GET /api/events", () => {
  it("needs sign-in", async () => {
    const s = listen({});
    await s.ready;
    expect(s.status()).toBe(401);
    s.close();
  });

  it("tells the rep's desktop when their phone logs an outcome, but not other reps", async () => {
    const repEmail = uniqueEmail("rep");
    const rep = await t.loginDevice(repEmail);
    const other = await t.loginDevice(uniqueEmail("rep"));
    const admin = await t.loginDevice(uniqueEmail("admin"), "ADMIN");

    const desk = listen(await t.sessionFor(repEmail)); // the rep's Windows app (cookie)
    const otherPhone = listen(other.headers); // another rep's phone (bearer)
    const boss = listen(admin.headers);
    await Promise.all([desk.ready, otherPhone.ready, boss.ready]);

    const res = await t.app.inject({
      method: "POST",
      url: "/v1/activities",
      headers: rep.headers,
      payload: { clientId: randomUUID(), type: "CALL", occurredAt: new Date().toISOString(), phone: randomMobile(), outcome: "INTERESTED" },
    });
    expect(res.statusCode).toBe(200);

    await waitFor(() => desk.events.some((e) => e.topic === "activity"));
    await waitFor(() => boss.events.some((e) => e.topic === "activity"));
    expect(desk.events.find((e) => e.topic === "activity")!.userId).toBe(rep.user.id);
    // Contact changes go to everyone; the rep-scoped activity does not reach the other rep.
    await new Promise((r) => setTimeout(r, 200));
    expect(otherPhone.events.some((e) => e.topic === "activity")).toBe(false);

    for (const s of [desk, otherPhone, boss]) s.close();
  });

  it("shows an incoming call on the rep's own desktop only (not other reps or managers)", async () => {
    const repEmail = uniqueEmail("rep");
    const rep = await t.loginDevice(repEmail);
    const other = await t.loginDevice(uniqueEmail("rep"));
    const admin = await t.loginDevice(uniqueEmail("admin"), "ADMIN");
    const desk = listen(await t.sessionFor(repEmail));
    const otherDesk = listen(other.headers);
    const boss = listen(admin.headers);
    await Promise.all([desk.ready, otherDesk.ready, boss.ready]);

    const res = await t.app.inject({ method: "POST", url: "/v1/ringing", headers: rep.headers, payload: { state: "ringing", phone: "98765 43210" } });
    expect(res.statusCode).toBe(200);
    await waitFor(() => desk.rings.length > 0);
    expect(desk.rings[0]).toEqual({ state: "ringing", phone: "+919876543210" });
    await t.app.inject({ method: "POST", url: "/v1/ringing", headers: rep.headers, payload: { state: "ended" } });
    await waitFor(() => desk.rings.length > 1);
    expect(desk.rings[1]).toEqual({ state: "ended", phone: null });
    await new Promise((r) => setTimeout(r, 200));
    expect(otherDesk.rings).toEqual([]);
    expect(boss.rings).toEqual([]);
    for (const s of [desk, otherDesk, boss]) s.close();
  });

  it("rejects ringing reports without a phone sign-in or with a bad state", async () => {
    expect((await t.app.inject({ method: "POST", url: "/v1/ringing", payload: { state: "ringing" } })).statusCode).toBe(401);
    const rep = await t.loginDevice(uniqueEmail("rep"));
    expect((await t.app.inject({ method: "POST", url: "/v1/ringing", headers: rep.headers, payload: { state: "boom" } })).statusCode).toBe(400);
  });

  it("dials on the rep's phone from the laptop (one phone only) and tells the laptop it did", async () => {
    const repEmail = uniqueEmail("rep");
    const phone = await t.loginDevice(repEmail);
    const cookie = await t.sessionFor(repEmail);
    const other = await t.loginDevice(uniqueEmail("rep"));
    const desk = listen(cookie);
    const ph = listen(phone.headers);
    const otherPhone = listen(other.headers);
    await Promise.all([desk.ready, ph.ready, otherPhone.ready]);

    const clientId = randomUUID();
    const origin = { origin: new URL(t.config.PUBLIC_URL).origin };
    const intent = await t.app.inject({ method: "POST", url: "/api/dial-intents", headers: { ...cookie, ...origin }, payload: { clientId, phone: "98765 43210" } });
    expect(intent.statusCode).toBe(200);
    const res = await t.app.inject({ method: "POST", url: "/api/remote-dial", headers: { ...cookie, ...origin }, payload: { clientId } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ phones: 1 });
    await waitFor(() => ph.dials.length > 0);
    expect(ph.dials[0]).toMatchObject({ id: clientId, phone: "+919876543210" });
    await new Promise((r) => setTimeout(r, 200));
    expect(desk.dials).toEqual([]);
    expect(otherPhone.dials).toEqual([]);

    const ack = await t.app.inject({ method: "POST", url: "/v1/remote-dial/ack", headers: phone.headers, payload: { id: clientId, ok: true } });
    expect(ack.statusCode).toBe(200);
    await waitFor(() => desk.acks.length > 0);
    expect(desk.acks[0]).toEqual({ id: clientId, ok: true });
    expect(ph.acks).toEqual([]);
    for (const s of [desk, ph, otherPhone]) s.close();
  });

  it("refuses a remote dial without the rep's own dial intent, and reports no phone online", async () => {
    const repEmail = uniqueEmail("rep");
    await t.loginDevice(repEmail);
    const cookie = await t.sessionFor(repEmail);
    const origin = { origin: new URL(t.config.PUBLIC_URL).origin };
    const missing = await t.app.inject({ method: "POST", url: "/api/remote-dial", headers: { ...cookie, ...origin }, payload: { clientId: randomUUID() } });
    expect(missing.statusCode).toBe(404);
    const clientId = randomUUID();
    await t.app.inject({ method: "POST", url: "/api/dial-intents", headers: { ...cookie, ...origin }, payload: { clientId, phone: "98765 43211" } });
    const otherEmail = uniqueEmail("rep");
    await t.loginDevice(otherEmail);
    const otherCookie = await t.sessionFor(otherEmail);
    const notMine = await t.app.inject({ method: "POST", url: "/api/remote-dial", headers: { ...otherCookie, ...origin }, payload: { clientId } });
    expect(notMine.statusCode).toBe(404);
    const none = await t.app.inject({ method: "POST", url: "/api/remote-dial", headers: { ...cookie, ...origin }, payload: { clientId } });
    expect(none.json()).toEqual({ phones: 0 });
  });

  it("does not notify on failed writes", async () => {
    const rep = await t.loginDevice(uniqueEmail("rep"));
    const s = listen(rep.headers);
    await s.ready;
    const res = await t.app.inject({ method: "POST", url: "/v1/activities", headers: rep.headers, payload: { bad: true } });
    expect(res.statusCode).toBe(400);
    await new Promise((r) => setTimeout(r, 200));
    expect(s.events).toEqual([]);
    s.close();
  });
});

describe("Realtime across instances", () => {
  it("delivers a change published on one instance to streams on another (LISTEN/NOTIFY)", async () => {
    const a = new Realtime(t, t.app.log);
    const b = new Realtime(t, t.app.log);
    const got: string[] = [];
    b.subscribe({ userId: "u1", seesAll: false, send: (e) => got.push(e.topic), end: () => {} });
    // Wait for b's LISTEN connection.
    await new Promise((r) => setTimeout(r, 500));
    await a.publish({ topic: "contacts", userId: null });
    await waitFor(() => got.includes("contacts"));
    await a.close();
    await b.close();
  });
});

describe("an update restarts the server", () => {
  it("open live-update streams don't keep the old server hanging (every update gave 502s until it was killed)", async () => {
    const o = await setupTestApp();
    await o.app.listen({ host: "127.0.0.1", port: 0 });
    const email = uniqueEmail("rt-stop");
    await o.db.user.create({ data: { email, role: "AGENT" } });
    let ended = false;
    const headers = await o.sessionFor(email);
    await new Promise<void>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${(o.app.server.address() as AddressInfo).port}/api/events`, { headers }, (res) => {
          res.on("end", () => (ended = true));
          res.once("data", () => resolve());
        })
        .on("error", reject);
    });
    const closed = o.app.close().then(() => "closed");
    const r = await Promise.race([closed, new Promise((x) => setTimeout(() => x("still hanging"), 3000))]);
    if (r !== "closed") o.app.server.closeAllConnections();
    await closed;
    await o.db.$disconnect();
    expect(r).toBe("closed");
    expect(ended).toBe(true);
  });
});
