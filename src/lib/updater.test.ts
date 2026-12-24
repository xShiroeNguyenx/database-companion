import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));

const { friendlyUpdateError, UpdaterNotConfigured } = await import("./updater");

describe("friendlyUpdateError", () => {
  it("calls a placeholder endpoint or a missing key 'not configured'", () => {
    const placeholder = friendlyUpdateError(new Error("error sending request for url (https://example.invalid/x)"));
    expect(placeholder).toBeInstanceOf(UpdaterNotConfigured);
    expect(placeholder.message).toMatch(/placeholder/);
    const key = friendlyUpdateError("failed to decode pubkey: invalid base64");
    expect(key).toBeInstanceOf(UpdaterNotConfigured);
    expect(key.message).toMatch(/public key/);
  });

  it("reports a failed signature as a rejected update, not a setup problem", () => {
    const e = friendlyUpdateError(new Error("Signature verification failed"));
    expect(e).not.toBeInstanceOf(UpdaterNotConfigured);
    expect(e.message).toMatch(/rejected/);
    const k = friendlyUpdateError("minisign: public key verification failed");
    expect(k).not.toBeInstanceOf(UpdaterNotConfigured);
  });

  it("tells a missing release apart from an unreachable server", () => {
    expect(friendlyUpdateError("Could not fetch a valid release JSON from the remote").message).toMatch(
      /No published release/,
    );
    expect(friendlyUpdateError("status 404").message).toMatch(/No published release/);
    const net = friendlyUpdateError("error sending request: dns error: failed to lookup address");
    expect(net).not.toBeInstanceOf(UpdaterNotConfigured);
    expect(net.message).toMatch(/internet connection/);
  });

  it("passes other errors through", () => {
    expect(friendlyUpdateError("disk full").message).toBe("disk full");
  });
});
