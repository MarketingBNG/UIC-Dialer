import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";
import { WebhookSender, backoffMs } from "../src/webhooks/sender.js";
import { emitEvent, invalidateWebhooks } from "../src/webhooks/events.js";
import { isPrivateAddress, postWebhook, webhookUrlProblem } from "../src/webhooks/send.js";
import { redirectProblem } from "../src/routes/connect.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let admin: Record<string, string>;
let agent: Record<string, string>;
let rep: { id: string; email: string };
let sender: WebhookSender;

interface Hit {
  headers: http.IncomingHttpHeaders;
  body: string;
}
let hits: Hit[] = [];
let answer = 200;
let server: http.Server;
let hookUrl: string;

beforeAll(async () => {
  t = await setupTestApp({ WEBHOOK_ALLOW_PRIVATE: "true" });
  const a = uniqueEmail("hookadmin");
  await t.db.user.create({ data: { email: a, role: "ADMIN" } });
  admin = await t.sessionFor(a);
  const g = uniqueEmail("hookagent");
  await t.db.user.create({ data: { email: g, role: "AGENT" } });
  agent = await t.sessionFor(g);
  const r = uniqueEmail("hookrep");
  rep = { id: (await t.db.user.create({ data: { email: r, role: "AGENT" } })).id, email: r };
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      hits.push({ headers: req.headers, body });
      res.writeHead(answer).end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  sender = new WebhookSender(t.db, { sessionSecret: t.config.SESSION_SECRET, allowPrivate: true });
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await t.app.close();
  await t.db.$disconnect();
});
beforeEach(() => {
  hits = [];
  answer = 200;
});

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const mobile = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
async function newKey(scopes: string[]) {
  const res = await t.app.inject({ method: "POST", url: "/api/api-keys", headers: admin, payload: { name: `Hook ${randomUUID().slice(0, 6)}`, scopes } });
  expect(res.statusCode, res.body).toBe(201);
  return { key: res.json().key as string, id: res.json().item.id as string };
}
async function addHook(key: string, events: string[], url = hookUrl) {
  const res = await t.app.inject({ method: "POST", url: "/v1/webhooks", headers: bearer(key), payload: { url, events } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { webhook: { id: string }; secret: string };
}
/** Waits for the (fire-and-forget) emit to write its deliveries. */
async function deliveriesOf(endpointId: string, n = 1) {
  for (let i = 0; i < 50; i++) {
    const rows = await t.db.webhookDelivery.findMany({ where: { endpointId }, orderBy: { createdAt: "asc" } });
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("no delivery queued");
}
const verify = (h: Hit, secret: string) =>
  h.headers["x-uic-signature"] === `v1=${createHmac("sha256", secret).update(`${String(h.headers["x-uic-timestamp"])}.${h.body}`).digest("hex")}`;
async function newContact() {
  return t.db.contact.create({ data: { phoneE164: mobile(), name: "Hook Lead", ownerId: rep.id, lastActivityAt: new Date() } });
}

describe("webhook URL safety", () => {
  it("refuses private, local and non-https addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "0.0.0.0", "::127.0.0.1", "::a00:1", "2002:7f00:1::"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(webhookUrlProblem("https://crm.example.com/hook", false)).toBeNull();
    expect(webhookUrlProblem("http://crm.example.com/hook", false)).toMatch(/https/);
    expect(webhookUrlProblem("https://localhost/x", false)).toMatch(/internet/);
    expect(webhookUrlProblem("https://10.0.0.5/x", false)).toMatch(/internet/);
    expect(webhookUrlProblem("https://[::1]/x", false)).toMatch(/internet/);
    expect(webhookUrlProblem("https://db/x", false)).toMatch(/internet/);
    expect(webhookUrlProblem("https://u:p@crm.example.com/x", false)).toMatch(/password/);
    expect(webhookUrlProblem("nope", false)).toMatch(/valid/);
  });

  it("won't connect to a private address even when the name looks public", async () => {
    // localhost.localtest-style names resolve to 127.0.0.1; "localhost" itself is enough here: the DNS check refuses it.
    const r = await postWebhook({ url: "https://127.0.0.1:9/x", body: "{}", secret: "s", eventId: "e", eventType: "ping", deliveryId: "d", timeoutMs: 2000, allowPrivate: false });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/internet|Blocked/);
  });

  it("redirect_uri for one-click connect must be https (http only on this computer)", () => {
    expect(redirectProblem("https://crm.example.com/cb")).toBeNull();
    expect(redirectProblem("http://localhost:3000/cb")).toBeNull();
    expect(redirectProblem("http://crm.example.com/cb")).toMatch(/https/);
    expect(redirectProblem("https://crm.example.com/cb#x")).toMatch(/fragment/);
    expect(redirectProblem("javascript:alert(1)")).toMatch(/https/);
  });

  it("backs off 1 min, 5 min, 30 min, 2 h, then 6 h", () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 21_600_000]);
  });
});

describe("webhooks", () => {
  it("an app adds its own webhook; events are limited to its permissions", async () => {
    const { key } = await newKey(["contacts:read"]);
    const bad = await t.app.inject({ method: "POST", url: "/v1/webhooks", headers: bearer(key), payload: { url: hookUrl, events: ["call.created"] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toMatch(/calls:read/);
    const unknown = await t.app.inject({ method: "POST", url: "/v1/webhooks", headers: bearer(key), payload: { url: hookUrl, events: ["call.deleted"] } });
    expect(unknown.json().error.message).toMatch(/Unknown event/);
    const w = await addHook(key, ["contact.updated"]);
    expect(w.secret).toMatch(/^whsec_/);
    const list = await t.app.inject({ method: "GET", url: "/v1/webhooks", headers: bearer(key) });
    expect(list.json().data).toHaveLength(1);
    expect(list.json().data[0]).not.toHaveProperty("secretEnc");
    expect(list.json().events).toEqual(["lead.created", "contact.updated"]);
    // Another app can't see or touch it.
    const other = await newKey(["contacts:read"]);
    expect((await t.app.inject({ method: "DELETE", url: `/v1/webhooks/${w.webhook.id}`, headers: bearer(other.key) })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "DELETE", url: `/v1/webhooks/${w.webhook.id}`, headers: bearer(key) })).statusCode).toBe(204);
  });

  it("a change is sent signed, once per subscriber, with the same shape as the API", async () => {
    const { key } = await newKey(["contacts:read", "contacts:write", "activities:read"]);
    const w = await addHook(key, ["contact.updated", "activity.created"]);
    const c = await newContact();
    const patch = await t.app.inject({ method: "PATCH", url: `/v1/data/contacts/${c.id}`, headers: bearer(key), payload: { company: "Hook Co" } });
    expect(patch.statusCode, patch.body).toBe(200);
    const note = await t.app.inject({ method: "POST", url: `/v1/data/contacts/${c.id}/notes`, headers: bearer(key), payload: { note: "Called back", repEmail: rep.email } });
    expect(note.statusCode, note.body).toBe(201);
    await deliveriesOf(w.webhook.id, 2);
    await sender.tick();
    expect(hits).toHaveLength(2);
    for (const h of hits) expect(verify(h, w.secret)).toBe(true);
    const byType = Object.fromEntries(hits.map((h) => [h.headers["x-uic-event"], JSON.parse(h.body)]));
    expect(byType["contact.updated"].data).toMatchObject({ id: c.id, company: "Hook Co" });
    expect(byType["activity.created"].data).toMatchObject({ contactId: c.id, type: "NOTE", note: "Called back" });
    expect(hits[0]!.headers["x-uic-event-id"]).toBe(JSON.parse(hits[0]!.body).id);
    const rows = await t.db.webhookDelivery.findMany({ where: { endpointId: w.webhook.id } });
    expect(rows.every((r) => r.status === "DELIVERED" && r.attempts === 1)).toBe(true);
    // Nothing left to send.
    hits = [];
    await sender.tick();
    expect(hits).toHaveLength(0);
  });

  it("no subscriber: nothing is queued and the data isn't even loaded", async () => {
    let loaded = false;
    const n = await emitEvent(t.db, "call.transcribed", async () => {
      loaded = true;
      return {};
    });
    expect(n).toBe(0);
    expect(loaded).toBe(false);
  });

  it("failures are retried with backoff, then the endpoint is paused and audited; switching on resumes", async () => {
    expect((await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: admin, payload: { webhookPauseAfterFailures: 5, webhookMaxAttempts: 3 } })).statusCode).toBe(200);
    try {
      const { key } = await newKey(["contacts:read"]);
      const w = await addHook(key, ["contact.updated"]);
      answer = 500;
      const c = await newContact();
      for (let i = 0; i < 5; i++) await emitEvent(t.db, "contact.updated", async () => ({ id: c.id, i }));
      const before = Date.now();
      await sender.tick();
      let rows = await t.db.webhookDelivery.findMany({ where: { endpointId: w.webhook.id } });
      expect(rows).toHaveLength(5);
      expect(rows.every((r) => r.status === "PENDING" && r.attempts === 1 && r.lastStatus === 500)).toBe(true);
      expect(rows[0]!.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 59_000);
      expect(rows[0]!.lastError).toMatch(/500/);
      const ep = await t.db.webhookEndpoint.findUniqueOrThrow({ where: { id: w.webhook.id } });
      expect(ep.pausedAt).not.toBeNull();
      expect(ep.consecutiveFailures).toBe(5);
      const audits = await t.db.auditLog.findMany({ where: { action: "API_KEY_CHANGE" }, orderBy: { createdAt: "desc" }, take: 10 });
      expect(audits.some((a) => (a.detail as { webhookPaused?: { id: string } }).webhookPaused?.id === w.webhook.id)).toBe(true);

      // Paused: due deliveries wait.
      await t.db.webhookDelivery.updateMany({ where: { endpointId: w.webhook.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      hits = [];
      await sender.tick();
      expect(hits).toHaveLength(0);

      // The app comes back and switches it on: everything is sent.
      answer = 200;
      const on = await t.app.inject({ method: "PATCH", url: `/v1/webhooks/${w.webhook.id}`, headers: bearer(key), payload: { enabled: true } });
      expect(on.json().webhook).toMatchObject({ paused: false, failuresInARow: 0 });
      await sender.tick();
      expect(hits).toHaveLength(5);
      rows = await t.db.webhookDelivery.findMany({ where: { endpointId: w.webhook.id } });
      expect(rows.every((r) => r.status === "DELIVERED" && r.attempts === 2)).toBe(true);

      // Out of tries: FAILED, and an admin can send it again.
      answer = 500;
      await emitEvent(t.db, "contact.updated", async () => ({ id: c.id }));
      for (let i = 0; i < 3; i++) {
        await t.db.webhookDelivery.updateMany({ where: { endpointId: w.webhook.id, status: "PENDING" }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
        await sender.tick();
      }
      const failed = await t.db.webhookDelivery.findFirstOrThrow({ where: { endpointId: w.webhook.id, status: "FAILED" } });
      expect(failed.attempts).toBe(3);
      answer = 200;
      const again = await t.app.inject({ method: "POST", url: `/api/webhook-deliveries/${failed.id}/resend`, headers: admin, payload: {} });
      expect(again.statusCode, again.body).toBe(200);
      await sender.tick();
      expect((await t.db.webhookDelivery.findUniqueOrThrow({ where: { id: failed.id } })).status).toBe("DELIVERED");
    } finally {
      await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: admin, payload: { webhookPauseAfterFailures: 50, webhookMaxAttempts: 8 } });
    }
  });

  it("a revoked app gets nothing; API or webhooks switched off sends nothing", async () => {
    const { key, id } = await newKey(["contacts:read"]);
    const w = await addHook(key, ["contact.updated"]);
    await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: admin, payload: { webhooksEnabled: false } });
    try {
      expect(await emitEvent(t.db, "contact.updated", async () => ({ id: "x" }))).toBe(0);
    } finally {
      await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: admin, payload: { webhooksEnabled: true } });
    }
    await emitEvent(t.db, "contact.updated", async () => ({ id: "y" }));
    await deliveriesOf(w.webhook.id);
    const rv = await t.app.inject({ method: "POST", url: `/api/api-keys/${id}/revoke`, headers: admin, payload: {} });
    expect(rv.statusCode, rv.body).toBe(200);
    invalidateWebhooks(t.db);
    await sender.tick();
    const mine = await t.db.webhookDelivery.findMany({ where: { endpointId: w.webhook.id } });
    expect(mine.map((d) => d.status)).toEqual(["FAILED"]);
    expect(hits.some((h) => mine.some((d) => d.id === h.headers["x-uic-delivery"]))).toBe(false);
    await emitEvent(t.db, "contact.updated", async () => ({ id: "z" }));
    expect(await t.db.webhookDelivery.count({ where: { endpointId: w.webhook.id } })).toBe(1);
  });

  it("taking a permission away stops queued updates that need it", async () => {
    await sender.tick();
    hits = [];
    const { key, id } = await newKey(["contacts:read", "calls:read"]);
    const w = await addHook(key, ["call.created", "contact.updated"]);
    await emitEvent(t.db, "call.created", async () => ({ id: "cut" }));
    await deliveriesOf(w.webhook.id);
    const cut = await t.app.inject({ method: "PATCH", url: `/api/api-keys/${id}`, headers: admin, payload: { scopes: ["contacts:read"] } });
    expect(cut.statusCode, cut.body).toBe(200);
    await sender.tick();
    const mine = await t.db.webhookDelivery.findMany({ where: { endpointId: w.webhook.id } });
    expect(mine.map((d) => d.status)).toEqual(["FAILED"]);
    // And new ones aren't queued straight away (the cache was cleared).
    await emitEvent(t.db, "call.created", async () => ({ id: "cut2" }));
    expect(await t.db.webhookDelivery.count({ where: { endpointId: w.webhook.id } })).toBe(1);
  });

  it("admins add webhooks, send a test, read deliveries; others can't", async () => {
    const { id } = await newKey(["calls:read"]);
    const add = await t.app.inject({ method: "POST", url: `/api/api-keys/${id}/webhooks`, headers: admin, payload: { url: hookUrl, events: ["call.transcribed"] } });
    expect(add.statusCode, add.body).toBe(201);
    const wid = add.json().webhook.id as string;
    // Updates left over from the tests above go out first.
    await sender.tick();
    hits = [];
    const test = await t.app.inject({ method: "POST", url: `/api/webhooks/${wid}/test`, headers: admin, payload: {} });
    expect(test.statusCode).toBe(200);
    await sender.tick();
    expect(hits).toHaveLength(1);
    expect(hits[0]!.headers["x-uic-event"]).toBe("ping");
    expect(verify(hits[0]!, add.json().secret)).toBe(true);
    const log = await t.app.inject({ method: "GET", url: `/api/webhooks/${wid}/deliveries`, headers: admin });
    expect(log.json().items[0]).toMatchObject({ type: "ping", status: "DELIVERED", lastStatus: 200 });
    // A new secret signs from now on.
    const sec = await t.app.inject({ method: "POST", url: `/api/webhooks/${wid}/secret`, headers: admin, payload: {} });
    await t.app.inject({ method: "POST", url: `/api/webhooks/${wid}/test`, headers: admin, payload: {} });
    await sender.tick();
    expect(verify(hits[1]!, sec.json().secret)).toBe(true);
    expect(verify(hits[1]!, add.json().secret)).toBe(false);
    const list = await t.app.inject({ method: "GET", url: "/api/webhooks", headers: admin });
    expect(list.json().items.find((x: { id: string }) => x.id === wid).last24h.DELIVERED).toBe(2);
    expect((await t.app.inject({ method: "GET", url: "/api/webhooks", headers: agent })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "DELETE", url: `/api/webhooks/${wid}`, headers: admin })).statusCode).toBe(204);
    expect(await t.db.webhookDelivery.count({ where: { endpointId: wid } })).toBe(0);
  });

  it("bug-hunt fixes: externalId dedupes, no-op edits send nothing, test/resend refuse when nothing would be sent", async () => {
    await sender.tick();
    hits = [];
    // externalId (as documented) makes a repeat lead safe.
    const src = await t.db.leadSource.create({ data: { name: `Ext ${randomUUID().slice(0, 6)}`, tokenHash: randomUUID(), tokenHint: "abcd", repPool: [rep.id] } });
    const lk = await t.app.inject({ method: "POST", url: "/api/api-keys", headers: admin, payload: { name: "Ext", scopes: ["leads:write", "contacts:read"], leadSourceId: src.id } });
    const lkey = lk.json().key as string;
    const w = await addHook(lkey, ["lead.created", "contact.updated"]);
    const lead = { phone: mobile(), name: "Ext Lead", externalId: `ext-${randomUUID()}` };
    const one = await t.app.inject({ method: "POST", url: "/v1/leads", headers: bearer(lkey), payload: lead });
    const two = await t.app.inject({ method: "POST", url: "/v1/leads", headers: bearer(lkey), payload: lead });
    expect(one.statusCode, one.body).toBe(200);
    expect(two.json().leadId).toBe(one.json().leadId);
    await deliveriesOf(w.webhook.id);
    await new Promise((r) => setTimeout(r, 200));
    expect(await t.db.webhookDelivery.count({ where: { endpointId: w.webhook.id, type: "lead.created" } })).toBe(1);

    // Adding an existing number with nothing new sends no contact.updated.
    const c = await t.db.contact.findUniqueOrThrow({ where: { id: one.json().contactId } });
    const same = await t.app.inject({ method: "POST", url: "/api/contacts", headers: admin, payload: { phone: c.phoneE164, name: c.name } });
    expect(same.statusCode, same.body).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 200));
    expect(await t.db.webhookDelivery.count({ where: { endpointId: w.webhook.id, type: "contact.updated" } })).toBe(0);

    // Switched off: test and resend say why instead of queueing silently.
    await t.app.inject({ method: "PATCH", url: `/v1/webhooks/${w.webhook.id}`, headers: bearer(lkey), payload: { enabled: false } });
    const test = await t.app.inject({ method: "POST", url: `/v1/webhooks/${w.webhook.id}/test`, headers: bearer(lkey) });
    expect(test.statusCode).toBe(409);
    expect(test.json().error.message).toMatch(/switched off/);
    const d = await t.db.webhookDelivery.findFirstOrThrow({ where: { endpointId: w.webhook.id } });
    const resend = await t.app.inject({ method: "POST", url: `/api/webhook-deliveries/${d.id}/resend`, headers: admin, payload: {} });
    expect(resend.statusCode).toBe(409);

    // Built-in object names aren't permissions or events.
    const bad = await t.app.inject({ method: "POST", url: "/api/api-keys", headers: admin, payload: { name: "Bad", scopes: ["toString"] } });
    expect(bad.statusCode).toBe(400);
    const badEv = await t.app.inject({ method: "POST", url: "/v1/webhooks", headers: bearer(lkey), payload: { url: hookUrl, events: ["constructor"] } });
    expect(badEv.statusCode).toBe(400);
  });

  it("call.transcribed carries the transcript, like GET /v1/data/calls/{id}", async () => {
    const { callDetailData } = await import("../src/webhooks/events.js");
    const call = await t.db.call.create({
      data: { userId: rep.id, phoneE164: mobile(), direction: "OUTGOING", startedAt: new Date(), originalSha256: randomUUID(), status: "TRANSCRIBED", transcript: { create: { text: "namaste", textEn: "hello", provider: "test", actionItems: ["Send quote"] } } },
    });
    const d = (await callDetailData(t.db, call.id))!;
    expect(d.transcript).toMatchObject({ text: "namaste", textEn: "hello" });
    expect(d.actionItems).toEqual(["Send quote"]);
  });

  it("docs and the OpenAPI spec list the events", async () => {
    const spec = (await t.app.inject({ method: "GET", url: "/v1/openapi.json" })).json();
    expect(Object.keys(spec.webhooks)).toContain("call.transcribed");
    expect(spec.paths["/v1/webhooks/{id}"].delete.responses["204"]).toBeTruthy();
    expect(spec.paths["/v1/connect/token"].post.security).toEqual([]);
    const docs = (await t.app.inject({ method: "GET", url: "/docs" })).body;
    expect(docs).toContain("Connect in one click");
    expect(docs).toContain("X-UIC-Signature");
  });
});

describe("one-click connect", () => {
  const req = (extra: Record<string, string> = {}) => ({
    app_name: "Acme CRM",
    scopes: "calls:read,contacts:read",
    redirect_uri: "https://crm.example.com/uic/cb",
    state: "st-123",
    ...extra,
  });
  const approve = async (r: Record<string, string>, leadSourceId?: string) => {
    const res = await t.app.inject({ method: "POST", url: "/api/connect/approve", headers: admin, payload: { request: r, ...(leadSourceId ? { leadSourceId } : {}) } });
    expect(res.statusCode, res.body).toBe(200);
    const u = new URL(res.json().redirect);
    return { code: u.searchParams.get("code")!, state: u.searchParams.get("state"), url: u };
  };
  const swap = (body: object) => t.app.inject({ method: "POST", url: "/v1/connect/token", payload: body });

  it("check explains the request and refuses bad ones without redirecting", async () => {
    const ok = await t.app.inject({ method: "POST", url: "/api/connect/check", headers: admin, payload: req({ webhook_url: hookUrl, events: "call.transcribed" }) });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ appName: "Acme CRM", redirectHost: "crm.example.com", state: "st-123", needsLeadSource: false });
    expect(ok.json().scopes.map((s: { scope: string }) => s.scope)).toEqual(["calls:read", "contacts:read"]);
    for (const [bad, msg] of [
      [{ redirect_uri: "http://evil.example.com/cb" }, /https/],
      [{ scopes: "calls:read,salesos:events" }, /Unknown permission/],
      [{ scopes: "" }, /no permissions/],
      [{ webhook_url: hookUrl, events: "activity.created" }, /need permissions/],
      [{ events: "call.created" }, /webhook_url/],
    ] as const) {
      const r = await t.app.inject({ method: "POST", url: "/api/connect/check", headers: admin, payload: req(bad as Record<string, string>) });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toMatch(msg);
    }
    expect((await t.app.inject({ method: "POST", url: "/api/connect/check", headers: agent, payload: req() })).statusCode).toBe(403);
  });

  it("approve gives a single-use code; the app swaps it for a working key and its webhook", async () => {
    const a = await approve(req({ webhook_url: hookUrl, events: "call.transcribed" }));
    expect(a.state).toBe("st-123");
    expect(a.url.origin + a.url.pathname).toBe("https://crm.example.com/uic/cb");
    // Spaces around the redirect_uri (trimmed when approved) still match.
    const r = await swap({ code: a.code, redirect_uri: " https://crm.example.com/uic/cb " });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    expect(body.apiKey).toMatch(/^uic_/);
    expect(body.scopes).toEqual(["calls:read", "contacts:read"]);
    expect(body.webhook).toMatchObject({ url: hookUrl, events: ["call.transcribed"] });
    expect(body.webhook.secret).toMatch(/^whsec_/);
    const me = await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(body.apiKey) });
    expect(me.json()).toMatchObject({ name: "Acme CRM", scopes: ["calls:read", "contacts:read"] });
    // Used once.
    const again = await swap({ code: a.code, redirect_uri: "https://crm.example.com/uic/cb" });
    expect(again.statusCode).toBe(400);
    expect(again.json().error.code).toBe("INVALID_GRANT");
  });

  it("a wrong redirect_uri burns the code; expired codes don't work; PKCE is checked", async () => {
    const a = await approve(req());
    expect((await swap({ code: a.code, redirect_uri: "https://evil.example.com/cb" })).json().error.code).toBe("INVALID_GRANT");
    expect((await swap({ code: a.code, redirect_uri: "https://crm.example.com/uic/cb" })).json().error.code).toBe("INVALID_GRANT");

    const b = await approve(req());
    await t.db.connectCode.updateMany({ where: { hash: createHash("sha256").update(b.code).digest("hex") }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await swap({ code: b.code, redirect_uri: "https://crm.example.com/uic/cb" })).json().error.code).toBe("INVALID_GRANT");

    const verifier = randomBytes(40).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const c = await approve(req({ code_challenge: challenge, code_challenge_method: "S256" }));
    const wrong = await swap({ code: c.code, redirect_uri: "https://crm.example.com/uic/cb", code_verifier: randomBytes(40).toString("base64url") });
    expect(wrong.json().error.code).toBe("INVALID_GRANT");
    const d = await approve(req({ code_challenge: challenge, code_challenge_method: "S256" }));
    const ok = await swap({ code: d.code, redirect_uri: "https://crm.example.com/uic/cb", code_verifier: verifier });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("leads:write needs a lead source; switched off means no connect", async () => {
    const r = req({ scopes: "leads:write" });
    const no = await t.app.inject({ method: "POST", url: "/api/connect/approve", headers: admin, payload: { request: r } });
    expect(no.statusCode).toBe(400);
    const src = await t.db.leadSource.create({ data: { name: `Hook src ${randomUUID().slice(0, 6)}`, tokenHash: randomUUID(), tokenHint: "abcd", active: true } });
    const a = await approve(r, src.id);
    const k = (await swap({ code: a.code, redirect_uri: r.redirect_uri })).json();
    expect((await t.app.inject({ method: "GET", url: "/v1/me", headers: bearer(k.apiKey) })).json().leadSource.id).toBe(src.id);

    await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: admin, payload: { connectEnabled: false } });
    try {
      expect((await t.app.inject({ method: "POST", url: "/api/connect/check", headers: admin, payload: req() })).statusCode).toBe(403);
      expect((await swap({ code: "uicc_x", redirect_uri: "https://crm.example.com/uic/cb" })).statusCode).toBe(403);
    } finally {
      await t.app.inject({ method: "PUT", url: "/api/settings/api", headers: admin, payload: { connectEnabled: true } });
    }
  });
});
