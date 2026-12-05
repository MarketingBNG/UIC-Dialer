import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateChecks } from "../src/alerts/checks.js";
import { bucketName, callsWithoutRecordings, fewRecordings, isThrottled } from "../src/devices/health.js";
import type { LocalStorage } from "../src/storage/local.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
const disk = { diskUsage: async () => ({ totalBytes: 100, freeBytes: 90 }) } as unknown as LocalStorage;

beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

describe("device health flags", () => {
  it("bucket names and flags", () => {
    expect(bucketName(10)).toBe("WORKING_SET");
    expect(bucketName(30)).toBe("RARE");
    expect(bucketName(45)).toBe("RESTRICTED");
    expect(bucketName(null)).toBeNull();
    expect(isThrottled({ standbyBucket: 20, calls7d: null, recordings7d: null })).toBe(false);
    expect(isThrottled({ standbyBucket: 30, calls7d: null, recordings7d: null })).toBe(true);
    expect(callsWithoutRecordings({ standbyBucket: null, calls7d: 6, recordings7d: 0 })).toBe(true);
    expect(callsWithoutRecordings({ standbyBucket: null, calls7d: 5, recordings7d: 0 })).toBe(false);
    expect(callsWithoutRecordings({ standbyBucket: null, calls7d: 9, recordings7d: 1 })).toBe(false);
    expect(callsWithoutRecordings({ standbyBucket: null, calls7d: 9, recordings7d: null })).toBe(false);
  });

  it("heartbeat stores the new fields; /api/devices flags them; alert fires", async () => {
    const email = uniqueEmail("hb");
    const phone = await t.loginDevice(email);
    const res = await t.app.inject({
      method: "POST",
      url: "/v1/device/heartbeat",
      headers: phone.headers,
      payload: {
        pendingCount: 0,
        permissionsOk: true,
        standbyBucket: 40,
        lastStopReason: 9,
        calls7d: 12,
        recordings7d: 0,
        autostartIntent: "com.miui.securitycenter/com.miui.permcenter.autostart.AutoStartManagementActivity",
        defaultDialer: "com.google.android.dialer",
      },
    });
    expect(res.statusCode).toBe(204);
    // Older apps without the fields still work.
    const old = await t.app.inject({ method: "POST", url: "/v1/device/heartbeat", headers: phone.headers, payload: { pendingCount: 1, permissionsOk: true } });
    expect(old.statusCode).toBe(204);

    const admin = uniqueEmail("hbadmin");
    await t.db.user.create({ data: { email: admin, role: "ADMIN" } });
    const list = await t.app.inject({ method: "GET", url: "/api/devices", headers: await t.sessionFor(admin) });
    const d = list.json().find((x: { user: { email: string } }) => x.user.email === email);
    expect(d).toMatchObject({
      standbyBucket: 40,
      standbyBucketName: "RESTRICTED",
      throttled: true,
      callsWithoutRecordings: true,
      lastStopReason: 9,
      defaultDialer: "com.google.android.dialer",
    });

    const checks = await evaluateChecks(t.db, disk);
    const c = checks.find((x) => x.key === "calls-no-recordings");
    expect(c?.firing).toBe(true);
    expect(c?.text).toContain(email);
    await t.db.device.updateMany({ where: { user: { email } }, data: { recordings7d: 3 } });
    const after = (await evaluateChecks(t.db, disk)).find((x) => x.key === "calls-no-recordings");
    expect(after?.text).not.toContain(email);

    // Recording only some calls: under half of 10+ calls raises its own alert and badge.
    await t.db.device.updateMany({ where: { user: { email } }, data: { calls7d: 20, recordings7d: 3 } });
    const few = (await evaluateChecks(t.db, disk)).find((x) => x.key === "few-recordings");
    expect(few?.text).toContain(`${email}`);
    expect(few?.text).toContain("3 of 20 calls recorded");
    const list3 = await t.app.inject({ method: "GET", url: "/api/devices", headers: await t.sessionFor(admin) });
    expect(list3.json().find((x: { user: { email: string } }) => x.user.email === email).fewRecordings).toBe(true);
    await t.db.device.updateMany({ where: { user: { email } }, data: { recordings7d: 12 } });
    expect((await evaluateChecks(t.db, disk)).find((x) => x.key === "few-recordings")?.text ?? "").not.toContain(email);

    // A phone that stopped reporting no longer keeps the alert (or the badge) on with old numbers.
    const old8d = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await t.db.device.updateMany({ where: { user: { email } }, data: { recordings7d: 0, lastSeenAt: old8d } });
    const stale = (await evaluateChecks(t.db, disk)).find((x) => x.key === "calls-no-recordings");
    expect(stale?.text ?? "").not.toContain(email);
    const list2 = await t.app.inject({ method: "GET", url: "/api/devices", headers: await t.sessionFor(admin) });
    expect(list2.json().find((x: { user: { email: string } }) => x.user.email === email).callsWithoutRecordings).toBe(false);
  });

  it("an M4 heartbeat that omits a field clears the old value; an old-style heartbeat keeps it", async () => {
    const email = uniqueEmail("hbnull");
    const phone = await t.loginDevice(email);
    const post = (payload: object) => t.app.inject({ method: "POST", url: "/v1/device/heartbeat", headers: phone.headers, payload });
    await post({ pendingCount: 0, permissionsOk: true, standbyBucket: 40, calls7d: 12, recordings7d: 0, defaultDialer: "x.y" });
    await post({ pendingCount: 0, permissionsOk: true });
    let d = await t.db.device.findFirstOrThrow({ where: { user: { email } } });
    expect(d.calls7d).toBe(12);
    // Call-log permission revoked: the app sends M4 fields but drops the null call counts.
    expect((await post({ pendingCount: 0, permissionsOk: false, standbyBucket: 10, defaultDialer: null })).statusCode).toBe(204);
    d = await t.db.device.findFirstOrThrow({ where: { user: { email } } });
    expect(d).toMatchObject({ standbyBucket: 10, calls7d: null, recordings7d: null, defaultDialer: null });
  });

  it("stores how many recordings the phone gave up on and why; clears it when they are gone", async () => {
    const email = uniqueEmail("hbgaveup");
    const phone = await t.loginDevice(email);
    const post = (payload: object) => t.app.inject({ method: "POST", url: "/v1/device/heartbeat", headers: phone.headers, payload });
    expect((await post({ pendingCount: 2, permissionsOk: true, gaveUpCount: 47, uploadError: "File not readable" })).statusCode).toBe(204);
    let d = await t.db.device.findFirstOrThrow({ where: { user: { email } } });
    expect(d).toMatchObject({ pendingCount: 2, gaveUpCount: 47, uploadError: "File not readable" });
    await post({ pendingCount: 0, permissionsOk: true, gaveUpCount: 0 });
    d = await t.db.device.findFirstOrThrow({ where: { user: { email } } });
    expect(d).toMatchObject({ gaveUpCount: 0, uploadError: null });
  });
});

describe("recording rules from settings", () => {
  it("flags follow the admin thresholds", () => {
    const d = { standbyBucket: null, calls7d: 4, recordings7d: 0 };
    expect(callsWithoutRecordings(d)).toBe(false);
    expect(callsWithoutRecordings(d, new Date(), { flagNoRecCalls: 3, flagLowRecMinCalls: 10, flagLowRecPct: 50 })).toBe(true);
    const some = { standbyBucket: null, calls7d: 8, recordings7d: 5 };
    expect(fewRecordings(some)).toBe(false);
    expect(fewRecordings(some, new Date(), { flagNoRecCalls: 5, flagLowRecMinCalls: 5, flagLowRecPct: 80 })).toBe(true);
  });
});
