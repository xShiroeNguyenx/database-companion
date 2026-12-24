import { describe, expect, it } from "vitest";
import { activeAfterClose } from "./tabs";

describe("activeAfterClose", () => {
  const ids = ["a", "b", "c", "d"];
  it("keeps the active tab or moves to the nearest one left", () => {
    expect(activeAfterClose(ids, "b", new Set(["a"]))).toBe("b");
    expect(activeAfterClose(ids, "b", new Set(["b"]))).toBe("c");
    expect(activeAfterClose(ids, "d", new Set(["d", "c"]))).toBe("b");
    expect(activeAfterClose(ids, "b", new Set(["b", "c", "d"]))).toBe("a");
    expect(activeAfterClose(ids, "b", new Set(ids))).toBeNull();
  });
});
