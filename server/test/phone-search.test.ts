import { describe, expect, it } from "vitest";
import { phoneSearchDigits } from "../src/activity/contacts.js";

describe("phoneSearchDigits", () => {
  it("drops the +91 and the trunk 0 of a full number", () => {
    expect(phoneSearchDigits("+91 98765 43210")).toBe("9876543210");
    expect(phoneSearchDigits("09876543210")).toBe("9876543210");
  });
  it("keeps leading zeros of a partial number (they are real digits)", () => {
    expect(phoneSearchDigits("000007")).toBe("000007");
    expect(phoneSearchDigits("0123")).toBe("0123");
  });
});
