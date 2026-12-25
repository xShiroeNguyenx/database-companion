import { describe, expect, it, vi } from "vitest";
import type { AiKeys } from "../lib/ipc";
import { moveOldKeys } from "./aiKeys";
import { SETTINGS_KEY } from "./settings";

function storage(settings: unknown) {
  let raw = JSON.stringify(settings);
  return {
    getItem: (k: string) => (k === SETTINGS_KEY ? raw : null),
    setItem: (_: string, v: string) => void (raw = v),
    now: () => JSON.parse(raw) as Record<string, unknown>,
  };
}
const none: AiKeys = { claude: false, gemini: false };

describe("moveOldKeys", () => {
  it("moves the keys and leaves the other settings alone", async () => {
    const s = storage({ theme: "light", aiApiKey: " one ", geminiApiKey: "" });
    const save = vi.fn(async () => ({ claude: true, gemini: false }));
    expect(await moveOldKeys(s, none, save)).toEqual({ claude: true, gemini: false });
    expect(save.mock.calls).toEqual([["claude", "one"]]);
    expect(s.now()).toEqual({ theme: "light" });
  });

  it("keeps the old copy when the credential store fails", async () => {
    const s = storage({ aiApiKey: "one", geminiApiKey: "two" });
    await expect(moveOldKeys(s, none, () => Promise.reject(new Error("locked")))).rejects.toThrow("locked");
    expect(s.now()).toEqual({ aiApiKey: "one", geminiApiKey: "two" });
  });

  it("does not replace a key that is already saved", async () => {
    const s = storage({ aiApiKey: "old" });
    const save = vi.fn();
    await moveOldKeys(s, { claude: true, gemini: false }, save);
    expect(save).not.toHaveBeenCalled();
    expect(s.now()).toEqual({});
  });
});
