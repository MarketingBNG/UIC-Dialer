import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fillNames, zohoNameIndex } from "../src/crm/names.js";
import { CrmSync } from "../src/crm/sync.js";
import type { ZohoClient, ZohoModule, ZohoRecord } from "../src/crm/zoho.js";
import { setupTestApp } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;

/** Zoho with two pages of Contacts and one of Leads. */
const fakeZoho = (data: Record<ZohoModule, ZohoRecord[][]>) =>
  ({
    async *allRecords(module: ZohoModule, fields: string[]) {
      expect(fields).toContain("Phone");
      for (const page of data[module]) yield page;
    },
  }) as unknown as ZohoClient;

describe("Fill names from Zoho", () => {
  it("names only unnamed contacts; Contacts beat Leads, newer beats older; number-only names are ignored", async () => {
    const [a, b, c, d, e] = [mobile(), mobile(), mobile(), mobile(), mobile()];
    const zoho = fakeZoho({
      Contacts: [
        [{ id: "c1", Full_Name: "Asha Rao", Account_Name: { name: "Rao Exports", id: "x" }, Mobile: `+91 ${a}`, Modified_Time: "2026-01-01T00:00:00Z" }],
        [{ id: "c2", Full_Name: "Old Name", Phone: `0${c}`, Modified_Time: "2025-01-01T00:00:00Z" }, { id: "c3", Full_Name: "New Name", Phone: c, Modified_Time: "2026-06-01T00:00:00Z" }],
      ],
      Leads: [
        [
          { id: "l1", Full_Name: "Lead Asha", Company: "Other", Phone: a, Modified_Time: "2026-12-01T00:00:00Z" },
          { id: "l2", Full_Name: `+91${b}`, Last_Name: `+91${b}`, Phone: `+91${b}` },
          { id: "l3", First_Name: "Vik", Last_Name: "Shah", Company: "Shah & Co", Phone: `91-${d}` },
          { id: "l4", Full_Name: "Kept Elsewhere", Phone: e },
        ],
      ],
    });
    const { index, read } = await zohoNameIndex(zoho);
    expect(read).toBe(7);
    expect(index.get(a)).toMatchObject({ name: "Asha Rao", company: "Rao Exports", module: "Contacts" });
    expect(index.get(b)).toBeUndefined();
    expect(index.get(c)?.name).toBe("New Name");
    expect(index.get(d)).toMatchObject({ name: "Vik Shah", company: "Shah & Co" });

    await t.db.contact.createMany({
      data: [
        { phoneE164: `+91${a}` },
        { phoneE164: `+91${b}` },
        { phoneE164: `+91${c}`, name: `+91 ${c}`, company: "Mine" },
        { phoneE164: `+91${d}`, name: "" },
        { phoneE164: `+91${e}`, name: "Rep Typed This" },
      ],
    });
    const r = await fillNames(t.db, index);
    expect(r.filled).toBe(3);
    const byPhone = Object.fromEntries(
      (await t.db.contact.findMany({ where: { phoneE164: { in: [a, b, c, d, e].map((x) => `+91${x}`) } } })).map((x) => [x.phoneE164.slice(3), x]),
    );
    expect(byPhone[a]).toMatchObject({ name: "Asha Rao", company: "Rao Exports" });
    expect(byPhone[b]!.name).toBeNull();
    expect(byPhone[c]).toMatchObject({ name: "New Name", company: "Mine" });
    expect(byPhone[d]).toMatchObject({ name: "Vik Shah", company: "Shah & Co" });
    expect(byPhone[e]!.name).toBe("Rep Typed This");
    // A second run changes nothing.
    expect((await fillNames(t.db, index)).filled).toBe(0);
  });
});

describe("the daily read of all Zoho names", () => {
  it("a restart or update doesn't repeat it; a failed one is tried again after 6 hours", async () => {
    const H = 3600_000;
    let now = Date.parse("2026-12-24T05:00:00Z");
    let reads = 0;
    let fail = false;
    const zoho = {
      async *allRecords() {
        reads++;
        if (fail) throw new Error("Zoho is down");
        yield [];
      },
    } as unknown as ZohoClient;
    // A new CrmSync each time: what a restarted server has.
    const hourly = async () => {
      const crm = new CrmSync(t.db, zoho, { publicUrl: "http://localhost", summarizeEnabled: false, createUnknownLeads: false, now: () => new Date(now) });
      if (await crm.namesDue()) await crm.fillNamesFromZoho({ statuses: false }).catch(() => null);
    };
    await t.db.alertState.deleteMany({ where: { key: "zoho-names-read" } });
    await hourly();
    expect(reads).toBe(2); // Contacts and Leads
    for (let i = 0; i < 4; i++) await hourly();
    now += 23 * H;
    await hourly();
    expect(reads).toBe(2);
    now += H;
    fail = true;
    await hourly();
    expect(reads).toBe(3);
    now += 5 * H;
    await hourly();
    expect(reads).toBe(3);
    now += H;
    fail = false;
    await hourly();
    expect(reads).toBe(5);
  });
});
