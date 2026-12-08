import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let mgr: Record<string, string>;
let mine: Awaited<ReturnType<typeof t.loginDevice>>;
let other: Awaited<ReturnType<typeof t.loginDevice>>;
const randomMobile = () => `+919${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

beforeAll(async () => {
  t = await setupTestApp();
  const team = `scope-${randomUUID().slice(0, 6)}`;
  const mgrEmail = uniqueEmail("scmgr");
  await t.db.user.create({ data: { email: mgrEmail, role: "MANAGER", team, isHead: true } });
  mgr = await t.sessionFor(mgrEmail);
  mine = await t.loginDevice(uniqueEmail("scmine"), "AGENT", team);
  other = await t.loginDevice(uniqueEmail("scother"), "AGENT", `other-${randomUUID().slice(0, 6)}`);
  await t.db.contact.create({ data: { phoneE164: randomMobile(), ownerId: mine.user.id } });
  await t.db.contact.create({ data: { phoneE164: randomMobile(), ownerId: other.user.id } });
});

describe("a department manager sees their own department only", () => {
  const get = async (url: string) => (await t.app.inject({ method: "GET", url, headers: mgr })).json();

  it("users", async () => {
    const ids = (await get("/api/users")).map((u: { id: string }) => u.id);
    expect(ids).toContain(mine.user.id);
    expect(ids).not.toContain(other.user.id);
  });

  it("phones", async () => {
    const body = await get("/api/devices");
    const ids = (Array.isArray(body) ? body : body.items).map((d: { user: { id: string } }) => d.user.id);
    expect(ids).toContain(mine.user.id);
    expect(ids).not.toContain(other.user.id);
  });

  it("contact owners", async () => {
    const ids = (await get("/api/contacts/owners")).map((o: { ownerId: string }) => o.ownerId);
    expect(ids).toContain(mine.user.id);
    expect(ids).not.toContain(other.user.id);
  });

  it("browser sign-ins", async () => {
    const ids = (await get("/api/web-sessions")).items.map((s: { user: { id: string } }) => s.user.id);
    expect(ids).not.toContain(other.user.id);
  });
});
