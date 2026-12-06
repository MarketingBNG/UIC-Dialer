import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, uniqueEmail } from "./helpers.js";

/**
 * Audit of every /api/calls filter against a JS reference model of the seeded calls.
 * Every admin query is pinned to this file's users (userId / own words) because the test DB is shared.
 */
let t: Awaited<ReturnType<typeof setupTestApp>>;

type Dir = "INCOMING" | "OUTGOING" | "MISSED" | "UNKNOWN";
type Status = "PENDING_UPLOAD" | "UPLOADED" | "TRANSCRIBING" | "TRANSCRIBED" | "FAILED" | "NO_RECORDING";
type Seed = {
  id: string; userId: string; phoneE164: string; contactName: string | null; direction: Dir; status: Status;
  startedAt: Date; durationS: number | null; logType: string | null; tag: string | null; text: string | null;
};

const DIRS: Dir[] = ["INCOMING", "OUTGOING", "MISSED", "UNKNOWN"];
const STATUSES: Status[] = ["UPLOADED", "NO_RECORDING", "TRANSCRIBED", "PENDING_UPLOAD", "FAILED", "TRANSCRIBING"];
const LOG_TYPES = [null, "INCOMING", "MISSED", "REJECTED", "OUTGOING", "VOICEMAIL"];
const TAGS = [null, "VOICEMAIL", "NO_SPEECH"];
const NOT_CONNECTED = ["MISSED", "REJECTED", "BLOCKED", "VOICEMAIL"];

const run = String(Math.floor(Math.random() * 900) + 100); // 3 digits, keeps numbers unique per run
const W = { said: `zqsaid${run}`, name: `zqname${run}`, company: `zqco${run}`, bulk: `zqbulk${run}` };
const phoneOf = (i: number) => `+9197${run}${String(i).padStart(5, "0")}`;

let admin: { cookie: string; origin: string };
let mgrTeam: typeof admin, mgrNoTeam: typeof admin, agentP: typeof admin, agentA: typeof admin;
let P: string, A: string, OWNER: string, MGRN: string;
const seeds: Seed[] = [];
const owned = new Set<string>(); // phones whose lead OWNER owns
let leadName = new Map<string, { name: string; company: string }>();

// A tagged transcript (voicemail / no talk) is not a conversation (src/activity/stats.ts callAnswered).
const answered = (c: Seed) =>
  c.direction !== "MISSED" &&
  !c.tag &&
  (c.status !== "NO_RECORDING" || ((c.durationS ?? 0) > 0 && (c.logType === null || !NOT_CONNECTED.includes(c.logType))));

async function list(headers: typeof admin, qs: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 200; i++) {
    const res: { statusCode: number; body: string; json: () => any } = await t.app.inject({ url: `/api/calls?limit=100&${qs}${cursor ? `&cursor=${cursor}` : ""}`, headers });
    expect(res.statusCode, res.body).toBe(200);
    const body: { items: { id: string }[]; nextCursor: string | null } = res.json();
    ids.push(...body.items.map((c) => c.id));
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  return ids;
}
const newestFirst = (rows: Seed[]) =>
  [...rows].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)).map((r) => r.id);

beforeAll(async () => {
  t = await setupTestApp();
  const mk = async (prefix: string, role: "ADMIN" | "MANAGER" | "AGENT", team: string | null, name?: string) => {
    const email = uniqueEmail(prefix);
    const u = await t.db.user.create({ data: { email, role, team, name: name ?? null, isHead: role === "MANAGER" && !!team } });
    return { u, s: await t.sessionFor(email) };
  };
  const team = `T-${randomUUID().slice(0, 8)}`;
  admin = (await mk("fa-admin", "ADMIN", null)).s;
  const mt = await mk("fa-mgrt", "MANAGER", team); mgrTeam = mt.s;
  const mn = await mk("fa-mgrn", "MANAGER", null); mgrNoTeam = mn.s; MGRN = mn.u.id;
  const p = await mk("fa-prateek", "AGENT", null, "Prateek"); agentP = p.s; P = p.u.id;
  const a = await mk("fa-agenta", "AGENT", team); agentA = a.s; A = a.u.id;
  OWNER = (await mk("fa-owner", "AGENT", null)).u.id;

  // P: 1300 calls from May 2026 to late Nov 2026 (more than 6 months back), all combinations.
  const end = Date.parse("2026-11-28T12:00:00Z");
  const start = Date.parse("2026-05-01T00:00:00Z");
  const N = 1300;
  for (let i = 0; i < N; i++) {
    const phoneIdx = i % 60;
    const status = STATUSES[i % 6]!;
    const hasTranscript = status === "TRANSCRIBED" || (status === "UPLOADED" && i % 4 === 0);
    // The oldest 30 calls are the only VOICEMAIL-tagged ones (to catch a search cap applied before the tag filter).
    const tag = hasTranscript ? (i >= N - 30 ? "VOICEMAIL" : i % 5 === 0 ? "NO_SPEECH" : null) : null;
    seeds.push({
      id: randomUUID(), userId: P, phoneE164: phoneOf(phoneIdx),
      contactName: i % 7 === 0 ? `Cust ${W.name}` : `Cust ${W.bulk}`,
      direction: DIRS[i % 4]!, status,
      startedAt: new Date(end - Math.floor(((end - start) * i) / N)),
      durationS: [null, 0, 12, 45][i % 4 === 1 ? 1 : (i >> 2) % 4]!,
      logType: LOG_TYPES[(i >> 1) % 6]!,
      tag, text: hasTranscript ? (i % 3 === 0 ? `hello ${W.said} invoice` : "plain talk") : null,
    });
  }
  // IST day boundary probes for Aug 2026: 00:00 IST Aug 1 = 18:30Z Jul 31.
  const probe = (iso: string, extra: Partial<Seed> = {}) =>
    seeds.push({ id: randomUUID(), userId: P, phoneE164: phoneOf(900), contactName: "Probe", direction: "OUTGOING",
      status: "UPLOADED", startedAt: new Date(iso), durationS: 30, logType: null, tag: null, text: null, ...extra });
  probe("2026-07-31T18:29:59.999Z"); // Jul 31 23:59:59.999 IST: out
  probe("2026-07-31T18:30:00.000Z"); // Aug 1 00:00 IST: in
  probe("2026-08-31T18:29:59.000Z"); // Aug 31 23:59:59 IST: in
  probe("2026-08-31T18:30:00.000Z"); // Sep 1 00:00 IST: out
  // A: 40 calls on the manager's team.
  for (let i = 0; i < 40; i++) {
    seeds.push({ id: randomUUID(), userId: A, phoneE164: phoneOf(i % 10), contactName: `Cust ${W.name}`,
      direction: DIRS[i % 4]!, status: STATUSES[i % 6]!, startedAt: new Date(end - i * 86400e3 * 5),
      durationS: 20, logType: null, tag: null, text: STATUSES[i % 6] === "TRANSCRIBED" ? `hi ${W.said}` : null });
  }

  await t.db.call.createMany({
    data: seeds.map((s) => ({ id: s.id, userId: s.userId, phoneE164: s.phoneE164, contactName: s.contactName,
      direction: s.direction, status: s.status, startedAt: s.startedAt, durationS: s.durationS, logType: s.logType,
      originalSha256: randomUUID() })),
  });
  await t.db.transcript.createMany({
    data: seeds.filter((s) => s.text !== null).map((s) => ({ callId: s.id, text: s.text!, provider: "test", tag: s.tag })),
  });
  // Leads: phones 0..19 owned by OWNER; phones 0..4 carry the company word, 5..9 a lead name word.
  for (let i = 0; i < 20; i++) {
    const name = i >= 5 && i < 10 ? `Lead ${W.company}x` : `Lead ${i}`;
    const company = i < 5 ? `${W.company} Pvt` : "Other";
    await t.db.contact.create({ data: { phoneE164: phoneOf(i), name, company, ownerId: OWNER } });
    owned.add(phoneOf(i));
    leadName.set(phoneOf(i), { name, company });
  }
}, 120_000);

afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const ofUser = (u: string) => seeds.filter((s) => s.userId === u);
const v1 = (rows: Seed[]) => rows.filter((s) => s.status !== "NO_RECORDING");
const sorted = (a: string[]) => [...a].sort();
const matches = (s: Seed, q: string) => {
  const ql = q.toLowerCase();
  const lead = leadName.get(s.phoneE164);
  return (
    (s.contactName ?? "").toLowerCase().includes(ql) ||
    !!(lead && (lead.name.toLowerCase().includes(ql) || lead.company.toLowerCase().includes(ql))) ||
    !!(s.text && s.text.toLowerCase().split(/\s+/).some((w) => w.startsWith(ql))) ||
    (/^[\d\s+()-]+$/.test(q) && s.phoneE164.includes(q.replace(/\D/g, "").replace(/^91(?=\d{10})/, "").slice(-10)))
  );
};

describe("calls filters audit", () => {
  it("no filter: v=1 hides NO_RECORDING, v=2 shows all; pages are newest first with no gaps or dupes", async () => {
    const got2 = await list(admin, `v=2&userId=${P}`);
    expect(got2.length).toBe(1304);
    expect(new Set(got2).size).toBe(got2.length);
    expect(got2).toEqual(newestFirst(ofUser(P)));
    const got1 = await list(admin, `userId=${P}`);
    expect(got1).toEqual(newestFirst(v1(ofUser(P))));
  });

  it("direction and status, each value", async () => {
    for (const d of DIRS) {
      expect(sorted(await list(admin, `v=2&userId=${P}&direction=${d}`)), d).toEqual(sorted(ofUser(P).filter((s) => s.direction === d).map((s) => s.id)));
    }
    for (const st of STATUSES) {
      expect(sorted(await list(admin, `v=2&userId=${P}&status=${st}`)), st).toEqual(sorted(ofUser(P).filter((s) => s.status === st).map((s) => s.id)));
    }
    // v=1 + status=NO_RECORDING: nothing (old apps can't decode it).
    expect(await list(admin, `userId=${P}&status=NO_RECORDING`)).toEqual([]);
  });

  it("answered true/false partition the calls", async () => {
    const yes = await list(admin, `v=2&userId=${P}&answered=true`);
    const no = await list(admin, `v=2&userId=${P}&answered=false`);
    expect(sorted(yes)).toEqual(sorted(ofUser(P).filter(answered).map((s) => s.id)));
    expect(sorted(no)).toEqual(sorted(ofUser(P).filter((s) => !answered(s)).map((s) => s.id)));
    expect(yes.length + no.length).toBe(1304);
  });

  it("tag VOICEMAIL / NO_SPEECH / ANY", async () => {
    for (const tag of ["VOICEMAIL", "NO_SPEECH"]) {
      expect(sorted(await list(admin, `v=2&userId=${P}&tag=${tag}`)), tag).toEqual(sorted(ofUser(P).filter((s) => s.tag === tag).map((s) => s.id)));
    }
    expect(sorted(await list(admin, `v=2&userId=${P}&tag=ANY`))).toEqual(sorted(ofUser(P).filter((s) => s.tag).map((s) => s.id)));
  });

  it("from/to on IST day boundaries, with minute and second precision", async () => {
    const inAug = (s: Seed) => s.startedAt >= new Date("2026-07-31T18:30:00Z") && s.startedAt <= new Date("2026-08-31T18:29:59.999Z");
    const want = sorted(ofUser(P).filter(inAug).map((s) => s.id));
    const enc = encodeURIComponent;
    expect(sorted(await list(admin, `v=2&userId=${P}&from=${enc("2026-08-01T00:00+05:30")}&to=${enc("2026-08-31T23:59:59.999+05:30")}`))).toEqual(want);
    expect(sorted(await list(admin, `v=2&userId=${P}&from=${enc("2026-08-01T00:00:00+05:30")}&to=${enc("2026-08-31T23:59:59.999+05:30")}`))).toEqual(want);
    // Only from (older than 6 months stays visible with no range).
    const old = await list(admin, `v=2&userId=${P}&to=${enc("2026-05-31T23:59+05:30")}`);
    expect(sorted(old)).toEqual(sorted(ofUser(P).filter((s) => s.startedAt <= new Date("2026-05-31T18:29:00Z")).map((s) => s.id)));
    expect(old.length).toBeGreaterThan(100);
    const sinceOct = await list(admin, `v=2&userId=${P}&from=${enc("2026-10-01T00:00+05:30")}`);
    expect(sorted(sinceOct)).toEqual(sorted(ofUser(P).filter((s) => s.startedAt >= new Date("2026-09-30T18:30:00Z")).map((s) => s.id)));
  });

  it("phone filter (with +91, spaces, leading 0)", async () => {
    const want = sorted(ofUser(P).filter((s) => s.phoneE164 === phoneOf(3)).map((s) => s.id));
    const ten = phoneOf(3).slice(3);
    for (const form of [phoneOf(3), ten, `0${ten}`, `+91 ${ten.slice(0, 5)} ${ten.slice(5)}`]) {
      expect(sorted(await list(admin, `v=2&userId=${P}&phone=${encodeURIComponent(form)}`)), form).toEqual(want);
    }
  });

  it("ownerId: calls with leads owned by that user", async () => {
    expect(sorted(await list(admin, `v=2&userId=${P}&ownerId=${OWNER}`))).toEqual(sorted(ofUser(P).filter((s) => owned.has(s.phoneE164)).map((s) => s.id)));
    expect(await list(admin, `v=2&ownerId=${MGRN}`)).toEqual([]);
  });

  it("q: word said, contact name, lead name, company, number", async () => {
    for (const q of [W.said, W.name, `${W.company}x`, W.company, phoneOf(7).slice(3), phoneOf(7).slice(-6)]) {
      const want = sorted(ofUser(P).filter((s) => matches(s, q)).map((s) => s.id));
      expect(want.length, q).toBeGreaterThan(0);
      expect(want.length, q).toBeLessThan(1000);
      expect(sorted(await list(admin, `v=2&userId=${P}&q=${encodeURIComponent(q)}`)), q).toEqual(want);
    }
  });

  it("q combined with every other filter (search path ANDed with listWhere)", async () => {
    const q = W.said;
    const base = ofUser(P).filter((s) => matches(s, q));
    const cases: [string, (s: Seed) => boolean][] = [
      ["direction=INCOMING", (s) => s.direction === "INCOMING"],
      ["status=TRANSCRIBED", (s) => s.status === "TRANSCRIBED"],
      ["answered=false", (s) => !answered(s)],
      ["tag=NO_SPEECH", (s) => s.tag === "NO_SPEECH"],
      [`ownerId=${OWNER}`, (s) => owned.has(s.phoneE164)],
      [`phone=${phoneOf(9).slice(3)}`, (s) => s.phoneE164 === phoneOf(9)],
      [`from=${encodeURIComponent("2026-08-01T00:00+05:30")}`, (s) => s.startedAt >= new Date("2026-07-31T18:30:00Z")],
    ];
    for (const [qs, f] of cases) {
      expect(sorted(await list(admin, `v=2&userId=${P}&q=${q}&${qs}`)), qs).toEqual(sorted(base.filter(f).map((s) => s.id)));
    }
  });

  it("q matching more than 1000 calls still finds old matches when other filters narrow it", async () => {
    // Every P call's contact name has "Cust"; only the 30 oldest are VOICEMAIL-tagged.
    const want = sorted(ofUser(P).filter((s) => matches(s, "Cust") && s.tag === "VOICEMAIL").map((s) => s.id));
    expect(want.length).toBe(ofUser(P).filter((s) => s.tag === "VOICEMAIL").length);
    expect(want.length).toBeGreaterThan(0);
    expect(sorted(await list(admin, `v=2&userId=${P}&q=Cust&tag=VOICEMAIL`))).toEqual(want);
    const wantOwned = sorted(ofUser(P).filter((s) => owned.has(s.phoneE164) && s.startedAt < new Date("2026-06-01T00:00:00Z")).map((s) => s.id));
    expect(sorted(await list(admin, `v=2&userId=${P}&q=Cust&ownerId=${OWNER}&to=2026-06-01T00:00:00Z`))).toEqual(wantOwned);
  });

  it("role scoping", async () => {
    // Agent with no team sees only own calls, even when asking for another user.
    expect(sorted(await list(agentP, "v=2"))).toEqual(sorted(ofUser(P).map((s) => s.id)));
    expect(await list(agentP, `v=2&userId=${A}`)).toEqual([]);
    expect(sorted(await list(agentA, `v=2&q=${W.name}`))).toEqual(sorted(ofUser(A).filter((s) => matches(s, W.name)).map((s) => s.id)));
    // Manager with a team: only that team (A), not the teamless P.
    expect(sorted(await list(mgrTeam, "v=2"))).toEqual(sorted(ofUser(A).map((s) => s.id)));
    expect(await list(mgrTeam, `v=2&userId=${P}`)).toEqual([]);
    expect(sorted(await list(mgrTeam, `v=2&q=${W.said}`))).toEqual(sorted(ofUser(A).filter((s) => matches(s, W.said)).map((s) => s.id)));
    // Manager without a team: only own calls (none).
    expect(await list(mgrNoTeam, "v=2")).toEqual([]);
    expect(await list(mgrNoTeam, `v=2&userId=${P}`)).toEqual([]);
    // Admin sees the teamless agent.
    expect((await list(admin, `v=2&userId=${P}`)).length).toBe(1304);
  });

  it("export uses the same filters and scope", async () => {
    const rows = async (h: typeof admin, qs: string) => {
      const res = await t.app.inject({ url: `/api/calls/export?${qs}`, headers: h });
      expect(res.statusCode, res.body).toBe(200);
      return res.body.trim().split("\r\n").length - 1;
    };
    expect(await rows(admin, `v=2&userId=${P}`)).toBe(1304);
    expect(await rows(admin, `userId=${P}`)).toBe(v1(ofUser(P)).length);
    expect(await rows(admin, `v=2&userId=${P}&answered=false&direction=MISSED`)).toBe(ofUser(P).filter((s) => s.direction === "MISSED").length);
    expect(await rows(admin, `v=2&userId=${P}&q=${W.said}&status=TRANSCRIBED`)).toBe(ofUser(P).filter((s) => matches(s, W.said) && s.status === "TRANSCRIBED").length);
    expect(await rows(mgrTeam, `v=2&userId=${P}`)).toBe(0);
    expect(await rows(mgrTeam, "v=2")).toBe(40);
    const agentRes = await t.app.inject({ url: "/api/calls/export?v=2", headers: agentP });
    expect(agentRes.statusCode).toBe(403);
  });
});
