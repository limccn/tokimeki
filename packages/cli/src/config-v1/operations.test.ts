import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readUserConfigRaw } from "../persist.js";
import {
  importStoredCredentials,
  listStoredCredentials,
  migrateLegacyHostIdentity,
  purgeStoredCredentials,
  removeStoredCredential,
  setActiveStoredCredential,
  upsertStoredCredential,
} from "./operations.js";
import { credentialsPath, readCredentialStore, readRelayStateStore } from "./store.js";

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-ops-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("config-v1 operations", () => {
  it("upserts a credential and active metadata", () => {
    const homeDir = tempHome();
    const result = upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "host-token",
        relayUrl: "wss://relay.example",
        alias: "default",
        credentialKind: "host-jwt",
        shareProvider: "tokiapi",
        tokiapiOrigin: "https://tokiapi.app",
        expiresAt: 1_766_000_000,
      },
      { homeDir, now: () => 1_766_000_000_000, platform: process.platform },
    );
    expect(result.entry.selector).toBe("default");
    expect(result.metadata.shareProvider).toBe("tokiapi");
    const state = readRelayStateStore({ homeDir }).state;
    expect(state.active).toBe("default");
    expect(state.entries.default?.expiresAt).toBe("2025-12-17T19:33:20.000Z");
    expect(readCredentialStore({ homeDir }).document.entries[0]?.token).toBe("host-token");
    if (process.platform !== "win32") {
      expect(() => {
        chmodSync(credentialsPath({ homeDir }), 0o644);
        readCredentialStore({ homeDir, platform: process.platform });
      }).toThrow(/0600/);
    }
  });

  it("imports, switches active, removes, and purges", () => {
    const homeDir = tempHome();
    upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "one",
        relayUrl: "wss://relay.example",
        alias: "default",
      },
      { homeDir, platform: process.platform },
    );
    const imported = importStoredCredentials("vgym\tnew\twss://relay.example\n", {
      homeDir,
      useSelector: "vgym",
      platform: process.platform,
    });
    expect(imported.added).toBe(1);
    expect(readRelayStateStore({ homeDir }).state.active).toBe("vgym");

    const replaced = importStoredCredentials("yaya3\tupgraded\twss://relay.example\tdefault\n", {
      homeDir,
      platform: process.platform,
    });
    expect(replaced.updated).toBe(1);

    setActiveStoredCredential("default", { homeDir, platform: process.platform });
    expect(readRelayStateStore({ homeDir }).state.active).toBe("default");
    removeStoredCredential("default", { homeDir, platform: process.platform });
    expect(listStoredCredentials({ homeDir }).credentials.map((item) => item.selector)).toEqual([
      "vgym",
    ]);
    purgeStoredCredentials({ homeDir, platform: process.platform });
    expect(readCredentialStore({ homeDir }).document.entries).toEqual([]);
    expect(readRelayStateStore({ homeDir }).state.entries).toEqual({});
  });

  it("preserves alias and metadata when a re-auth omits them", () => {
    const homeDir = tempHome();
    upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "old-token",
        relayUrl: "wss://relay.example",
        alias: "default",
        credentialKind: "host-jwt",
        shareProvider: "tokiapi",
        tokiapiOrigin: "https://tokiapi.app",
        expiresAt: 1_766_000_000,
      },
      { homeDir, now: () => 1_766_000_000_000, platform: process.platform },
    );
    const updated = upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "new-token",
        relayUrl: "https://relay.example/",
      },
      { homeDir, now: () => 1_766_000_100_000, platform: process.platform },
    );
    expect(updated.entry.selector).toBe("default");
    expect(updated.metadata).toMatchObject({
      credentialKind: "host-jwt",
      shareProvider: "tokiapi",
      tokiapiOrigin: "https://tokiapi.app",
      expiresAt: "2025-12-17T19:33:20.000Z",
    });
    expect(readRelayStateStore({ homeDir }).state.active).toBe("default");
  });

  it("resolves a re-auth by relay+namespace when namespaces repeat", () => {
    const homeDir = tempHome();
    upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "relay-a-token",
        relayUrl: "wss://relay-a.example",
        alias: "foo",
      },
      { homeDir, platform: process.platform },
    );
    upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "relay-b-token",
        relayUrl: "wss://relay-b.example",
        active: false,
      },
      { homeDir, platform: process.platform },
    );
    const updated = upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "relay-a-new",
        relayUrl: "https://relay-a.example/",
      },
      { homeDir, platform: process.platform },
    );
    expect(updated.entry).toMatchObject({
      selector: "foo",
      relayUrl: "wss://relay-a.example",
      token: "relay-a-new",
    });
    expect(readRelayStateStore({ homeDir }).state.active).toBe("foo");
    expect(
      readCredentialStore({ homeDir }).document.entries.find(
        (entry) => entry.relayUrl === "wss://relay-b.example",
      )?.token,
    ).toBe("relay-b-token");
  });

  it("remaps active when an import renames its alias", () => {
    const homeDir = tempHome();
    upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "old-token",
        relayUrl: "wss://relay.example",
      },
      { homeDir, platform: process.platform },
    );
    importStoredCredentials("yaya3\tnew-token\twss://relay.example\tdefault\n", {
      homeDir,
      platform: process.platform,
    });
    expect(readRelayStateStore({ homeDir }).state.active).toBe("default");
    expect(readCredentialStore({ homeDir }).document.entries[0]?.selector).toBe("default");
  });

  it("purges a malformed credentials file instead of staying blocked", () => {
    const homeDir = tempHome();
    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    const path = credentialsPath({ homeDir });
    writeFileSync(path, "bbbb\tmissing-relay\n", "utf8");
    if (process.platform !== "win32") chmodSync(path, 0o600);
    purgeStoredCredentials({ homeDir, platform: process.platform });
    expect(readCredentialStore({ homeDir }).document.entries).toEqual([]);
  });

  it("does not revive an expired legacy identity", () => {
    const homeDir = tempHome();
    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    const path = join(homeDir, ".tokimeki", "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        TOKIMEKI_RELAY_URL: "wss://relay.example",
        TOKIMEKI_TOKEN: "expired-token",
        TOKIMEKI_NAMESPACE: "yaya3",
        credentialKind: "host-jwt",
        expiresAt: "2020-01-01T00:00:00.000Z",
      }),
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(path, 0o600);
    expect(migrateLegacyHostIdentity({ homeDir, platform: process.platform })).toBeNull();
    expect(readCredentialStore({ homeDir }).document.entries).toEqual([]);
    expect(readUserConfigRaw({ homeDir })?.TOKIMEKI_TOKEN).toBe("expired-token");
  });

  it("does not clear legacy keys when migration input is invalid", () => {
    const homeDir = tempHome();
    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    const path = join(homeDir, ".tokimeki", "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        TOKIMEKI_RELAY_URL: "wss://relay.example",
        TOKIMEKI_TOKEN: "legacy-token",
        TOKIMEKI_NAMESPACE: "Bad Namespace",
      }),
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(path, 0o600);
    expect(() => migrateLegacyHostIdentity({ homeDir, platform: process.platform })).toThrow(
      /namespace/,
    );
    expect(readUserConfigRaw({ homeDir })?.TOKIMEKI_TOKEN).toBe("legacy-token");
    expect(readCredentialStore({ homeDir }).document.entries).toEqual([]);
  });

  it("migrates the legacy config three keys and removes host secrets", () => {
    const homeDir = tempHome();
    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    const path = join(homeDir, ".tokimeki", "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        TOKIMEKI_RELAY_URL: "wss://relay.example",
        TOKIMEKI_TOKEN: "legacy-token",
        TOKIMEKI_NAMESPACE: "yaya3",
        TOKIMEKI_SESSION: "yaya3.laptop",
      }),
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(path, 0o600);
    const migrated = migrateLegacyHostIdentity({ homeDir, platform: process.platform });
    expect(migrated).not.toBeNull();
    const raw = readUserConfigRaw({ homeDir }) as Record<string, unknown>;
    expect(raw.TOKIMEKI_TOKEN).toBeUndefined();
    expect(raw.TOKIMEKI_NAMESPACE).toBeUndefined();
    expect(raw.TOKIMEKI_SESSION).toBe("yaya3.laptop");
    expect(readCredentialStore({ homeDir }).document.entries[0]?.token).toBe("legacy-token");
  });
});
