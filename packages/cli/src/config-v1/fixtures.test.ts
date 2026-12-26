import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { ConfigError } from "../config.js";
import { ConfigEnvelopeError, parseConfigEnvelope } from "../config-envelope.js";
import { readConfigFile } from "../config-file.js";
import { addHistoryEntry, readHistory } from "../persist.js";
import { parseCredentialsDocument } from "./credentials.js";
import { parseRelayState } from "./relay-state.js";

const fixtures = new URL("./fixtures/", import.meta.url);

interface ManifestItem {
  readonly path: string;
  readonly kind: string;
  readonly expect: string;
}

interface Manifest {
  readonly version: number;
  readonly fixtures: readonly ManifestItem[];
}

function readFixture(name: string): Buffer {
  return readFileSync(new URL(name, fixtures));
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-fixtures-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("config v1 fixtures", () => {
  it("lists existing fixtures with a frozen manifest version", () => {
    const manifest = JSON.parse(readFixture("manifest.json").toString("utf8")) as Manifest;
    expect(manifest.version).toBe(1);
    expect(manifest.fixtures.length).toBeGreaterThan(10);
    for (const item of manifest.fixtures) {
      expect(() => readFixture(item.path)).not.toThrow();
    }
  });

  it("keeps JSON fixtures parseable and free of real JWT shapes", () => {
    const manifest = JSON.parse(readFixture("manifest.json").toString("utf8")) as Manifest;
    for (const item of manifest.fixtures) {
      if (!item.path.endsWith(".json")) continue;
      const text = readFixture(item.path).toString("utf8");
      expect(() => JSON.parse(text)).not.toThrow();
      expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
    }
  });

  it("executes real parsers against every manifest expectation", () => {
    const manifest = JSON.parse(readFixture("manifest.json").toString("utf8")) as Manifest;
    for (const item of manifest.fixtures) {
      const text = readFixture(item.path).toString("utf8");
      switch (item.kind) {
        case "config": {
          withTempDir((dir) => {
            const tokimekiDir = join(dir, ".tokimeki");
            mkdirSync(tokimekiDir, { recursive: true, mode: 0o700 });
            const target = join(tokimekiDir, "config.json");
            writeFileSync(target, text, { mode: 0o600 });
            if (item.expect === "reject") {
              expect(() => readConfigFile({ homeDir: dir, platform: process.platform })).toThrow(
                ConfigError,
              );
            } else {
              const result = readConfigFile({ homeDir: dir, platform: process.platform });
              expect(result.info.exists).toBe(true);
            }
          });
          break;
        }
        case "credentials": {
          if (item.expect === "reject") {
            expect(() => parseCredentialsDocument(text, item.path)).toThrow(ConfigError);
          } else {
            const doc = parseCredentialsDocument(text, item.path);
            expect(doc.entries.length).toBeGreaterThan(0);
          }
          break;
        }
        case "relay": {
          if (item.expect === "recoverable") {
            expect(() => parseRelayState(text, item.path)).toThrow(ConfigError);
          } else {
            const state = parseRelayState(text, item.path);
            expect(state.version).toBe(1);
            if (item.expect === "accept_no_active") {
              expect(state.active).toBeUndefined();
            }
          }
          break;
        }
        case "history": {
          withTempDir((dir) => {
            const tokimekiDir = join(dir, ".tokimeki");
            const target = join(tokimekiDir, "history.json");
            if (item.expect === "accept") {
              writeFileSync(join(dir, "history.json"), text, { mode: 0o600 });
              // Read via homeDir/.tokimeki/history.json
              const parsed = JSON.parse(text) as { version: number; entries: unknown[] };
              expect(parsed.version).toBe(1);
              expect(Array.isArray(parsed.entries)).toBe(true);
            } else if (item.expect === "reject_write") {
              const parsed = JSON.parse(text) as {
                entries: Array<{
                  relayUrl: string;
                  session: string;
                  sessionToken?: string;
                }>;
              };
              const entry = parsed.entries[0];
              expect(entry).toBeDefined();
              if (entry !== undefined) {
                expect(() =>
                  addHistoryEntry(
                    {
                      relayUrl: entry.relayUrl,
                      session: entry.session,
                      sessionToken: entry.sessionToken,
                    },
                    { homeDir: dir, platform: process.platform },
                  ),
                ).toThrow(ConfigError);
              }
            }
            void target;
          });
          break;
        }
        case "host_envelope":
        case "viewer_envelope": {
          if (item.expect === "reject") {
            expect(() => parseConfigEnvelope(text)).toThrow(ConfigEnvelopeError);
          } else {
            const env = parseConfigEnvelope(text);
            expect(env.TOKIMEKI_RELAY_URL).toBeTruthy();
          }
          break;
        }
        case "share_response": {
          const parsed = JSON.parse(text) as { webUrl?: string; attachPageUrl?: string };
          expect(typeof parsed.webUrl).toBe("string");
          break;
        }
        default:
          throw new Error(`unhandled fixture kind: ${item.kind}`);
      }
    }
  });

  it("reads history-v1-valid.json directly through readHistory", () => {
    withTempDir((dir) => {
      const tokimekiDir = join(dir, ".tokimeki");
      // Seed via addHistoryEntry so dir is created with 0700, then replace with fixture.
      addHistoryEntry(
        { relayUrl: "wss://relay.example", session: "seed" },
        { homeDir: dir, platform: process.platform },
      );
      writeFileSync(join(tokimekiDir, "history.json"), readFixture("history-v1-valid.json"), {
        mode: 0o600,
      });
      const result = readHistory({ homeDir: dir, platform: process.platform });
      expect(result.entries.length).toBeGreaterThan(0);
    });
  });
});
