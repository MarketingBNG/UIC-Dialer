import { describe, expect, it } from "vitest";
import { DeviceConfig, type LatestApp, UPDATE_GRACE_DAYS, updateState } from "../src/settings.js";

const DAY = 24 * 3600_000;
const now = new Date("2026-12-10T12:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
const app = (over: Partial<LatestApp> = {}): LatestApp => ({ versionCode: 50, versionName: "0.3.50", sha256: "a".repeat(64), fileName: "x.apk", ...over });
const none = { minVersionCode: null };

describe("automatic update policy", () => {
  it("never forces with no published app, an up-to-date phone, or an unknown phone version", () => {
    expect(updateState(none, null, 10, now).required).toBe(false);
    expect(updateState(none, app({ publishedAt: ago(30) }), 50, now).required).toBe(false);
    expect(updateState(none, app({ publishedAt: ago(30) }), null, now).required).toBe(false);
  });

  it(`a new version is optional for ${UPDATE_GRACE_DAYS} days, then required`, () => {
    const fresh = updateState(none, app({ publishedAt: ago(1) }), 49, now);
    expect(fresh.required).toBe(false);
    expect(fresh.requiredAt).toBe(new Date(Date.parse(ago(1)) + UPDATE_GRACE_DAYS * DAY).toISOString());
    expect(updateState(none, app({ publishedAt: ago(UPDATE_GRACE_DAYS) }), 49, now).required).toBe(true);
  });

  it("a phone that skipped versions is judged by the oldest one it is missing", () => {
    const latest = app({ publishedAt: ago(1), history: [{ versionCode: 45, publishedAt: ago(5) }, { versionCode: 48, publishedAt: ago(2) }] });
    expect(updateState(none, latest, 44, now).required).toBe(true); // missing 45 for 5 days
    expect(updateState(none, latest, 46, now).required).toBe(false); // missing 48 for only 2 days
  });

  it("a release marked required forces older phones at once", () => {
    const latest = app({ publishedAt: ago(0), requiredFrom: 48 });
    expect(updateState(none, latest, 47, now)).toEqual({ required: true, requiredAt: null });
    expect(updateState(none, latest, 48, now).required).toBe(false);
  });

  it("the old saved floor still applies; builds without a publish date are never forced by age", () => {
    expect(updateState({ minVersionCode: 40 }, app(), 39, now).required).toBe(true);
    expect(updateState(none, app(), 39, now)).toEqual({ required: false, requiredAt: null });
  });

  it("older saved settings (with requireLatest) still parse", () => {
    const old = { recorderFolders: [], liveNetwork: "any", backlogEnabled: true, backlogCutoffDays: 1, maxParallelUploads: 1, compressAudio: true, businessOnly: false, requireLatest: true };
    expect(DeviceConfig.parse(old)).toMatchObject({ minVersionCode: null });
  });
});
