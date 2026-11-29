import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";

/**
 * Department structure: one Head (whole department), Managers (themselves + members who report to them),
 * Members (only their own calls, department or not). Mirrors callScope() / managedUsers() in auth/guards.ts.
 */
let t: Awaited<ReturnType<typeof setupTestApp>>;
type H = { cookie: string; origin: string };

const run = Math.random().toString(36).slice(2, 7);
const team = `dept-${run}`;
let admin: H;
const u: Record<string, { id: string; s: H }> = {};

async function mk(key: string, role: "ADMIN" | "MANAGER" | "AGENT", teamName: string | null, extra: { isHead?: boolean; managerId?: string } = {}) {
  const email = uniqueEmail(`dp-${key}`);
  const user = await t.db.user.create({ data: { email, role, team: teamName, ...extra } });
  u[key] = { id: user.id, s: await t.sessionFor(email) };
  return user;
}
async function call(userId: string) {
  return t.db.call.create({
    data: { userId, phoneE164: `+9198${Math.floor(Math.random() * 1e8).toString().padStart(8, "0")}`, direction: "OUTGOING", status: "NO_RECORDING", startedAt: new Date(), durationS: 30, originalSha256: randomUUID().replace(/-/g, "") },
  });
}
async function callIds(h: H, qs = ""): Promise<string[]> {
  const res = await t.app.inject({ url: `/api/calls?v=2&limit=100${qs}`, headers: h });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().items as { id: string }[]).map((c) => c.id);
}
const patch = (id: string, body: object) => t.app.inject({ method: "PATCH", url: `/api/users/${id}`, headers: admin, payload: body });

const calls: Record<string, string> = {};

beforeAll(async () => {
  t = await setupTestApp();
  const a = await mk("admin", "ADMIN", null);
  admin = u["admin"]!.s;
  void a;
  await mk("head", "MANAGER", team, { isHead: true });
  const m1 = await mk("mgr1", "MANAGER", team);
  const m2 = await mk("mgr2", "MANAGER", team);
  await mk("mem1", "AGENT", team, { managerId: m1.id });
  await mk("mem2", "AGENT", team, { managerId: m2.id });
  await mk("loose", "AGENT", team); // in the department, no manager yet
  await mk("outsider", "AGENT", null);
  for (const k of ["head", "mgr1", "mgr2", "mem1", "mem2", "loose", "outsider"]) calls[k] = (await call(u[k]!.id)).id;
});
afterAll(async () => {
  await t?.app.close();
});

describe("department visibility", () => {
  it("the Head sees the whole department, nobody outside it", async () => {
    const ids = await callIds(u["head"]!.s);
    for (const k of ["head", "mgr1", "mgr2", "mem1", "mem2", "loose"]) expect(ids).toContain(calls[k]);
    expect(ids).not.toContain(calls["outsider"]);
  });

  it("a Manager sees themselves and their own members only", async () => {
    const ids = await callIds(u["mgr1"]!.s);
    expect(ids.sort()).toEqual([calls["mgr1"]!, calls["mem1"]!].sort());
    // Asking for someone else's calls gives nothing.
    expect(await callIds(u["mgr1"]!.s, `&userId=${u["mem2"]!.id}`)).toEqual([]);
  });

  it("a Member sees only their own calls, even inside a department", async () => {
    expect(await callIds(u["mem1"]!.s)).toEqual([calls["mem1"]]);
    expect(await callIds(u["loose"]!.s)).toEqual([calls["loose"]]);
    // A member moved into a department still sees only their own.
    expect((await patch(u["outsider"]!.id, { team })).statusCode).toBe(200);
    expect(await callIds(u["outsider"]!.s)).toEqual([calls["outsider"]]);
  });
});

describe("department changes (PATCH /api/users/:id)", () => {
  it("one Head per department: a new Head moves the old one down to manager", async () => {
    const res = await patch(u["mgr2"]!.id, { isHead: true });
    expect(res.statusCode, res.body).toBe(200);
    const [oldHead, newHead] = await Promise.all([
      t.db.user.findUniqueOrThrow({ where: { id: u["head"]!.id } }),
      t.db.user.findUniqueOrThrow({ where: { id: u["mgr2"]!.id } }),
    ]);
    expect(newHead.isHead).toBe(true);
    expect(oldHead.isHead).toBe(false);
    expect(oldHead.role).toBe("MANAGER");
    // Swap back for the other tests.
    expect((await patch(u["head"]!.id, { isHead: true })).statusCode).toBe(200);
  });

  it("assigns a member to a manager in the same department only", async () => {
    expect((await patch(u["loose"]!.id, { managerId: u["mgr1"]!.id })).statusCode).toBe(200);
    expect(await callIds(u["mgr1"]!.s)).toContain(calls["loose"]);
    // A manager from another department (or not a manager) is refused.
    const other = await mk("otherMgr", "MANAGER", `other-${run}`);
    expect((await patch(u["loose"]!.id, { managerId: other.id })).statusCode).toBe(400);
    expect((await patch(u["loose"]!.id, { managerId: u["mem2"]!.id })).statusCode).toBe(400);
    expect((await patch(u["loose"]!.id, { managerId: null })).statusCode).toBe(200);
  });

  it("only a manager in a department can be Head", async () => {
    expect((await patch(u["mem1"]!.id, { isHead: true })).statusCode).toBe(400);
  });

  it("moving a member to another department drops their manager; demoting a manager frees their members", async () => {
    const mem = await mk("mover", "AGENT", team, { managerId: u["mgr1"]!.id });
    expect((await patch(mem.id, { team: `else-${run}` })).statusCode).toBe(200);
    expect((await t.db.user.findUniqueOrThrow({ where: { id: mem.id } })).managerId).toBeNull();

    expect((await patch(u["mgr2"]!.id, { role: "AGENT" })).statusCode).toBe(200);
    expect((await t.db.user.findUniqueOrThrow({ where: { id: u["mem2"]!.id } })).managerId).toBeNull();
    expect((await t.db.user.findUniqueOrThrow({ where: { id: u["mgr2"]!.id } })).isHead).toBe(false);
  });
});
