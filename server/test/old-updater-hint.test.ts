import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIRST_VISIBLE_UPDATER_CODE, oldUpdaterName } from "../src/routes/device.js";
import { setupTestApp, sha256 } from "./helpers.js";

const TOKEN = "q".repeat(40);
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

describe("GET /v1/app/latest for old builds", () => {
  it("shows the website hint as optional (old banners hide the name when required), and leaves new phones alone", async () => {
    const apk = randomBytes(2000);
    const res = await t.app.inject({
      method: "POST", url: "/internal/app/publish", payload: apk,
      headers: {
        authorization: `Bearer ${TOKEN}`, "content-type": "application/vnd.android.package-archive",
        "x-version-code": "400", "x-version-name": "1.0.99", "x-content-sha256": sha256(apk), "x-update-required": "true",
      },
    });
    expect(res.statusCode).toBe(201);
    const old = (await t.app.inject({ url: "/v1/app/latest?versionCode=283" })).json();
    expect(old.required).toBe(false);
    expect(old.versionName).toContain("/download");
    const fresh = (await t.app.inject({ url: "/v1/app/latest?versionCode=360" })).json();
    expect(fresh.required).toBe(true);
    expect(fresh.versionName).toBe("1.0.99");
  });
});

describe("old phones are told to install from the website", () => {
  const host = "calls.example";

  it("adds the website route for builds whose updater hides refusals", () => {
    const name = oldUpdaterName("1.0.64", 283, 371, host);
    expect(name.startsWith("1.0.64")).toBe(true);
    expect(name).toContain("calls.example/download");
  });

  it("leaves the name alone for the fixed updater, unknown builds and up-to-date phones", () => {
    expect(oldUpdaterName("1.0.64", FIRST_VISIBLE_UPDATER_CODE, 371, host)).toBe("1.0.64");
    expect(oldUpdaterName("1.0.64", 360, 371, host)).toBe("1.0.64");
    expect(oldUpdaterName("1.0.64", null, 371, host)).toBe("1.0.64");
    expect(oldUpdaterName("0.3.200", 300, 300, host)).toBe("0.3.200");
  });
});
