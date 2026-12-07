import { describe, expect, it } from "vitest";

import { buildHostMenuModel, type HostMenuModelInput, maskSecretToken } from "./menu-model.js";

const base: HostMenuModelInput = {
  relayUrl: "wss://relay.example.com",
  namespace: "team-a",
  session: "team-a.demo",
  sessionToken: "session-token-123456",
  revealToken: false,
  viewers: 2,
  listeners: 1,
  transport: "relay",
  relayState: "ready",
  window: { cols: 120, rows: 40 },
  windowPolicy: "fixed",
  shareArtifact: null,
  logLevel: "debug",
  logViewRows: 100,
};

function input(overrides: Partial<HostMenuModelInput> = {}): HostMenuModelInput {
  return { ...base, ...overrides };
}

const artifact = {
  webUrl: "https://tokiapi.app/#t-code123",
  attachPageUrl: null,
};

function ids(model: ReturnType<typeof buildHostMenuModel>): string[] {
  return model.items.map((item) => item.id);
}

describe("buildHostMenuModel", () => {
  it("keeps the no-artifact menu free of share rows and items", () => {
    const model = buildHostMenuModel(input());
    expect(model.title).toBe("TOKIMEKI CONNECTION");
    expect(model.lines).toContain("relay: wss://relay.example.com");
    expect(model.lines).toContain("namespace: team-a");
    expect(model.lines).toContain("session: team-a.demo");
    expect(model.lines).toContain("session token (viewer capability): sess…3456");
    expect(model.lines).toContain("viewers: 2   listeners: 1");
    expect(model.lines).toContain("transport: relay   relay: ready");
    expect(model.lines).toContain("window: 120x40 (fixed)");
    expect(model.lines.some((line) => line.startsWith("share URL:"))).toBe(false);
    expect(ids(model)).toEqual(["status", "show-token", "copy-config", "debug-log", "resize"]);
  });

  it("shows the real share URL and the QR item when an artifact exists", () => {
    const model = buildHostMenuModel(input({ shareArtifact: artifact }));
    expect(model.lines).toContain("share URL: https://tokiapi.app/#t-code123");
    expect(ids(model)).toEqual([
      "status",
      "show-token",
      "copy-config",
      "copy-invite",
      "share-qr",
      "debug-log",
      "resize",
    ]);
    expect(model.items.find((item) => item.id === "share-qr")?.label).toBe("Show share QR / URL");
    expect(model.items.find((item) => item.id === "copy-invite")?.label).toBe(
      "Copy share web URL (OSC 52)",
    );
  });

  it("omits the namespace line and debug item without those inputs", () => {
    const model = buildHostMenuModel(input({ namespace: null, logLevel: "info", logViewRows: 0 }));
    expect(model.lines.some((line) => line.startsWith("namespace:"))).toBe(false);
    expect(ids(model)).toEqual(["status", "show-token", "copy-config", "resize"]);
  });

  it("reveals the full token only when asked", () => {
    const hidden = buildHostMenuModel(input());
    expect(hidden.lines.join("\n")).toContain("sess…3456");
    expect(hidden.lines.join("\n")).not.toContain("session-token-123456");

    const revealed = buildHostMenuModel(input({ revealToken: true }));
    expect(revealed.lines).toContain("session token (viewer capability): session-token-123456");
  });
});

describe("maskSecretToken", () => {
  it("masks short and long values", () => {
    expect(maskSecretToken("")).toBe("****");
    expect(maskSecretToken("short")).toBe("*****");
    expect(maskSecretToken("12345678")).toBe("********");
    expect(maskSecretToken("123456789")).toBe("1234…6789");
  });
});
