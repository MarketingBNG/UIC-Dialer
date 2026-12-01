import { describe, expect, it } from "vitest";
import { callingReportText } from "../src/alerts/callingReport.js";

const rep = (name: string, o: Partial<Parameters<typeof callingReportText>[1][number]> = {}) => ({
  name, viaUic: 0, viaPhone: 0, answered: 0, notAnswered: 0, missed: 0, talkS: 0, ...o,
});

describe("daily calling report", () => {
  it("lists active reps, busiest first, with UIC vs phone dialer and CNR", () => {
    const t = callingReportText("2026-11-30", [
      rep("Idle"),
      rep("Madhu", { viaUic: 2, viaPhone: 3, answered: 3, notAnswered: 2, talkS: 600 }),
      rep("Ravi", { viaUic: 10, answered: 6, notAnswered: 4, missed: 1, talkS: 1800 }),
    ]);
    const lines = t.split("\n");
    expect(lines[0]).toBe("Daily calling report for 2026-11-30: 15 outgoing calls, 80% from UIC. 6 not answered, 1 missed.");
    expect(lines[1]).toBe("• Ravi: 10 out (10 UIC, 0 phone dialer), 6 answered, 4 not answered, 1 missed, 30 min talk");
    expect(lines[2]).toContain("• Madhu: 5 out (2 UIC, 3 phone dialer)");
    expect(t).not.toContain("Idle");
  });

  it("says so when nobody called", () => {
    expect(callingReportText("2026-11-30", [rep("Idle")])).toBe("Daily calling report for 2026-11-30: no calls.");
  });
});

describe("daily calling report (database)", () => {
  it("counts yesterday's calls per rep and sends once a day", async () => {
    const { setupTestApp, sha256, uniqueEmail } = await import("./helpers.js");
    const { randomBytes, randomUUID } = await import("node:crypto");
    const { dailyCallingReport } = await import("../src/alerts/callingReport.js");
    const t = await setupTestApp();
    try {
      const u = await t.db.user.create({ data: { email: uniqueEmail("cr"), name: "Report Rep" } });
      const now = new Date("2026-12-01T05:00:00Z"); // 10:30 IST
      const at = new Date("2026-11-30T06:00:00Z"); // yesterday 11:30 IST
      const mk = (direction: "OUTGOING" | "INCOMING" | "MISSED", durationS: number, via: "APP" | null) =>
        t.db.call.create({ data: { id: randomUUID(), userId: u.id, phoneE164: "+919800000001", direction, startedAt: at, durationS, via, status: "NO_RECORDING", originalSha256: sha256(randomBytes(8)) } });
      await mk("OUTGOING", 120, "APP");
      await mk("OUTGOING", 0, null);
      await mk("MISSED", 0, null);
      const sent: string[] = [];
      const send = async (s: string) => (sent.push(s), true);
      expect(await dailyCallingReport(t.db, send, now)).toBe(true);
      expect(sent[0]).toContain("• Report Rep: 2 out (1 UIC, 1 phone dialer), 1 answered, 1 not answered, 1 missed, 2 min talk");
      expect(await dailyCallingReport(t.db, send, now)).toBe(false);
    } finally {
      await t.app.close();
      await t.db.$disconnect();
    }
  });
});
