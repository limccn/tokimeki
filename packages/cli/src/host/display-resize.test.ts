import { describe, expect, it } from "vitest";

import {
  formatDisplayResizeApplied,
  formatDisplayResizeCurrent,
  formatDisplayResizePending,
  resolveDisplayResizeGate,
} from "./display-resize.js";

describe("resolveDisplayResizeGate", () => {
  it("allows a fixed resize and counts supported and legacy clients", () => {
    expect(
      resolveDisplayResizeGate({
        fixedGeometryEnabled: true,
        relayReady: true,
        relaySupported: true,
        clients: [
          { clientId: "viewer-1", supported: true },
          { clientId: "listener-1", supported: false },
        ],
      }),
    ).toEqual({ ok: true, liveClients: 1, reconnectingClients: 1 });
  });

  it("allows a resize with no connected clients", () => {
    expect(
      resolveDisplayResizeGate({
        fixedGeometryEnabled: true,
        relayReady: true,
        relaySupported: true,
        clients: [],
      }),
    ).toEqual({ ok: true, liveClients: 0, reconnectingClients: 0 });
  });

  it("allows a resize even when every client is a legacy client", () => {
    // The relay retires undeclared viewers/listeners with close 4000 instead
    // of blocking the fixed-window resize.
    expect(
      resolveDisplayResizeGate({
        fixedGeometryEnabled: true,
        relayReady: true,
        relaySupported: true,
        clients: [
          { clientId: "legacy-viewer", supported: false },
          { clientId: "legacy-listener", supported: false },
        ],
      }),
    ).toEqual({ ok: true, liveClients: 0, reconnectingClients: 2 });
  });

  it("blocks while the relay is reconnecting", () => {
    const gate = resolveDisplayResizeGate({
      fixedGeometryEnabled: true,
      relayReady: false,
      relaySupported: true,
      clients: [],
    });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toContain("relay connection");
  });

  it("blocks when the relay cannot carry display-size", () => {
    const gate = resolveDisplayResizeGate({
      fixedGeometryEnabled: true,
      relayReady: true,
      relaySupported: false,
      clients: [],
    });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toContain("relay");
  });

  it("blocks when fixed geometry is disabled", () => {
    const gate = resolveDisplayResizeGate({
      fixedGeometryEnabled: false,
      relayReady: true,
      relaySupported: true,
      clients: [],
    });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.reason).toContain("fixed geometry");
  });
});

describe("fixed resize result text", () => {
  it("formats applied counts, the current-size case, and the deferred case", () => {
    expect(
      formatDisplayResizeApplied(
        { cols: 40, rows: 80 },
        { liveClients: 1, reconnectingClients: 2 },
      ),
    ).toBe("applied 40x80 · 1 live · 2 reconnecting");
    expect(formatDisplayResizeCurrent({ cols: 40, rows: 80 })).toBe(
      "applied 40x80 · already current",
    );
    expect(formatDisplayResizePending({ cols: 40, rows: 80 })).toBe(
      "pending 40x80 · waiting for the current snapshot",
    );
  });
});
