import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countBefore, phoneProblems, readDiag, shownToday } from "../src/devices/problems.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

// 8 Dec 2026, 12:40 IST.
const now = new Date("2026-12-08T07:10:00Z");
const base = { appVersion: "1.0.16", pendingCount: 0, gaveUpCount: 0, uploadError: null, diag: null };
const ctx = { now, latest: { versionCode: 323, versionName: "1.0.16" }, serverCallsAtShown: null, flagWaiting: 200 };

describe("phone problems", () => {
  it("a healthy phone, and an older app that reports nothing, have no problems", () => {
    expect(phoneProblems(base, ctx)).toEqual([]);
    expect(phoneProblems({ ...base, diag: "junk" }, ctx)).toEqual([]);
    expect(readDiag({ shownCalls: -1 })).toEqual({});
  });

  it("tiles behind the server", () => {
    const diag = { shownCalls: 0, shownTalkS: 0, shownAt: "2026-12-08T07:00:00Z" };
    expect(phoneProblems({ ...base, diag }, { ...ctx, serverCallsAtShown: 21 })).toEqual([
      { level: "danger", text: "App showed 0 calls at 12:30 but the server had 21" },
    ]);
    expect(phoneProblems({ ...base, diag: { ...diag, shownCalls: 21 } }, { ...ctx, serverCallsAtShown: 21 })).toEqual([]);
    // Loaded yesterday (IST): not comparable with today's count.
    expect(shownToday({ shownCalls: 0, shownAt: "2026-12-07T18:00:00Z" }, now)).toBeNull();
    expect(shownToday({ shownCalls: 0, shownAt: "2026-12-07T18:31:00Z" }, now)).not.toBeNull();
  });

  it("recording folders: switched off on the phone, or recordings saved where the app doesn't look", () => {
    expect(phoneProblems({ ...base, diag: { excludedFolders: ["Music/Voice notes"], seen7d: 0 } }, ctx)).toEqual([
      { level: "warning", text: "Extra recording folder switched off in this phone's app setup: Music/Voice notes" },
    ]);
    expect(phoneProblems({ ...base, diag: { seen7d: 0, audioFolders7d: { "Recordings/Voice Recorder": 2, "Call/New": 9 } } }, ctx)).toEqual([
      { level: "danger", text: "The app sees no recordings in its folders. Audio from the last 7 days is in: Call/New (9), Recordings/Voice Recorder (2)" },
    ]);
    // Recordings seen, or nothing recent on the phone at all: nothing to say.
    expect(phoneProblems({ ...base, diag: { seen7d: 4, audioFolders7d: { "Recordings/Call": 4 } } }, ctx)).toEqual([]);
    expect(phoneProblems({ ...base, diag: { seen7d: 0 } }, ctx)).toEqual([]);
  });

  it("arrivals within the last 3 minutes before the phone loaded don't count", () => {
    const shownAt = new Date("2026-12-08T07:00:00Z");
    const arrivals = [new Date("2026-12-08T06:00:00Z"), new Date("2026-12-08T06:57:00Z"), new Date("2026-12-08T06:58:30Z"), new Date("2026-12-08T07:05:00Z")];
    expect(countBefore(arrivals, shownAt)).toBe(2);
  });

  it("old version with the updater's reason; waiting split; upload error; skips; refused request", () => {
    const p = phoneProblems(
      {
        appVersion: "0.3.183",
        pendingCount: 10_981,
        gaveUpCount: 4,
        uploadError: "expected 17449 bytes but received 24576",
        diag: {
          versionCode: 183,
          pendingNew: 3,
          pendingOld: 10_978,
          updateResult: "Install refused: blocked by Play Protect",
          skipped7d: { "Personal contact (business-only mode)": 14, "File missing": 0, "Hidden or unknown number (business-only mode)": 2 },
          apiError: "GET /v1/me/today: 500",
          apiErrorAt: "2026-12-08T06:00:00Z",
        },
      },
      ctx,
    );
    expect(p.map((x) => x.text)).toEqual([
      "Old app version 0.3.183 (latest is 1.0.16). Updater: Install refused: blocked by Play Protect",
      "10,981 recordings waiting to upload (3 new, 10,978 older recordings)",
      "Uploads failing: expected 17449 bytes but received 24576",
      "4 recordings given up after 5 tries",
      "Last refused request at 11:30: GET /v1/me/today: 500",
      "Not uploaded in 7 days: 14 × Personal contact (business-only mode); 2 × Hidden or unknown number (business-only mode)",
    ]);
    // An app that doesn't send its versionCode is compared by name; 200 waiting is not over the limit of 200.
    expect(phoneProblems({ ...base, appVersion: "0.3.136", pendingCount: 200 }, ctx).map((x) => x.text)).toEqual(["Old app version 0.3.136 (latest is 1.0.16)"]);
    // A refused request from yesterday is not shown.
    expect(phoneProblems({ ...base, diag: { apiError: "x", apiErrorAt: "2026-12-07T06:00:00Z" } }, ctx)).toEqual([]);
    // "Send report" from the app: shown for 24 hours, with the rep's message.
    const sent = (ms: number) => new Date(ctx.now.getTime() - ms).toISOString();
    expect(phoneProblems({ ...base, diag: { reportAt: "2026-12-08T06:00:00Z", reportNote: " Calls show 0 " } }, { ...ctx, now: new Date("2026-12-08T07:00:00Z") })).toEqual([
      { level: "danger", text: 'Report sent from the phone at 11:30: "Calls show 0"' },
    ]);
    expect(phoneProblems({ ...base, diag: { reportAt: sent(3600_000) } }, ctx)[0]!.text).toMatch(/^Report sent from the phone at \d\d:\d\d( yesterday)? \(no message\)$/);
    expect(phoneProblems({ ...base, diag: { reportAt: sent(25 * 3600_000), reportNote: "old" } }, ctx)).toEqual([]);
  });

  it("heartbeat stores diag; /api/devices says the tile is behind", async () => {
    const email = uniqueEmail("diag");
    const phone = await t.loginDevice(email);
    const user = await t.db.user.findUniqueOrThrow({ where: { email } });
    const tenMinAgo = new Date(Date.now() - 10 * 60_000);
    for (let i = 0; i < 2; i++) {
      await t.db.call.create({ data: { userId: user.id, startedAt: tenMinAgo, originalSha256: `diag-${email}-${i}`, status: "NO_RECORDING", durationS: 40, createdAt: tenMinAgo } });
    }
    const beat = (diag: object) =>
      t.app.inject({ method: "POST", url: "/v1/device/heartbeat", headers: phone.headers, payload: { pendingCount: 0, permissionsOk: true, diag } });
    expect((await beat({ shownCalls: 0, shownTalkS: 0, shownAt: new Date().toISOString(), pendingNew: 0, pendingOld: 0 })).statusCode).toBe(204);

    const admin = uniqueEmail("diagadmin");
    await t.db.user.create({ data: { email: admin, role: "ADMIN" } });
    const list = async () =>
      (await t.app.inject({ method: "GET", url: "/api/devices", headers: await t.sessionFor(admin) })).json().find((x: { user: { email: string } }) => x.user.email === email);
    // Skipped when the 10 minutes cross IST midnight (the calls would be yesterday's).
    const sameDay = new Date(tenMinAgo.getTime() + 330 * 60_000).toISOString().slice(0, 10) === new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const d = await list();
    expect(d.diag).toMatchObject({ shownCalls: 0 });
    if (sameDay) expect(d.problems.map((p: { text: string }) => p.text).join()).toMatch(/^App showed 0 calls at \d\d:\d\d but the server had 2$/);

    // The tile catches up: no problem. A heartbeat without diag keeps what was stored.
    await beat({ shownCalls: 2, shownTalkS: 80, shownAt: new Date().toISOString() });
    await t.app.inject({ method: "POST", url: "/v1/device/heartbeat", headers: phone.headers, payload: { pendingCount: 0, permissionsOk: true } });
    const ok = await list();
    expect(ok.problems).toEqual([]);
    expect(ok.diag).toMatchObject({ shownCalls: 2 });
  });
});
