import { randomUUID } from "node:crypto";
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

const randomMobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const post = (headers: Record<string, string>, body: Record<string, unknown>) =>
  t.app.inject({ method: "POST", url: "/v1/activities", headers, payload: { clientId: randomUUID(), type: "CALL", occurredAt: new Date().toISOString(), outcome: "INTERESTED", ...body } });

describe("an outcome on another rep's contact", () => {
  it("logs the call but leaves the contact's name and lead status alone", async () => {
    const owner = await t.loginDevice(uniqueEmail("own"));
    const other = await t.loginDevice(uniqueEmail("oth"));
    const phone = randomMobile();
    const first = await post(owner.headers, { phone, name: "Owner's name", leadStatus: "Qualified" });
    expect(first.statusCode).toBe(200);
    const id = first.json().contact.id as string;

    const second = await post(other.headers, { phone, name: "Changed by someone else", company: "Other Co", leadStatus: null });
    expect(second.statusCode).toBe(200);
    const c = await t.db.contact.findUniqueOrThrow({ where: { id } });
    expect([c.name, c.company, c.leadStatus, c.ownerId]).toEqual(["Owner's name", null, "Qualified", owner.user.id]);
    // The call itself is on record.
    expect(await t.db.activity.count({ where: { contactId: id, userId: other.user.id } })).toBe(1);

    // The owner can still change their own contact.
    await post(owner.headers, { phone, name: "New name" });
    expect((await t.db.contact.findUniqueOrThrow({ where: { id } })).name).toBe("New name");
  });
});
