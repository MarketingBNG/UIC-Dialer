import { describe, expect, it } from "vitest";
import { FIRST_VISIBLE_UPDATER_CODE, oldUpdaterName } from "../src/routes/device.js";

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
