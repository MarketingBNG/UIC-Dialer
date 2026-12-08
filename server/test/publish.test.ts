import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestApp, sha256, uniqueEmail } from "./helpers.js";

const TOKEN = "p".repeat(40);
let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp({ APP_PUBLISH_TOKEN: TOKEN });
  await t.db.$executeRaw`UPDATE settings SET latest_app = NULL`;
});
afterAll(async () => {
  await t.db.$executeRaw`UPDATE settings SET latest_app = NULL`;
  await t.app.close();
  await t.db.$disconnect();
});

const publish = (apk: Buffer, versionCode: number, opts: { token?: string; sha?: string; required?: boolean } = {}) =>
  t.app.inject({
    method: "POST",
    url: "/internal/app/publish",
    headers: {
      authorization: `Bearer ${opts.token ?? TOKEN}`,
      "content-type": "application/vnd.android.package-archive",
      "x-version-code": String(versionCode),
      "x-version-name": `0.3.${versionCode}`,
      "x-content-sha256": opts.sha ?? sha256(apk),
      ...(opts.required ? { "x-update-required": "true" } : {}),
    },
    payload: apk,
  });

describe("POST /internal/app/publish", () => {
  it("publishes a newer APK that phones then see and download", async () => {
    const apk = randomBytes(5000);
    const res = await publish(apk, 101);
    expect(res.statusCode).toBe(201);

    const phone = await t.loginDevice(uniqueEmail());
    const latest = await t.app.inject({ url: "/v1/app/latest", headers: phone.headers });
    expect(latest.json()).toMatchObject({ available: true, versionCode: 101, versionName: "0.3.101", sha256: sha256(apk) });
    const dl = await t.app.inject({ url: "/v1/app/download", headers: phone.headers });
    expect(dl.statusCode).toBe(200);
    expect(sha256(dl.rawPayload)).toBe(sha256(apk));
    // A signed-out phone can still see and download the update.
    expect((await t.app.inject({ url: "/v1/app/latest?versionCode=100" })).json()).toMatchObject({ available: true });
    expect((await t.app.inject({ url: "/v1/app/download" })).statusCode).toBe(200);
  });

  it("is idempotent for the same build, refuses older or equal versions, and keeps only two APKs", async () => {
    const apk = randomBytes(3000);
    expect((await publish(apk, 102)).statusCode).toBe(201);
    expect((await publish(apk, 102)).json()).toMatchObject({ published: false }); // CI re-run
    expect((await publish(randomBytes(10), 102)).statusCode).toBe(409);
    expect((await publish(randomBytes(10), 50)).statusCode).toBe(409);
    expect((await publish(randomBytes(3000), 103)).statusCode).toBe(201);
    const dir = path.join(t.config.STORAGE_DIR, "apk");
    expect(existsSync(path.join(dir, "uic-dialer-101.apk"))).toBe(false);
    expect(existsSync(path.join(dir, "uic-dialer-102.apk"))).toBe(true);
    expect(existsSync(path.join(dir, "uic-dialer-103.apk"))).toBe(true);
  });

  it("rejects a bad token and a checksum mismatch", async () => {
    expect((await publish(randomBytes(10), 200, { token: "x".repeat(40) })).statusCode).toBe(401);
    const bad = await publish(randomBytes(100), 201, { sha: sha256(Buffer.from("other")) });
    expect(bad.statusCode).toBe(422);
    const phone = await t.loginDevice(uniqueEmail());
    expect((await t.app.inject({ url: "/v1/app/latest", headers: phone.headers })).json().versionCode).toBe(103);
  });
});

describe("automatic update policy", () => {
  it("records publish dates, makes older phones update after the grace period, and at once for a required release", async () => {
    const phone = await t.loginDevice(uniqueEmail());
    const latest = (code?: number) =>
      t.app.inject({ url: `/v1/app/latest${code ? `?versionCode=${code}` : ""}`, headers: phone.headers }).then((r) => r.json());

    // 103 is fresh: optional, with the date it becomes required.
    const fresh = await latest(102);
    expect(fresh).toMatchObject({ versionCode: 103, required: false });
    expect(Date.parse(fresh.requiredAt) - Date.now()).toBeGreaterThan(2.9 * 24 * 3600_000);
    expect(fresh.history).toBeUndefined();
    expect((await latest()).required).toBe(false); // older apps don't send their version

    // Pretend 103 came out 4 days ago.
    const old = new Date(Date.now() - 4 * 24 * 3600_000).toISOString();
    await t.db.$executeRaw`UPDATE settings SET latest_app = jsonb_set(latest_app, '{publishedAt}', to_jsonb(${old}::text))`;
    expect((await latest(102)).required).toBe(true);

    // 104 is fresh, but a phone on 102 has been missing 103 for 4 days.
    expect((await publish(randomBytes(3000), 104)).statusCode).toBe(201);
    expect((await latest(102)).required).toBe(true);
    expect((await latest(103)).required).toBe(false);

    // A release marked required: everything older must update now.
    expect((await publish(randomBytes(3000), 105, { required: true })).statusCode).toBe(201);
    expect(await latest(104)).toMatchObject({ required: true, requiredAt: null });
    // ...and stays the floor for later normal releases.
    expect((await publish(randomBytes(3000), 106)).statusCode).toBe(201);
    expect((await latest(104)).required).toBe(true);
    expect((await latest(105)).required).toBe(false);
  });

  it("the old admin endpoint is gone; saving phone settings keeps the saved floor", async () => {
    const admin = await t.loginDevice(uniqueEmail(), "ADMIN");
    expect((await t.app.inject({ method: "PUT", url: "/api/settings/app-update", headers: admin.headers, payload: { minVersionCode: 1 } })).statusCode).toBe(404);
    const cfg = (await t.app.inject({ url: "/api/settings", headers: admin.headers })).json().deviceConfig;
    expect(cfg.requireLatest).toBeUndefined();
    const put = await t.app.inject({ method: "PUT", url: "/api/settings/device-config", headers: admin.headers, payload: { ...cfg, minVersionCode: 999 } });
    expect(put.statusCode).toBe(200);
    expect(put.json().minVersionCode).toBe(cfg.minVersionCode);
  });
});
