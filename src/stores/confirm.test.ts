import { describe, expect, it } from "vitest";
import { askYesNo, useConfirm } from "./confirm";

describe("askYesNo", () => {
  it("waits for the answer and asks one after the other", async () => {
    const first = askYesNo("one?");
    const second = askYesNo("two?");
    expect(useConfirm.getState().asks.map((a) => a.message)).toEqual(["one?", "two?"]);
    useConfirm.getState().asks[0].answer(false);
    useConfirm.getState().asks[0].answer(true);
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(useConfirm.getState().asks).toEqual([]);
  });
});

const sources = import.meta.glob<string>(["../**/*.{ts,tsx}", "!../**/*.test.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});

/** Up to v1.5.1 no confirmation was ever shown, because of `window.confirm` (see `askYesNo`). */
it("no confirmation is used without waiting for it", () => {
  expect(Object.keys(sources).length).toBeGreaterThan(50);
  const bad: string[] = [];
  for (const [path, text] of Object.entries(sources)) {
    text.split("\n").forEach((line, i) => {
      if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
      const native = /(^|[^.\w])(window\.)?(confirm|alert|prompt)\(/.test(line);
      const unawaited =
        /\b(confirmAction|askYesNo|confirmDisconnect|confirmQuit)\(/.test(line) && !/await|function |=> |return /.test(line);
      if (native || unawaited) bad.push(`${path}:${i + 1} ${line.trim()}`);
    });
  }
  expect(bad).toEqual([]);
});
