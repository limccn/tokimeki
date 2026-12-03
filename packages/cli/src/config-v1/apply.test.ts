import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveConfigEnv } from "../config-file.js";
import { applyStoredHostCredential } from "./apply.js";
import { parseCredentialsDocument, upsertCredential } from "./credentials.js";
import { writeCredentialStore, writeRelayStateStore } from "./store.js";

const dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-apply-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop() as string, { recursive: true, force: true });
  }
});

function credentialDoc(
  entries: Array<{ namespace: string; token: string; relayUrl: string; alias?: string }>,
) {
  let doc = parseCredentialsDocument("");
  for (const entry of entries) doc = upsertCredential(doc, entry);
  return doc;
}

function writeLegacyConfig(homeDir: string, values: Record<string, string>): void {
  mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
  const path = join(homeDir, ".tokimeki", "config.json");
  writeFileSync(path, JSON.stringify(values), "utf8");
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

describe("applyStoredHostCredential", () => {
  it("uses a single credential implicitly and returns metadata", () => {
    const homeDir = tempHome();
    writeCredentialStore(
      credentialDoc([
        {
          namespace: "yaya3",
          token: "stored-token",
          relayUrl: "wss://relay.example",
          alias: "default",
        },
      ]),
      { homeDir, platform: process.platform },
    );
    writeRelayStateStore(
      {
        version: 1,
        active: "default",
        entries: {
          default: {
            namespace: "yaya3",
            relayUrl: "wss://relay.example",
            alias: "default",
            shareProvider: "tokiapi",
            credentialKind: "host-jwt",
          },
        },
      },
      { homeDir, platform: process.platform },
    );
    const resolved = resolveConfigEnv({}, { homeDir, enabled: true });
    const applied = applyStoredHostCredential(resolved, {}, { homeDir });
    expect(applied.env.TOKIMEKI_TOKEN).toBe("stored-token");
    expect(applied.env.TOKIMEKI_NAMESPACE).toBe("yaya3");
    expect(applied.env.TOKIMEKI_RELAY_URL).toBe("wss://relay.example");
    expect(applied.credential).toMatchObject({
      selector: "default",
      metadata: { shareProvider: "tokiapi", credentialKind: "host-jwt" },
    });
  });

  it("lets stored credentials override legacy config.json keys", () => {
    const homeDir = tempHome();
    writeLegacyConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_TOKEN: "legacy-token",
      TOKIMEKI_NAMESPACE: "legacy",
    });
    writeCredentialStore(
      credentialDoc([
        { namespace: "yaya3", token: "stored-token", relayUrl: "wss://other.example" },
      ]),
      { homeDir, platform: process.platform },
    );
    const resolved = resolveConfigEnv({}, { homeDir, enabled: true });
    const applied = applyStoredHostCredential(resolved, {}, { homeDir });
    expect(applied.env.TOKIMEKI_TOKEN).toBe("stored-token");
    expect(applied.env.TOKIMEKI_RELAY_URL).toBe("wss://other.example");
    expect(applied.warnings.join(" ")).toContain("overrides config.json relay");
  });

  it("clears config.json session state when the stored relay overrides it", () => {
    const homeDir = tempHome();
    writeLegacyConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay-a.example",
      TOKIMEKI_SESSION: "yaya3.laptop",
      TOKIMEKI_SESSION_TOKEN: "relay-a-session-token",
      TOKIMEKI_PASSCODE: "relay-a-passcode",
      TOKIMEKI_ATTACH_URL: "https://tokiapi.app/#t-old",
    });
    writeCredentialStore(
      credentialDoc([
        { namespace: "yaya3", token: "stored-token", relayUrl: "wss://relay-b.example" },
      ]),
      { homeDir, platform: process.platform },
    );
    const resolved = resolveConfigEnv({}, { homeDir, enabled: true });
    const applied = applyStoredHostCredential(resolved, {}, { homeDir });
    expect(applied.env.TOKIMEKI_RELAY_URL).toBe("wss://relay-b.example");
    expect(applied.env.TOKIMEKI_SESSION).toBeUndefined();
    expect(applied.env.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    expect(applied.env.TOKIMEKI_PASSCODE).toBeUndefined();
    expect(applied.env.TOKIMEKI_ATTACH_URL).toBeUndefined();
    expect(applied.warnings.join(" ")).toContain("different relay");
  });

  it("keeps explicit process-env secrets when the stored relay overrides config.json", () => {
    const homeDir = tempHome();
    writeLegacyConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay-a.example",
      TOKIMEKI_SESSION: "yaya3.laptop",
      TOKIMEKI_SESSION_TOKEN: "relay-a-session-token",
    });
    writeCredentialStore(
      credentialDoc([
        { namespace: "yaya3", token: "stored-token", relayUrl: "wss://relay-b.example" },
      ]),
      { homeDir, platform: process.platform },
    );
    const explicitEnv = {
      TOKIMEKI_PASSCODE: "explicit-passcode",
      TOKIMEKI_SESSION_TOKEN: "explicit-session-token",
    };
    const resolved = resolveConfigEnv(explicitEnv, { homeDir, enabled: true });
    const applied = applyStoredHostCredential(resolved, explicitEnv, { homeDir });
    expect(applied.env.TOKIMEKI_PASSCODE).toBe("explicit-passcode");
    expect(applied.env.TOKIMEKI_SESSION_TOKEN).toBe("explicit-session-token");
    expect(applied.env.TOKIMEKI_SESSION).toBeUndefined();
  });

  it("clears config.json session state when the stored namespace differs", () => {
    const homeDir = tempHome();
    writeLegacyConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_NAMESPACE: "aaaa",
      TOKIMEKI_SESSION: "aaaa.laptop",
      TOKIMEKI_SESSION_TOKEN: "old-session-token",
    });
    writeCredentialStore(
      credentialDoc([
        { namespace: "bbbb", token: "stored-token", relayUrl: "wss://relay.example" },
      ]),
      { homeDir, platform: process.platform },
    );
    const resolved = resolveConfigEnv({}, { homeDir, enabled: true });
    const applied = applyStoredHostCredential(resolved, {}, { homeDir });
    expect(applied.env.TOKIMEKI_NAMESPACE).toBe("bbbb");
    expect(applied.env.TOKIMEKI_SESSION).toBeUndefined();
    expect(applied.env.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    expect(applied.warnings.join(" ")).toContain("different namespace");
  });

  it("rejects an explicit selector when the credential store is empty", () => {
    const homeDir = tempHome();
    const resolved = resolveConfigEnv({}, { homeDir, enabled: true });
    expect(() =>
      applyStoredHostCredential(resolved, { TOKIMEKI_CREDENTIAL: "team" }, { homeDir }),
    ).toThrow(/TOKIMEKI_CREDENTIAL "team" does not match any selector/);
  });

  it("does not override explicit env/--config credentials", () => {
    const homeDir = tempHome();
    writeCredentialStore(
      credentialDoc([
        { namespace: "yaya3", token: "stored-token", relayUrl: "wss://relay.example" },
      ]),
      { homeDir, platform: process.platform },
    );
    const resolved = resolveConfigEnv(
      {
        TOKIMEKI_RELAY_URL: "wss://relay.example",
        TOKIMEKI_TOKEN: "env-token",
        TOKIMEKI_NAMESPACE: "abcde",
      },
      { homeDir, enabled: true },
    );
    const applied = applyStoredHostCredential(resolved, {}, { homeDir });
    expect(applied.env.TOKIMEKI_TOKEN).toBe("env-token");
    expect(applied.credential).toBeNull();
  });

  it("errors on ambiguous, unmatched, or mismatched selectors", () => {
    const homeDir = tempHome();
    writeCredentialStore(
      credentialDoc([
        { namespace: "yaya3", token: "one", relayUrl: "wss://relay.example" },
        { namespace: "vgym", token: "two", relayUrl: "wss://relay.example" },
      ]),
      { homeDir, platform: process.platform },
    );
    const resolved = resolveConfigEnv({}, { homeDir, enabled: true });
    expect(() => applyStoredHostCredential(resolved, {}, { homeDir })).toThrow(
      /multiple credentials/,
    );
    expect(() =>
      applyStoredHostCredential(resolved, { TOKIMEKI_CREDENTIAL: "missing" }, { homeDir }),
    ).toThrow(/does not match any selector/);

    const singleHome = tempHome();
    writeCredentialStore(
      credentialDoc([{ namespace: "yaya3", token: "one", relayUrl: "wss://relay.example" }]),
      { homeDir: singleHome, platform: process.platform },
    );
    writeRelayStateStore(
      {
        version: 1,
        active: "missing",
        entries: { default: { namespace: "yaya3", relayUrl: "wss://relay.example" } },
      },
      { homeDir: singleHome, platform: process.platform },
    );
    const activeResolved = resolveConfigEnv({}, { homeDir: singleHome, enabled: true });
    expect(() => applyStoredHostCredential(activeResolved, {}, { homeDir: singleHome })).toThrow(
      /active "missing"/,
    );

    const mismatchHome = tempHome();
    writeCredentialStore(
      credentialDoc([{ namespace: "yaya3", token: "one", relayUrl: "wss://relay.example" }]),
      { homeDir: mismatchHome, platform: process.platform },
    );
    const mismatch = resolveConfigEnv(
      { TOKIMEKI_RELAY_URL: "wss://other.example" },
      { homeDir: mismatchHome, enabled: true },
    );
    expect(() => applyStoredHostCredential(mismatch, {}, { homeDir: mismatchHome })).toThrow(
      /does not match effective relay/,
    );
  });

  it("warns when relay.json exists without credentials", () => {
    const homeDir = tempHome();
    writeRelayStateStore(
      {
        version: 1,
        active: "default",
        entries: { default: { namespace: "yaya3", relayUrl: "wss://relay.example" } },
      },
      { homeDir, platform: process.platform },
    );
    const resolved = resolveConfigEnv({}, { homeDir, enabled: true });
    const applied = applyStoredHostCredential(resolved, {}, { homeDir });
    expect(applied.credential).toBeNull();
    expect(applied.warnings.join(" ")).toContain("is ignored because");
  });
});
