import { describe, expect, it } from "vitest";
import { comboOf, comboProblem, conflictsOf, editorKey, keysOf } from "./shortcuts";

const press = (key: string, mods = "", code?: string) => ({
  key,
  code,
  ctrlKey: mods.includes("c"),
  altKey: mods.includes("a"),
  shiftKey: mods.includes("s"),
  metaKey: mods.includes("m"),
});

describe("shortcuts", () => {
  it("names key presses", () => {
    expect(comboOf(press("Enter", "cs"))).toBe("Ctrl+Shift+Enter");
    expect(comboOf(press("k", "m", "KeyK"))).toBe("Ctrl+K");
    expect(comboOf(press("å", "a", "KeyA"))).toBe("Alt+A");
    expect(comboOf(press("+", "c"))).toBe("Ctrl+Plus");
    expect(comboOf(press("Shift", "s"))).toBeNull();
  });

  it("follows the letter, not the position, on other keyboard layouts", () => {
    expect(comboOf(press("w", "c", "KeyZ"))).toBe("Ctrl+W");
  });

  it("does not take over typing or the clipboard", () => {
    expect(comboProblem("A")).not.toBeNull();
    expect(comboProblem("Shift+A")).not.toBeNull();
    expect(comboProblem("Ctrl+C")).not.toBeNull();
    expect(comboProblem("F5")).toBeNull();
    expect(comboProblem("Shift+F5")).toBeNull();
    expect(comboProblem("Ctrl+R")).toBeNull();
  });

  it("falls back to defaults, and an empty value switches off", () => {
    expect(keysOf({}, "run")).toBe("Ctrl+Enter");
    expect(keysOf({ run: "" }, "run")).toBe("");
    expect(editorKey("")).toBeNull();
    expect(editorKey("Ctrl+Shift+F")).toBe("Mod-Shift-f");
  });

  it("reports two shortcuts on the same keys", () => {
    expect(conflictsOf({}, "run")).toEqual([]);
    expect(conflictsOf({ run: "Ctrl+T" }, "run")).toEqual(["New query tab"]);
  });
});
