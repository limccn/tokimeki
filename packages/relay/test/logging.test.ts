import { describe, expect, it, vi } from "vitest";

import { createLogger } from "../src/logging.js";

describe("relay logger allowlist", () => {
  it("keeps host-exit and TURN-fallback diagnostics but drops unknown fields", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      createLogger({ TOKIMEKI_LOG_LEVEL: "info" }, { sessionId: "sess-1" }).info("host_exited", {
        exitCode: 0,
        signal: "SIGTERM",
        fallback: true,
        token: "must-not-appear",
      });
      const line = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(line).toMatchObject({
        sessionId: "sess-1",
        exitCode: 0,
        signal: "SIGTERM",
        fallback: true,
      });
      expect(line.token).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps display-size aggregate diagnostics but drops payload fields", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      createLogger({ TOKIMEKI_LOG_LEVEL: "info" }).info("display_size_updated", {
        sessionId: "sess-1",
        cols: 132,
        rows: 43,
        changed: true,
        clientCount: 2,
        closedCount: 1,
        payload: "must-not-appear",
      });
      const line = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(line).toMatchObject({
        sessionId: "sess-1",
        cols: 132,
        rows: 43,
        changed: true,
        clientCount: 2,
        closedCount: 1,
      });
      expect(line.payload).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("suppresses error, warn, info, and debug logs when TOKIMEKI_LOG_LEVEL=silent", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const logger = createLogger({ TOKIMEKI_LOG_LEVEL: "silent" });
      logger.debug("d");
      logger.info("i");
      logger.warn("w");
      logger.error("e");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
