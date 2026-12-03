import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ConfigError } from "./config.js";
import {
  addHistoryEntry,
  clearHistory,
  looksLikeJwt,
  purgeHistory,
  purgeUserConfig,
  readHistory,
  readUserConfigRaw,
  removeHistoryEntry,
  writeUserConfig,
} from "./persist.js";

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-persist-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const posixOnly = process.platform === "win32" ? it.skip : it;

describe("config writer", () => {
  it("writes only whitelist keys and preserves unknown keys", () => {
    const homeDir = tempHome();
    const path = join(homeDir, ".tokimeki", "config.json");
    writeUserConfig(
      {
        relayUrl: "wss://relay.example",
        namespace: "abcde",
        token: "host-token-1234",
        session: "abcde.laptop",
        sessionToken: "session-token-1234",
      },
      { homeDir },
    );
    const parsed = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_NAMESPACE: "abcde",
      TOKIMEKI_TOKEN: "host-token-1234",
      TOKIMEKI_SESSION: "abcde.laptop",
      TOKIMEKI_SESSION_TOKEN: "session-token-1234",
    });

    const existing = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    existing.CUSTOM_KEY = "keep-me";
    writeFileSync(path, JSON.stringify(existing));
    writeUserConfig({ relayUrl: "wss://relay2.example" }, { homeDir });
    const merged = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(merged.CUSTOM_KEY).toBe("keep-me");
    expect(merged.TOKIMEKI_RELAY_URL).toBe("wss://relay2.example");
    // A relay change must not carry the previous relay's credentials/session.
    expect(merged.TOKIMEKI_TOKEN).toBeUndefined();
    expect(merged.TOKIMEKI_NAMESPACE).toBeUndefined();
    expect(merged.TOKIMEKI_SESSION).toBeUndefined();
    expect(merged.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
  });

  it("keeps credentials supplied in the same relay-changing save", () => {
    const homeDir = tempHome();
    writeUserConfig(
      {
        relayUrl: "wss://relay.example",
        namespace: "abcde",
        token: "host-token-1234",
        session: "abcde.laptop",
        sessionToken: "session-token-1234",
      },
      { homeDir },
    );
    writeUserConfig(
      {
        relayUrl: "wss://relay2.example",
        namespace: "fghij",
        token: "host-token-5678",
        session: "fghij.desktop",
        sessionToken: "session-token-5678",
      },
      { homeDir },
    );
    const merged = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(merged).toMatchObject({
      TOKIMEKI_RELAY_URL: "wss://relay2.example",
      TOKIMEKI_NAMESPACE: "fghij",
      TOKIMEKI_TOKEN: "host-token-5678",
      TOKIMEKI_SESSION: "fghij.desktop",
      TOKIMEKI_SESSION_TOKEN: "session-token-5678",
    });
  });

  posixOnly("creates a 0600 file under a 0700 directory", () => {
    const homeDir = tempHome();
    writeUserConfig({ token: "host-token-1234" }, { homeDir });
    const file = join(homeDir, ".tokimeki", "config.json");
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(statSync(join(homeDir, ".tokimeki")).isDirectory()).toBe(true);
  });

  it("rejects a JWT-shaped session token by default", () => {
    const homeDir = tempHome();
    const jwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.signature";
    expect(looksLikeJwt(jwt)).toBe(true);
    expect(() => writeUserConfig({ sessionToken: jwt }, { homeDir })).toThrow(ConfigError);
    expect(() =>
      writeUserConfig({ sessionToken: jwt }, { homeDir, allowJwtSessionToken: true }),
    ).not.toThrow();
  });

  posixOnly("refuses to write over an insecure existing config", () => {
    const homeDir = tempHome();
    const dir = join(homeDir, ".tokimeki");
    const path = join(dir, "config.json");
    // Create the directory/file with group/other read bits.
    writeUserConfig({ token: "existing-token" }, { homeDir });
    chmodSync(path, 0o644);
    expect(() => writeUserConfig({ relayUrl: "wss://relay.example" }, { homeDir })).toThrow(/0600/);
  });

  posixOnly("refuses to follow a symlinked config path", () => {
    const homeDir = tempHome();
    const real = join(homeDir, "real.json");
    writeFileSync(real, "{}");
    writeUserConfig({ token: "host-token-1234" }, { homeDir });
    const path = join(homeDir, ".tokimeki", "config.json");
    rmSync(path);
    symlinkSync(real, path);
    expect(() => writeUserConfig({ relayUrl: "wss://relay.example" }, { homeDir })).toThrow(
      /symbolic link/,
    );
  });
});

describe("connection history", () => {
  it("dedupes by relay+session and caps at 20 entries", () => {
    const homeDir = tempHome();
    for (let index = 0; index < 25; index += 1) {
      addHistoryEntry(
        {
          relayUrl: "wss://relay.example",
          session: `ns.session-${index}`,
          lastUsedAt: 1_000 + index,
        },
        { homeDir },
      );
    }
    const history = readHistory({ homeDir });
    expect(history.entries).toHaveLength(20);
    expect(history.entries[0]?.session).toBe("ns.session-24");
    expect(history.entries[19]?.session).toBe("ns.session-5");

    addHistoryEntry(
      {
        relayUrl: "wss://relay.example",
        session: "ns.session-24",
        lastUsedAt: 9_999,
      },
      { homeDir },
    );
    const updated = readHistory({ homeDir });
    expect(updated.entries).toHaveLength(20);
    expect(updated.entries[0]).toMatchObject({
      session: "ns.session-24",
      lastUsedAt: 9_999,
    });
  });

  it("removes and clears entries", () => {
    const homeDir = tempHome();
    addHistoryEntry({ relayUrl: "wss://r.example", session: "a.one" }, { homeDir });
    addHistoryEntry({ relayUrl: "wss://r.example", session: "a.two" }, { homeDir });
    removeHistoryEntry("a.one", { homeDir });
    expect(readHistory({ homeDir }).entries.map((entry) => entry.session)).toEqual(["a.two"]);
    clearHistory({ homeDir });
    expect(readHistory({ homeDir }).entries).toEqual([]);
  });

  it("never persists a hosted Session JWT", () => {
    const homeDir = tempHome();
    expect(() =>
      addHistoryEntry(
        {
          relayUrl: "wss://r.example",
          session: "a.one",
          sessionToken: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.signature",
        },
        { homeDir },
      ),
    ).toThrow(ConfigError);
  });

  it("does not leak token values in history errors", () => {
    const homeDir = tempHome();
    try {
      addHistoryEntry(
        {
          relayUrl: "wss://r.example",
          session: "a.one",
          sessionToken: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.signature",
        },
        { homeDir },
      );
    } catch (error) {
      expect(error instanceof Error ? error.message : "").not.toContain("eyJ");
    }
  });

  it("stores optional lifecycle metadata and purges expired entries", () => {
    const homeDir = tempHome();
    const now = Date.parse("2026-12-02T00:00:00.000Z");
    addHistoryEntry(
      {
        relayUrl: "wss://r.example",
        session: "fresh.one",
        sessionToken: "opaque-token",
        credentialKind: "opaque-session",
        expiresAt: Math.floor(now / 1000) + 3600,
        savedAt: now,
      },
      { homeDir, now: () => now },
    );
    addHistoryEntry(
      {
        relayUrl: "wss://r.example",
        session: "old.one",
        sessionToken: "stale-token",
        credentialKind: "opaque-session",
        expiresAt: Math.floor(now / 1000) - 60,
      },
      { homeDir, now: () => now },
    );
    const before = readHistory({ homeDir });
    expect(before.entries.find((entry) => entry.session === "fresh.one")?.credentialKind).toBe(
      "opaque-session",
    );
    expect(before.entries.find((entry) => entry.session === "old.one")?.expiresAt).toBe(
      "2026-12-01T23:59:00.000Z",
    );
    const purged = purgeHistory({ homeDir, now: () => now });
    expect(purged.removedEntries).toBe(1);
    expect(purged.strippedTokens).toBe(1);
    const after = readHistory({ homeDir });
    expect(after.entries.map((entry) => entry.session)).toEqual(["fresh.one"]);
    expect(after.entries[0]?.sessionToken).toBeUndefined();
    expect(after.entries[0]?.expiresAt).toBeUndefined();
    expect(after.entries[0]?.credentialKind).toBeUndefined();
    expect(after.entries[0]?.savedAt).toBeUndefined();
  });
});

describe("config lifecycle", () => {
  it("clears namespace-scoped session state when the namespace changes", () => {
    const homeDir = tempHome();
    const dir = join(homeDir, ".tokimeki");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        TOKIMEKI_RELAY_URL: "wss://relay.example",
        TOKIMEKI_NAMESPACE: "yaya3",
        TOKIMEKI_SESSION: "yaya3.old",
        TOKIMEKI_SESSION_TOKEN: "old-session-token",
        TOKIMEKI_PASSCODE: "oldpasscode",
        TOKIMEKI_ATTACH_URL: "https://tokiapi.app/#t-old",
        TOKIMEKI_TUNNEL_SECRET: "keep-this-tunnel-secret",
      }),
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(path, 0o600);

    const result = writeUserConfig(
      {
        relayUrl: "wss://relay.example",
        namespace: "abcdefgh",
        token: "new-host-token",
        credentialKind: "namespace-token",
        clearHostCredentials: true,
      },
      { homeDir, platform: process.platform },
    );
    const saved = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(saved.TOKIMEKI_NAMESPACE).toBe("abcdefgh");
    expect(saved.TOKIMEKI_TOKEN).toBe("new-host-token");
    expect(saved.TOKIMEKI_SESSION).toBeUndefined();
    expect(saved.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    expect(saved.TOKIMEKI_PASSCODE).toBeUndefined();
    expect(saved.TOKIMEKI_ATTACH_URL).toBeUndefined();
    expect(saved.TOKIMEKI_TUNNEL_SECRET).toBe("keep-this-tunnel-secret");
    expect(result.warnings.join(" ")).toContain("namespace changed");
  });

  it("clears legacy host tokens when an attach save changes namespace", () => {
    const homeDir = tempHome();
    writeUserConfig(
      {
        relayUrl: "wss://relay.example",
        namespace: "vgym",
        token: "legacy-vgym-token",
        credentialKind: "namespace-token",
      },
      { homeDir },
    );
    writeUserConfig(
      {
        relayUrl: "wss://relay.example",
        namespace: "team",
        session: "team.laptop",
        sessionToken: "opaque-session-token",
      },
      { homeDir },
    );
    const saved = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(saved.TOKIMEKI_NAMESPACE).toBe("team");
    expect(saved.TOKIMEKI_TOKEN).toBeUndefined();
    expect(saved.credentialKind).toBeUndefined();
    expect(saved.TOKIMEKI_SESSION).toBe("team.laptop");
  });

  it("purges corrupt config and history files instead of staying blocked", () => {
    const homeDir = tempHome();
    const dir = join(homeDir, ".tokimeki");
    mkdirSync(dir, { recursive: true });
    const configFile = join(dir, "config.json");
    const historyFile = join(dir, "history.json");
    writeFileSync(configFile, "{broken", "utf8");
    writeFileSync(historyFile, "{broken", "utf8");
    if (process.platform !== "win32") {
      chmodSync(configFile, 0o600);
      chmodSync(historyFile, 0o600);
    }
    const config = purgeUserConfig({ homeDir, platform: process.platform });
    expect(config.warnings.join(" ")).toContain("could not be parsed");
    expect(readUserConfigRaw({ homeDir })).toEqual({});
    const history = purgeHistory({ homeDir, platform: process.platform });
    expect(history.warnings.join(" ")).toContain("could not be parsed");
    expect(readHistory({ homeDir }).entries).toEqual([]);
  });

  it("keeps host-token lifecycle on a session-only save but clears it for a new token", () => {
    const homeDir = tempHome();
    writeUserConfig(
      {
        relayUrl: "wss://relay.example",
        namespace: "abcde",
        token: "host-token-1234",
        credentialKind: "host-jwt",
        expiresAt: 1_766_000_000,
      },
      { homeDir, now: () => 1_766_000_000_000 },
    );
    writeUserConfig({ sessionToken: "opaque-session-token" }, { homeDir });
    const kept = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(kept.TOKIMEKI_TOKEN).toBe("host-token-1234");
    expect(kept.credentialKind).toBe("host-jwt");
    expect(kept.expiresAt).toBe("2025-12-17T19:33:20.000Z");

    writeUserConfig({ token: "new-host-token" }, { homeDir });
    const replaced = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(replaced.TOKIMEKI_TOKEN).toBe("new-host-token");
    expect(replaced.credentialKind).toBeUndefined();
    expect(replaced.expiresAt).toBeUndefined();
  });

  it("writes expiry metadata and purge keeps the relay identity", () => {
    const homeDir = tempHome();
    writeUserConfig(
      {
        relayUrl: "wss://relay.example",
        namespace: "abcde",
        token: "host-token-1234",
        session: "abcde.laptop",
        sessionToken: "session-token-1234",
        credentialKind: "host-jwt",
        expiresAt: 1_766_000_000,
      },
      { homeDir, now: () => 1_766_000_000_000 },
    );
    const parsed = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(parsed.credentialKind).toBe("host-jwt");
    expect(parsed.expiresAt).toBe("2025-12-17T19:33:20.000Z");
    expect(parsed.savedAt).toBe("2025-12-17T19:33:20.000Z");
    purgeUserConfig({ homeDir });
    const purged = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(purged.TOKIMEKI_RELAY_URL).toBe("wss://relay.example");
    expect(purged.TOKIMEKI_NAMESPACE).toBe("abcde");
    expect(purged.TOKIMEKI_SESSION).toBe("abcde.laptop");
    expect(purged.TOKIMEKI_TOKEN).toBeUndefined();
    expect(purged.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    expect(purged.expiresAt).toBeUndefined();
    expect(purged.credentialKind).toBeUndefined();
  });
});
