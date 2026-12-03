import { describe, expect, it } from "vitest";

import type { CredentialEntry } from "./credentials.js";
import { emptyRelayState, parseRelayState, reconcileRelayState } from "./relay-state.js";

const relay = "wss://relay.example";

function credential(namespace: string, alias: string | null, relayUrl = relay): CredentialEntry {
  return {
    namespace,
    token: "test-token",
    relayUrl,
    alias,
    selector: alias ?? namespace,
    line: 1,
  };
}

describe("relay.json", () => {
  it("parses active and metadata with optional version", () => {
    const state = parseRelayState(
      JSON.stringify({
        active: "default",
        entries: {
          default: {
            namespace: "yaya3",
            relayUrl: relay,
            alias: "default",
            credentialKind: "host-jwt",
            shareProvider: "tokiapi",
            tokiapiOrigin: "https://tokiapi.app",
            expiresAt: "2026-12-04T00:00:00.000Z",
          },
        },
      }),
    );
    expect(state.active).toBe("default");
    expect(state.entries.default).toMatchObject({
      namespace: "yaya3",
      shareProvider: "tokiapi",
      tokiapiOrigin: "https://tokiapi.app",
    });
  });

  it("accepts a loopback http TokiAPI origin", () => {
    const state = parseRelayState(
      JSON.stringify({
        entries: {
          local: {
            namespace: "yaya3",
            relayUrl: "ws://127.0.0.1:8788",
            shareProvider: "tokiapi",
            tokiapiOrigin: "http://127.0.0.1:4000",
          },
        },
      }),
    );
    expect(state.entries.local?.tokiapiOrigin).toBe("http://127.0.0.1:4000");
    expect(() =>
      parseRelayState(
        JSON.stringify({
          entries: {
            remote: {
              namespace: "yaya3",
              relayUrl: relay,
              tokiapiOrigin: "http://example.com",
            },
          },
        }),
      ),
    ).toThrow(/loopback-only/);
  });

  it("rejects bad versions and malformed entries", () => {
    expect(() => parseRelayState(JSON.stringify({ version: 2 }))).toThrow(/version must be 1/);
    expect(() => parseRelayState(JSON.stringify({ entries: { x: { namespace: "BAD" } } }))).toThrow(
      /namespace/,
    );
    expect(() =>
      parseRelayState(
        JSON.stringify({
          entries: { x: { namespace: "yaya3", relayUrl: relay, shareProvider: "other" } },
        }),
      ),
    ).toThrow(/shareProvider/);
  });

  it("reconciles entries and preserves metadata across alias renames", () => {
    const previous = parseRelayState(
      JSON.stringify({
        active: "default",
        entries: {
          default: {
            namespace: "yaya3",
            relayUrl: relay,
            alias: "default",
            credentialKind: "host-jwt",
            shareProvider: "tokiapi",
            expiresAt: "2026-12-04T00:00:00.000Z",
          },
          stale: { namespace: "old", relayUrl: relay, shareProvider: "none" },
        },
      }),
    );
    const next = reconcileRelayState(previous, [
      credential("yaya3", "renamed"),
      credential("vgym", null),
    ]);
    expect(Object.keys(next.entries).sort()).toEqual(["renamed", "vgym"]);
    expect(next.entries.renamed).toMatchObject({
      namespace: "yaya3",
      shareProvider: "tokiapi",
      credentialKind: "host-jwt",
    });
    expect(next.entries.vgym).toMatchObject({ namespace: "vgym" });
    expect(next.active).toBe("renamed");
  });

  it("keeps a stale active selector for an actionable resolution error", () => {
    const state = parseRelayState(
      JSON.stringify({
        version: 1,
        active: "missing",
        entries: { abcde: { namespace: "abcde", relayUrl: relay } },
      }),
    );
    const next = reconcileRelayState(state, [credential("abcde", null)]);
    expect(next.active).toBe("missing");
  });

  it("returns an empty index and no active by default", () => {
    expect(emptyRelayState()).toEqual({ version: 1, entries: {} });
  });
});
