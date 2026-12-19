import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let admin: Record<string, string>;
let adminId: string;
let rep: { id: string; email: string };
beforeAll(async () => {
  t = await setupTestApp();
  const a = uniqueEmail("dataadmin");
  adminId = (await t.db.user.create({ data: { email: a, role: "ADMIN" } })).id;
  admin = await t.sessionFor(a);
  const r = uniqueEmail("datarep");
  rep = { id: (await t.db.user.create({ data: { email: r, role: "AGENT" } })).id, email: r };
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const mobile = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
async function newKey(scopes: string[]) {
  const res = await t.app.inject({ method: "POST", url: "/api/api-keys", headers: admin, payload: { name: `Data ${randomUUID().slice(0, 6)}`, scopes } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().key as string;
}
const get = (url: string, key: string, headers: Record<string, string> = {}) => t.app.inject({ method: "GET", url, headers: { ...bearer(key), ...headers } });

async function seed() {
  const phone = mobile();
  const contact = await t.db.contact.create({ data: { phoneE164: phone, name: "Data Lead", ownerId: rep.id, lastActivityAt: new Date() } });
  const rel = `test/${randomUUID()}.m4a`;
  await t.storage.save(Readable.from([Buffer.from("0123456789")]), rel, 1000);
  const call = await t.db.call.create({
    data: {
      userId: rep.id,
      phoneE164: phone,
      direction: "OUTGOING",
      startedAt: new Date(),
      durationS: 61,
      originalSha256: randomUUID(),
      status: "TRANSCRIBED",
      filePath: rel,
      mimeType: "audio/mp4",
      transcript: { create: { text: "namaste", textEn: "hello", provider: "test", summary: "Wants a quote", actionItems: ["Send quote"] } },
    },
  });
  const task = await t.db.followUpTask.create({
    data: { clientId: `missed:${randomUUID()}`, userId: rep.id, contactId: contact.id, phoneE164: phone, occurredAt: new Date(), dueAt: new Date() },
  });
  return { contact, call, task, phone };
}

describe("public data API", () => {
  it("contacts: list, find by phone, get, page, scope checked", async () => {
    const s = await seed();
    const key = await newKey(["contacts:read"]);
    const byPhone = await get(`/v1/data/contacts?phone=${encodeURIComponent(s.phone.slice(3))}`, key);
    expect(byPhone.statusCode, byPhone.body).toBe(200);
    expect(byPhone.json().data.map((c: { id: string }) => c.id)).toEqual([s.contact.id]);
    expect((await get(`/v1/data/contacts/${s.contact.id}`, key)).json()).toMatchObject({ id: s.contact.id, name: "Data Lead", owner: { id: rep.id } });

    await seed();
    const p1 = (await get("/v1/data/contacts?limit=1", key)).json();
    expect(p1.data).toHaveLength(1);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = (await get(`/v1/data/contacts?limit=1&cursor=${p1.nextCursor}`, key)).json();
    expect(p2.data[0].id).not.toBe(p1.data[0].id);

    expect((await get(`/v1/data/contacts/${randomUUID()}`, key)).json().error.code).toBe("NOT_FOUND");
    expect((await get("/v1/data/contacts?phone=abc", key)).json().error.code).toBe("INVALID_REQUEST");
    expect((await get("/v1/data/calls", key)).json().error.code).toBe("FORBIDDEN_SCOPE");
  });

  it("contacts: update queues Zoho, notes go to the timeline, audited; nothing to delete", async () => {
    const s = await seed();
    const key = await newKey(["contacts:write", "contacts:read"]);
    const patch = await t.app.inject({ method: "PATCH", url: `/v1/data/contacts/${s.contact.id}`, headers: bearer(key), payload: { leadStatus: "Qualified", city: "Pune" } });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json()).toMatchObject({ leadStatus: "Qualified", city: "Pune" });
    expect((await t.db.contact.findUnique({ where: { id: s.contact.id } }))!.crmQueuedAt).not.toBeNull();
    expect((await t.app.inject({ method: "PATCH", url: `/v1/data/contacts/${s.contact.id}`, headers: bearer(key), payload: { ownerId: randomUUID() } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "PATCH", url: `/v1/data/contacts/${s.contact.id}`, headers: bearer(key), payload: { tags: ["not-a-real-tag-xyz"] } })).statusCode).toBe(400);

    const note = await t.app.inject({ method: "POST", url: `/v1/data/contacts/${s.contact.id}/notes`, headers: bearer(key), payload: { note: "From the CRM", repEmail: rep.email } });
    expect(note.statusCode, note.body).toBe(201);
    const a = await t.db.activity.findUnique({ where: { id: note.json().id } });
    expect(a).toMatchObject({ type: "NOTE", note: "From the CRM", userId: rep.id, contactId: s.contact.id });
    // No repEmail: written as the admin who made the key.
    const note2 = await t.app.inject({ method: "POST", url: `/v1/data/contacts/${s.contact.id}/notes`, headers: bearer(key), payload: { note: "Second" } });
    expect((await t.db.activity.findUnique({ where: { id: note2.json().id } }))!.userId).toBe(adminId);

    const audits = await t.db.auditLog.findMany({ where: { action: "API_WRITE", detail: { path: ["note", "contactId"], equals: s.contact.id } } });
    expect(audits.length).toBe(2);
    expect((await t.app.inject({ method: "DELETE", url: `/v1/data/contacts/${s.contact.id}`, headers: bearer(key) })).statusCode).toBe(404);
  });

  it("calls: list with filters, detail with transcript, recording with range, audited", async () => {
    const s = await seed();
    const key = await newKey(["calls:read", "recordings:read"]);
    const list = (await get(`/v1/data/calls?contactId=${s.contact.id}`, key)).json();
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ id: s.call.id, durationSec: 61, hasRecording: true, summary: "Wants a quote", rep: { id: rep.id } });
    expect((await get(`/v1/data/calls?repEmail=${encodeURIComponent(rep.email)}`, key)).json().data.some((c: { id: string }) => c.id === s.call.id)).toBe(true);
    const detail = (await get(`/v1/data/calls/${s.call.id}`, key)).json();
    expect(detail).toMatchObject({ transcript: { text: "namaste", textEn: "hello" }, actionItems: ["Send quote"] });
    expect(JSON.stringify(detail)).not.toContain("filePath");

    const full = await get(`/v1/data/calls/${s.call.id}/recording`, key);
    expect(full.statusCode).toBe(200);
    expect(full.body).toBe("0123456789");
    expect(full.headers["cache-control"]).toContain("no-store");
    const part = await get(`/v1/data/calls/${s.call.id}/recording`, key, { range: "bytes=2-4" });
    expect(part.statusCode).toBe(206);
    expect(part.body).toBe("234");
    expect(await t.db.auditLog.count({ where: { action: "DOWNLOAD", callId: s.call.id } })).toBe(2);

    await t.db.call.update({ where: { id: s.call.id }, data: { filePath: null, audioDeletedAt: new Date() } });
    expect((await get(`/v1/data/calls/${s.call.id}/recording`, key)).json().error.code).toBe("NOT_FOUND");
    const noRec = await newKey(["calls:read"]);
    expect((await get(`/v1/data/calls/${s.call.id}/recording`, noRec)).json().error.code).toBe("FORBIDDEN_SCOPE");
  });

  it("activities list and closing a follow-up (idempotent)", async () => {
    const s = await seed();
    const w = await newKey(["contacts:write"]);
    await t.app.inject({ method: "POST", url: `/v1/data/contacts/${s.contact.id}/notes`, headers: bearer(w), payload: { note: "Act", repEmail: rep.email } });
    const key = await newKey(["activities:read", "followups:write"]);
    const acts = (await get(`/v1/data/activities?contactId=${s.contact.id}`, key)).json();
    expect(acts.data[0]).toMatchObject({ contactId: s.contact.id, type: "NOTE", note: "Act", rep: { id: rep.id } });

    const close = await t.app.inject({ method: "POST", url: `/v1/data/followups/${s.task.id}/close`, headers: bearer(key), payload: {} });
    expect(close.statusCode, close.body).toBe(200);
    expect(close.json().state).toBe("DONE");
    const again = await t.app.inject({ method: "POST", url: `/v1/data/followups/${s.task.id}/close`, headers: bearer(key), payload: { action: "dismiss" } });
    expect(again.json().state).toBe("DONE");
    expect(await t.db.auditLog.count({ where: { action: "API_WRITE", detail: { path: ["followUpClose", "taskId"], equals: s.task.id } } })).toBe(1);
    expect((await t.app.inject({ method: "POST", url: `/v1/data/followups/${randomUUID()}/close`, headers: bearer(key), payload: {} })).statusCode).toBe(404);
  });

  it("the phone app's own /v1 routes are untouched, and the docs list the new endpoints", async () => {
    expect((await t.app.inject({ method: "GET", url: "/v1/contacts" })).json()).toEqual({ error: "Missing token" });
    const spec = (await t.app.inject({ method: "GET", url: "/v1/openapi.json" })).json();
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(["/v1/data/contacts", "/v1/data/calls/{id}/recording", "/v1/data/followups/{id}/close"]));
    expect(spec.paths["/v1/data/contacts/{id}"].patch).toBeTruthy();
    expect(spec.paths["/v1/data/contacts/{id}/notes"].post.responses["201"]).toBeTruthy();
    expect(spec.paths["/v1/data/calls/{id}/recording"].get.responses["206"]).toBeTruthy();
  });
});
