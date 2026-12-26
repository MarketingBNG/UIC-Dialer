import * as client from "openid-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DashboardOidc } from "../src/auth/oidc.js";
import { setupTestApp } from "./helpers.js";

const google = () =>
  new client.Configuration({ issuer: "https://accounts.google.com", authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth" }, "web", "secret");

let t: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => {
  t = await setupTestApp();
});
afterAll(async () => {
  await t.app.close();
  await t.db.$disconnect();
});

describe("Google sign-in when Google can't be reached", () => {
  it("a short outage is retried, and the settings are read once for everyone", async () => {
    let asked = 0;
    const oidc = new DashboardOidc("https://calls.example.com", async () => {
      if (++asked < 3) throw new TypeError("fetch failed");
      return google();
    }, 1);
    const [a, b] = await Promise.all([oidc.start(), oidc.start()]);
    expect(asked).toBe(3);
    expect(a.url).toContain("https://accounts.google.com/o/oauth2/v2/auth");
    expect(b.state).not.toBe(a.state);
    await oidc.start();
    expect(asked).toBe(3);
  });

  it("a longer outage sends people back to the sign-in page, and the next try works once Google is back", async () => {
    let down = true;
    t.deps.oidc = new DashboardOidc("https://calls.example.com", async () => {
      if (down) throw new TypeError("fetch failed");
      return google();
    }, 1);
    const go = () => t.app.inject({ method: "GET", url: "/auth/google" });
    const off = await go();
    expect(off.statusCode).toBe(302);
    expect(off.headers.location).toBe("/?error=failed");
    expect((await t.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    down = false;
    expect((await go()).headers.location).toContain("https://accounts.google.com/");
  });
});
