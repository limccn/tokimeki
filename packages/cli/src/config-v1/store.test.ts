import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseCredentialsDocument, upsertCredential } from "./credentials.js";
import {
  credentialsPath,
  readCredentialStore,
  readRelayStateStore,
  relayStatePath,
  writeCredentialStore,
  writeRelayStateStore,
} from "./store.js";

const dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-config-v1-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop() as string, { recursive: true, force: true });
  }
});

describe("config-v1 store", () => {
  it("round-trips credentials atomically with 0600 on POSIX", () => {
    const homeDir = tempHome();
    let doc = parseCredentialsDocument(`# keep\n\nyaya3\told\twss://relay.example\n`);
    doc = upsertCredential(doc, {
      namespace: "yaya3",
      token: "new-token",
      relayUrl: "wss://relay.example",
      alias: "default",
    });
    const written = writeCredentialStore(doc, { homeDir, platform: process.platform });
    expect(written.path).toBe(credentialsPath({ homeDir }));
    const read = readCredentialStore({ homeDir, platform: process.platform });
    expect(read.exists).toBe(true);
    expect(read.document.entries[0]).toMatchObject({
      namespace: "yaya3",
      token: "new-token",
      selector: "default",
    });
    if (process.platform !== "win32") {
      expect(() => {
        chmodSync(credentialsPath({ homeDir }), 0o644);
        readCredentialStore({ homeDir, platform: process.platform });
      }).toThrow(/0600/);
    }
  });

  it("returns empty documents for missing files without creating them", () => {
    const homeDir = tempHome();
    expect(readCredentialStore({ homeDir }).exists).toBe(false);
    expect(readCredentialStore({ homeDir }).document.entries).toEqual([]);
    expect(readRelayStateStore({ homeDir }).exists).toBe(false);
    expect(readRelayStateStore({ homeDir }).state.entries).toEqual({});
  });

  it("writes relay.json and treats corrupt metadata as recoverable", () => {
    const homeDir = tempHome();
    writeRelayStateStore(
      {
        version: 1,
        active: "default",
        entries: {
          default: {
            namespace: "yaya3",
            relayUrl: "wss://relay.example",
            alias: "default",
            shareProvider: "none",
          },
        },
      },
      { homeDir, platform: process.platform },
    );
    const read = readRelayStateStore({ homeDir, platform: process.platform });
    expect(read.state.active).toBe("default");
    expect(read.state.entries.default?.namespace).toBe("yaya3");

    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    writeFileSync(relayStatePath({ homeDir }), "{broken", "utf8");
    if (process.platform !== "win32") chmodSync(relayStatePath({ homeDir }), 0o600);
    const corrupt = readRelayStateStore({ homeDir, platform: process.platform });
    expect(corrupt.corrupt).toBe(true);
    expect(corrupt.state.entries).toEqual({});
    expect(corrupt.warnings.join(" ")).toContain("ignoring relay metadata");
  });
});
