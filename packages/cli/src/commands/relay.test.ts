import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { upsertStoredCredential } from "../config-v1/operations.js";
import {
  readCredentialStore,
  readRelayStateStore,
  writeRelayStateStore,
} from "../config-v1/store.js";
import {
  runRelayCurrent,
  runRelayImport,
  runRelayList,
  runRelayPurge,
  runRelayRefresh,
  runRelayRemove,
  runRelayUse,
} from "./relay.js";

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-relay-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function stream(): { stream: NodeJS.WriteStream; text: () => string } {
  let text = "";
  const value = {
    write(chunk: string | Uint8Array): boolean {
      text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return { stream: value, text: () => text };
}

function deps(homeDir: string) {
  const stdout = stream();
  const stderr = stream();
  return {
    homeDir,
    platform: process.platform,
    stdout: stdout.stream,
    stderr: stderr.stream,
    out: stdout.text,
    err: stderr.text,
  };
}

function seed(homeDir: string): void {
  upsertStoredCredential(
    {
      namespace: "yaya3",
      token: "token-one",
      relayUrl: "wss://relay.example",
      alias: "default",
      shareProvider: "tokiapi",
    },
    { homeDir, platform: process.platform },
  );
  upsertStoredCredential(
    {
      namespace: "vgym",
      token: "token-two",
      relayUrl: "wss://relay.example",
      active: false,
    },
    { homeDir, platform: process.platform },
  );
}

function writeConfig(homeDir: string, value: Record<string, unknown>): void {
  mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
  const path = join(homeDir, ".tokimeki", "config.json");
  writeFileSync(path, JSON.stringify(value), "utf8");
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

describe("tokimeki relay", () => {
  it("lists and shows current credentials without tokens", () => {
    const homeDir = tempHome();
    seed(homeDir);
    const list = deps(homeDir);
    expect(runRelayList(list)).toBe(0);
    expect(list.out()).toContain("default");
    expect(list.out()).toContain("yaya3");
    expect(list.out()).toContain("vgym");
    expect(list.out()).not.toContain("token-one");
    expect(list.out()).not.toContain("token-two");

    const current = deps(homeDir);
    expect(runRelayCurrent(current)).toBe(0);
    expect(current.out()).toContain("default");
    expect(current.out()).not.toContain("token-one");
  });

  it("accepts a namespace selector even when an alias shadows it", () => {
    const homeDir = tempHome();
    seed(homeDir);
    const use = deps(homeDir);
    expect(runRelayUse("yaya3", use)).toBe(0);
    expect(readRelayStateStore({ homeDir }).state.active).toBe("default");

    const remove = deps(homeDir);
    expect(runRelayRemove("yaya3", remove)).toBe(0);
    expect(
      readCredentialStore({ homeDir }).document.entries.map((entry) => entry.namespace),
    ).toEqual(["vgym"]);
  });

  it("switches active and invalidates a different namespace session", () => {
    const homeDir = tempHome();
    seed(homeDir);
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_NAMESPACE: "yaya3",
      TOKIMEKI_SESSION: "yaya3.laptop",
      TOKIMEKI_SESSION_TOKEN: "old-session",
    });
    const run = deps(homeDir);
    expect(runRelayUse("vgym", run)).toBe(0);
    expect(readRelayStateStore({ homeDir }).state.active).toBe("vgym");
    const config = JSON.parse(
      readFileSync(join(homeDir, ".tokimeki", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config.TOKIMEKI_SESSION).toBeUndefined();
    expect(config.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
  });

  it("imports a fragment, removes an inactive entry, and purges", async () => {
    const homeDir = tempHome();
    seed(homeDir);
    const file = join(homeDir, "fragment.credential");
    writeFileSync(file, "other\ttoken-three\twss://relay.example\tother\n", "utf8");
    const imported = deps(homeDir);
    expect(await runRelayImport(file, { use: "other" }, imported)).toBe(0);
    expect(imported.out()).toContain("1 added");
    expect(readRelayStateStore({ homeDir }).state.active).toBe("other");

    const removed = deps(homeDir);
    expect(runRelayRemove("vgym", removed)).toBe(0);
    expect(readCredentialStore({ homeDir }).document.entries).toHaveLength(2);

    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_TOKEN: "legacy-purge-token",
      TOKIMEKI_NAMESPACE: "legacy",
    });

    const unconfirmed = deps(homeDir);
    expect(runRelayPurge(false, unconfirmed)).toBe(2);
    expect(readCredentialStore({ homeDir }).document.entries).toHaveLength(2);

    const purged = deps(homeDir);
    expect(runRelayPurge(true, purged)).toBe(0);
    expect(readCredentialStore({ homeDir }).document.entries).toEqual([]);
    expect(readRelayStateStore({ homeDir }).state.entries).toEqual({});
    const config = JSON.parse(
      readFileSync(join(homeDir, ".tokimeki", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config.TOKIMEKI_TOKEN).toBeUndefined();
    expect(config.TOKIMEKI_NAMESPACE).toBeUndefined();
    expect(config.TOKIMEKI_RELAY_URL).toBe("wss://relay.example");
  });

  it("clears session state when switching from an implicit single credential", async () => {
    const homeDir = tempHome();
    upsertStoredCredential(
      {
        namespace: "aaaa",
        token: "token-a",
        relayUrl: "wss://relay.example",
      },
      { homeDir, platform: process.platform },
    );
    // Simulate a missing active marker/single implicit credential.
    writeRelayStateStore(
      {
        version: 1,
        entries: { aaaa: { namespace: "aaaa", relayUrl: "wss://relay.example" } },
      },
      { homeDir, platform: process.platform },
    );
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_NAMESPACE: "aaaa",
      TOKIMEKI_SESSION: "aaaa.laptop",
      TOKIMEKI_SESSION_TOKEN: "old-session-token",
    });
    const file = join(homeDir, "next.credential");
    writeFileSync(file, "bbbb\ttoken-b\twss://relay.example\n", "utf8");
    const run = deps(homeDir);
    expect(await runRelayImport(file, { use: "bbbb" }, run)).toBe(0);
    const config = JSON.parse(
      readFileSync(join(homeDir, ".tokimeki", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config.TOKIMEKI_SESSION).toBeUndefined();
    expect(config.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
  });

  it("records provider metadata for imported credentials", async () => {
    const homeDir = tempHome();
    const file = join(homeDir, "fragment.credential");
    writeFileSync(file, "other\ttoken-three\twss://relay.example\tother\n", "utf8");
    const run = deps(homeDir);
    expect(await runRelayImport(file, { use: "other", provider: "tokiapi" }, run)).toBe(0);
    expect(readRelayStateStore({ homeDir }).state.entries.other).toMatchObject({
      shareProvider: "tokiapi",
      tokiapiOrigin: "https://tokiapi.app",
    });

    const again = deps(homeDir);
    expect(await runRelayImport(file, {}, again)).toBe(0);
    expect(readRelayStateStore({ homeDir }).state.entries.other).toMatchObject({
      shareProvider: "tokiapi",
      tokiapiOrigin: "https://tokiapi.app",
    });
  });

  it("migrates the legacy config triple on the first import write", async () => {
    const homeDir = tempHome();
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_TOKEN: "legacy-token",
      TOKIMEKI_NAMESPACE: "legacy",
    });
    const file = join(homeDir, "fragment.credential");
    writeFileSync(file, "other\ttoken-three\twss://relay.example\tother\n", "utf8");
    const run = deps(homeDir);
    expect(await runRelayImport(file, { use: "other" }, run)).toBe(0);
    const credentials = readCredentialStore({ homeDir }).document.entries;
    expect(credentials).toHaveLength(2);
    expect(credentials.map((entry) => entry.token)).toContain("legacy-token");
    expect(readRelayStateStore({ homeDir }).state.active).toBe("other");
    const config = JSON.parse(
      readFileSync(join(homeDir, ".tokimeki", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(config.TOKIMEKI_TOKEN).toBeUndefined();
    expect(config.TOKIMEKI_NAMESPACE).toBeUndefined();
    // Relay URL remains a non-secret preference; only host identity is migrated.
    expect(config.TOKIMEKI_RELAY_URL).toBe("wss://relay.example");
    expect(run.out()).not.toContain("legacy-token");
    expect(run.err()).not.toContain("legacy-token");
  });

  it("refreshes metadata with whoami and never prints the token", async () => {
    const homeDir = tempHome();
    upsertStoredCredential(
      {
        namespace: "yaya3",
        token: "secret-token",
        relayUrl: "wss://relay.example",
        alias: "default",
      },
      { homeDir, platform: process.platform },
    );
    const run = deps(homeDir);
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ authMode: "jwt", namespace: "yaya3", expiresAt: 1_766_000_000 }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    ) as unknown as typeof fetch;
    expect(await runRelayRefresh("default", { ...run, fetchImpl })).toBe(0);
    expect(run.out()).toContain("auth=jwt");
    expect(run.out()).not.toContain("secret-token");
    expect(run.err()).not.toContain("secret-token");
    expect(readRelayStateStore({ homeDir }).state.entries.default).toMatchObject({
      credentialKind: "host-jwt",
      expiresAt: "2025-12-17T19:33:20.000Z",
    });
  });

  it("returns 0 for empty list/current and 2 for unknown mutations", () => {
    const homeDir = tempHome();
    const list = deps(homeDir);
    expect(runRelayList(list)).toBe(0);
    expect(list.out()).toContain("no saved relay credentials");
    const current = deps(homeDir);
    expect(runRelayCurrent(current)).toBe(0);
    expect(current.out()).toContain("no active relay credential");
    const use = deps(homeDir);
    expect(runRelayUse("missing", use)).toBe(2);
    const remove = deps(homeDir);
    expect(runRelayRemove("missing", remove)).toBe(2);
  });
});
