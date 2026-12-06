import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { defaultsData } from "../src/adminSettings/data.js";
import { DEFAULT_DEVICE_CONFIG } from "../src/settings.js";
import { setupTestApp, uniqueEmail } from "./helpers.js";

let t: Awaited<ReturnType<typeof setupTestApp>>;
let adminEmail: string;
let managerEmail: string;

beforeAll(async () => {
  t = await setupTestApp({ UPLOAD_RATE_PER_HOUR: "50", FIREFLIES_MAX_IN_FLIGHT: "7", MAX_UPLOAD_MB: "3" });
  adminEmail = uniqueEmail("limadmin");
  managerEmail = uniqueEmail("limmgr");
  await t.db.user.create({ data: { email: adminEmail, role: "ADMIN" } });
  await t.db.user.create({ data: { email: managerEmail, role: "MANAGER" } });
  await t.db.setting.upsert({ where: { id: 1 }, create: { id: 1, deviceConfig: DEFAULT_DEVICE_CONFIG }, update: {} });
});
afterEach(async () => {
  await t.db.setting.updateMany({ data: { data: Prisma.DbNull } });
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

const get = async (email = adminEmail) => t.app.inject({ method: "GET", url: "/api/settings/data", headers: await t.sessionFor(email) });
const put = async (payload: object, email = adminEmail) =>
  t.app.inject({ method: "PUT", url: "/api/settings/data", headers: await t.sessionFor(email), payload });

const upload = (headers: Record<string, string>, extra: Record<string, string> = {}) =>
  t.app.inject({
    method: "PUT",
    url: `/v1/calls/${randomUUID()}/audio`,
    headers: { ...headers, "content-type": "audio/mp4", "x-content-sha256": "a".repeat(64), ...extra },
    payload: Buffer.from("x"),
  });

describe("limits settings", () => {
  it("falls back to the env values", async () => {
    expect(defaultsData(t.config)).toMatchObject({ uploadsPerHour: 50, firefliesMaxInFlight: 7, maxUploadMb: 3 });
    expect((await get()).json()).toMatchObject({ uploadsPerHour: 50, firefliesMaxInFlight: 7, maxUploadMb: 3 });
  });

  it("is admin only", async () => {
    expect((await get(managerEmail)).statusCode).toBe(403);
    expect((await put({ uploadsPerHour: 10 }, managerEmail)).statusCode).toBe(403);
  });

  it("validates ranges", async () => {
    for (const bad of [{ uploadsPerHour: 0 }, { uploadsPerHour: 100_001 }, { firefliesMaxInFlight: 501 }, { maxUploadMb: 1001 }, { maxUploadMb: 1.5 }]) {
      expect((await put(bad)).statusCode).toBe(400);
    }
  });

  it("saves, audits and returns the new values", async () => {
    const r = await put({ uploadsPerHour: 2, firefliesMaxInFlight: 12, maxUploadMb: 500 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ uploadsPerHour: 2, firefliesMaxInFlight: 12, maxUploadMb: 500 });
    const log = await t.db.auditLog.findFirst({ where: { action: "SETTINGS_CHANGE" }, orderBy: { createdAt: "desc" } });
    expect(JSON.stringify(log?.detail)).toContain("firefliesMaxInFlight");
  });

  it("the upload rate limiter uses the saved value at request time", async () => {
    const phone = await t.loginDevice(uniqueEmail("limrl"));
    expect((await upload(phone.headers)).statusCode).toBe(404);
    await put({ uploadsPerHour: 1 });
    expect((await upload(phone.headers)).statusCode).toBe(429);
  });

  it("the largest recording size uses the saved value per request", async () => {
    const phone = await t.loginDevice(uniqueEmail("limsz"));
    const big = { "upload-offset": "0", "upload-length": String(2 * 1024 * 1024) };
    expect((await upload(phone.headers, big)).statusCode).toBe(404); // 2 MB under the env 3 MB: passes the size check
    await put({ maxUploadMb: 1 });
    expect((await upload(phone.headers, big)).statusCode).toBe(413);
  });
});
