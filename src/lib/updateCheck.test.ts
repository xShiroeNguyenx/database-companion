import { describe, expect, it } from "vitest";
import { CHECK_EVERY_MS, isCheckDue, isNewerVersion, NO_MEMO, parseMemo } from "./updateCheck";

describe("isCheckDue", () => {
  const now = 1_800_000_000_000;
  it("is due when never checked, and again after a day", () => {
    expect(isCheckDue(null, now)).toBe(true);
    expect(isCheckDue(now - CHECK_EVERY_MS + 1, now)).toBe(false);
    expect(isCheckDue(now - CHECK_EVERY_MS, now)).toBe(true);
  });
  it("is due when the clock was set back, instead of waiting for that date", () => {
    expect(isCheckDue(now + CHECK_EVERY_MS * 400, now)).toBe(true);
  });
});

describe("isNewerVersion", () => {
  it("compares numbers, not text", () => {
    expect(isNewerVersion("1.10.0", "1.9.3")).toBe(true);
    expect(isNewerVersion("1.9.3", "1.10.0")).toBe(false);
    expect(isNewerVersion("v2.0.0", "1.99.99")).toBe(true);
  });
  it("is false for the installed version and for unreadable ones", () => {
    expect(isNewerVersion("1.5.0", "1.5.0")).toBe(false);
    expect(isNewerVersion("latest", "1.5.0")).toBe(false);
    expect(isNewerVersion("1.6.0", "")).toBe(false);
  });
});

describe("parseMemo", () => {
  it("reads what was stored and survives junk", () => {
    expect(parseMemo('{"checkedAt":5,"found":"1.6.0"}')).toEqual({ checkedAt: 5, found: "1.6.0" });
    for (const raw of [null, "", "null", "{", "[]", '{"checkedAt":"x","found":3}']) {
      expect(parseMemo(raw)).toEqual(NO_MEMO);
    }
  });
});
