import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ZohoApiUsage, istDay, usageOp, usageReport } from "../src/crm/apiUsage.js";
import { isIndiaNight } from "../src/crm/sync.js";
import { setupTestApp } from "./helpers.js";

describe("Zoho API usage counter", () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>;
  beforeAll(async () => {
    t = await setupTestApp();
  });
  afterAll(async () => {
    await t.app.close();
    await t.db.$disconnect();
  });

  it("names a request by method and path, without the query and with record ids as :id", () => {
    expect(usageOp("get", "Calls/search?criteria=x")).toBe("GET Calls/search");
    expect(usageOp("PUT", "Calls/863422000036083178")).toBe("PUT Calls/:id");
    expect(usageOp("POST", "Leads/863422000035061157/actions/add_tags")).toBe("POST Leads/:id/actions/add_tags");
  });

  it("adds counts per India day, sender and kind, and keeps adding across flushes", async () => {
    const at = new Date("2026-12-23T20:00:00Z"); // 1:30 am on the 24th in India
    const u = new ZohoApiUsage(() => at);
    u.add("shared", "GET", "Calls/search?x=1");
    u.add("shared", "GET", "Calls/search?x=2");
    u.add("rep", "POST", "Calls");
    expect(await u.flush(t.db)).toBe(3);
    u.add("shared", "GET", "Calls/search");
    expect(await u.flush(t.db)).toBe(1);
    expect(await u.flush(t.db)).toBe(0);
    expect(istDay(at)).toBe("2026-12-24");
    const r = await usageReport(t.db, 400, "2026-12-24");
    const day = r.days.find((d) => d.day === "2026-12-24");
    expect(day).toEqual({ day: "2026-12-24", total: 4, shared: 3, rep: 1 });
    expect(r.top[0]).toEqual({ op: "GET Calls/search", count: 3 });
  });

  it("night is 10 pm to 8 am India time", () => {
    expect(isIndiaNight(new Date("2026-12-23T16:29:00Z"))).toBe(false); // 9:59 pm
    expect(isIndiaNight(new Date("2026-12-23T16:30:00Z"))).toBe(true); // 10 pm
    expect(isIndiaNight(new Date("2026-12-24T02:29:00Z"))).toBe(true); // 7:59 am
    expect(isIndiaNight(new Date("2026-12-24T02:30:00Z"))).toBe(false); // 8 am
  });
});
