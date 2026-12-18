import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GmailAuth } from "../src/gmail/auth.js";
import { GmailSync, parseAddr } from "../src/gmail/sync.js";
import { encryptToken } from "../src/crm/repZoho.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const SECRET = "s".repeat(40);
const now = new Date("2026-12-18T12:00:00Z");
const ago = (h: number) => String(now.getTime() - h * 3600_000);

/** A tiny Gmail: messages by id, INBOX / SENT listing newest first, history pages, a 404 switch. */
function fakeGmail(self: string) {
  const msgs = new Map<string, { id: string; threadId: string; labelIds: string[]; internalDate: string; headers: Record<string, string> }>();
  const g = { msgs, history: [] as object[], historyId: "100", historyGone: false, bodyAsked: false, queried: false };
  const add = (id: string, threadId: string, labelIds: string[], hoursAgo: number, headers: Record<string, string>) =>
    msgs.set(id, { id, threadId, labelIds, internalDate: ago(hoursAgo), headers });
  const f = (async (input: string) => {
    const u = new URL(input);
    if (u.host === "oauth2.googleapis.com") return Response.json({ access_token: "at" });
    const path = u.pathname.replace("/gmail/v1/users/me", "");
    if (u.searchParams.has("q")) g.queried = true;
    if (path === "/profile") return Response.json({ emailAddress: self, historyId: g.historyId });
    if (path === "/messages") {
      const label = u.searchParams.get("labelIds")!;
      const list = [...msgs.values()].filter((m) => m.labelIds.includes(label)).sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
      return Response.json({ messages: list.map((m) => ({ id: m.id, threadId: m.threadId })) });
    }
    if (path.startsWith("/messages/")) {
      if (u.searchParams.get("format") !== "metadata") g.bodyAsked = true;
      const m = msgs.get(path.slice("/messages/".length));
      if (!m) return new Response("{}", { status: 404 });
      return Response.json({ id: m.id, threadId: m.threadId, labelIds: m.labelIds, internalDate: m.internalDate, payload: { headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })) } });
    }
    if (path === "/history") {
      if (g.historyGone) return new Response("{}", { status: 404 });
      const r = { history: g.history, historyId: g.historyId };
      g.history = [];
      return Response.json(r);
    }
    return new Response("{}", { status: 400 });
  }) as unknown as typeof fetch;
  return { g, add, f };
}

describe("Gmail sync", () => {
  it("parses addresses", () => {
    expect(parseAddr('"Shah, Ravi" <Ravi@Client.com>')).toEqual({ addr: "ravi@client.com", name: "Shah, Ravi" });
    expect(parseAddr("a@b.com")).toEqual({ addr: "a@b.com", name: null });
  });

  it("backfills 14 days of INBOX + SENT metadata, flags bulk mail, then follows history; a lost history id re-reads", async () => {
    const email = uniqueEmail("gsync");
    const rep = await t.db.user.create({ data: { email, role: "AGENT" } });
    await t.db.gmailConnection.create({ data: { userId: rep.id, email, refreshTokenEnc: encryptToken(SECRET, "rt") } });
    const { g, add, f } = fakeGmail(email);
    add("m1", "t1", ["INBOX", "UNREAD"], 48, { From: "Ravi Shah <ravi@client.com>", To: email, Subject: "GST quote?" });
    add("m2", "t1", ["SENT"], 47, { From: email, To: "ravi@client.com", Subject: "Re: GST quote?" });
    add("m3", "t3", ["INBOX", "CATEGORY_PROMOTIONS"], 30, { From: "Deals <offers@shop.com>", To: email, Subject: "Sale", "List-Unsubscribe": "<mailto:x@y>" });
    add("m4", "t4", ["INBOX"], 20 * 24, { From: "old@client.com", To: email, Subject: "Old" });
    const sync = new GmailSync(t.db, new GmailAuth(t.db, { clientId: "c", clientSecret: "s", secret: SECRET, fetch: f }), { fetch: f });

    await sync.syncUser(rep.id, now);
    const rows = async () => (await t.db.emailMessage.findMany({ where: { userId: rep.id }, orderBy: { gmailId: "asc" } }));
    let r = await rows();
    expect(r.map((m) => m.gmailId)).toEqual(["m1", "m2", "m3"]); // m4 is older than 14 days
    expect(r[0]).toMatchObject({ direction: "IN", fromAddr: "ravi@client.com", fromName: "Ravi Shah", subject: "GST quote?", bulk: false, threadId: "t1" });
    expect(r[1]).toMatchObject({ direction: "OUT", toAddrs: ["ravi@client.com"] });
    expect(r[2]!.bulk).toBe(true);
    expect((await t.db.gmailConnection.findUniqueOrThrow({ where: { userId: rep.id } })).historyId).toBe("100");
    expect(g.bodyAsked).toBe(false);
    expect(g.queried).toBe(false);

    // History: a new mail arrives, and m1 is archived (INBOX removed).
    add("m5", "t5", ["INBOX"], 1, { From: "neha@client.com", To: email, Subject: "Call me" });
    g.msgs.get("m1")!.labelIds = ["UNREAD"];
    g.history = [{ messagesAdded: [{ message: { id: "m5" } }] }, { labelsRemoved: [{ message: { id: "m1" } }] }];
    g.historyId = "120";
    await sync.syncUser(rep.id, now);
    r = await rows();
    expect(r.map((m) => m.gmailId)).toEqual(["m1", "m2", "m3", "m5"]);
    expect(r[0]!.labels).toEqual(["UNREAD"]);
    expect((await t.db.gmailConnection.findUniqueOrThrow({ where: { userId: rep.id } })).historyId).toBe("120");

    // Gmail forgot the history id: read the recent days again (no duplicates).
    g.historyGone = true;
    g.historyId = "200";
    await sync.syncUser(rep.id, now);
    expect((await rows()).length).toBe(4);
    expect((await t.db.gmailConnection.findUniqueOrThrow({ where: { userId: rep.id } })).historyId).toBe("200");
  });
});
