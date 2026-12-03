import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { type CliDeps, main } from "./cli.js";
import type { AttachConfig, DoctorConfig, HostConfig } from "./config.js";
import { parseCredentialsDocument } from "./config-v1/credentials.js";
import { upsertStoredCredential } from "./config-v1/operations.js";
import { emptyRelayState } from "./config-v1/relay-state.js";
import {
  credentialsPath,
  relayStatePath,
  writeCredentialStore,
  writeRelayStateStore,
} from "./config-v1/store.js";
import type { HostCommandKind } from "./host/host-session.js";
import type { Logger } from "./logger.js";
import type { HostWizardResult } from "./onboarding/host-wizard.js";

interface Stream {
  readonly stream: NodeJS.WriteStream;
  readonly text: () => string;
}

function writeStream(isTTY = false): Stream {
  let buffer = "";
  const stream = {
    isTTY,
    columns: 80,
    rows: 24,
    write(chunk: string | Uint8Array): boolean {
      buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    },
    once(): void {},
    on(): void {},
    removeListener(): void {},
  } as unknown as NodeJS.WriteStream;
  return { stream, text: () => buffer };
}

function readStream(isTTY: boolean): NodeJS.ReadStream {
  return {
    isTTY,
    resume(): void {},
    pause(): void {},
    on(): void {},
    once(): void {},
    removeListener(): void {},
    setRawMode(): void {},
  } as unknown as NodeJS.ReadStream;
}

function harness(env: NodeJS.ProcessEnv, options: { isTTY?: boolean; extra?: Partial<CliDeps> }) {
  const out = writeStream(options.isTTY === true);
  const err = writeStream(options.isTTY === true);
  const deps: CliDeps = {
    env,
    stdin: readStream(options.isTTY === true),
    stdout: out.stream,
    stderr: err.stream,
    isTTY: options.isTTY === true,
    platform: process.platform,
    cwd: "/work/project",
    hostname: "testhost",
    ...options.extra,
  };
  return { deps, stdout: out.text, stderr: err.text };
}

function home(): string {
  return mkdtempSync(join(tmpdir(), "tokimeki-config-v1-matrix-"));
}

function writeRawCredentials(homeDir: string, text: string): void {
  mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
  writeFileSync(credentialsPath({ homeDir, platform: process.platform }), text, "utf8");
}

function makeRunHost() {
  return vi.fn(
    async (
      _config: HostConfig,
      _command: string,
      _args: readonly string[],
      _kind: HostCommandKind,
      _logger: Logger,
    ): Promise<number> => 0,
  );
}

const wizardEnv = {
  TOKIMEKI_RELAY_URL: "wss://relay.example",
  TOKIMEKI_TOKEN: "wizard-host-token",
  TOKIMEKI_NAMESPACE: "abcde",
  TOKIMEKI_SESSION: "abcde.wizard",
  TOKIMEKI_SESSION_TOKEN: "wizard-session-token",
};

function wizardResult(): HostWizardResult {
  return { env: wizardEnv, warnings: [] };
}

describe("config v1 missing/inconsistent file matrix (CLI host)", () => {
  it("uses a lone credentials line when relay.json is missing", async () => {
    const homeDir = home();
    upsertStoredCredential(
      {
        namespace: "abcde",
        token: "host-token-1234",
        relayUrl: "wss://relay.example",
        credentialKind: "host-jwt",
        shareProvider: "none",
      },
      { homeDir, platform: process.platform },
    );
    unlinkSync(relayStatePath({ homeDir, platform: process.platform }));
    const runHost = makeRunHost();
    const runHostWizard = vi.fn(async () => wizardResult());
    const { deps, stderr } = harness(
      {},
      { isTTY: true, extra: { homeDir, runHost, runHostWizard } },
    );
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(0);
    expect(runHost).toHaveBeenCalledTimes(1);
    expect(runHostWizard).not.toHaveBeenCalled();
    expect(stderr()).not.toContain("host-token-1234");
  });

  it("ignores relay.json when credentials is missing and warns", async () => {
    const homeDir = home();
    writeRelayStateStore(
      {
        version: 1,
        active: "abcde",
        entries: {
          abcde: { namespace: "abcde", relayUrl: "wss://relay.example" },
        },
      },
      { homeDir, platform: process.platform },
    );
    const runHost = makeRunHost();
    const runHostWizard = vi.fn(async () => wizardResult());
    const { deps, stderr } = harness(
      {},
      { isTTY: true, extra: { homeDir, runHost, runHostWizard } },
    );
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(0);
    expect(runHostWizard).toHaveBeenCalledTimes(1);
    expect(runHost).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain("is ignored because");
    expect(stderr()).not.toContain("wizard-host-token");
  });

  it("ignores an empty credentials file and warns", async () => {
    const homeDir = home();
    writeCredentialStore(parseCredentialsDocument(""), { homeDir, platform: process.platform });
    writeRelayStateStore(
      {
        version: 1,
        active: "abcde",
        entries: {
          abcde: { namespace: "abcde", relayUrl: "wss://relay.example" },
        },
      },
      { homeDir, platform: process.platform },
    );
    const runHost = makeRunHost();
    const runHostWizard = vi.fn(async () => wizardResult());
    const { deps, stderr } = harness(
      {},
      { isTTY: true, extra: { homeDir, runHost, runHostWizard } },
    );
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(0);
    expect(runHostWizard).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain("is ignored because");
  });

  it("recovers from a corrupt relay.json with a warning", async () => {
    const homeDir = home();
    upsertStoredCredential(
      {
        namespace: "abcde",
        token: "host-token-1234",
        relayUrl: "wss://relay.example",
      },
      { homeDir, platform: process.platform },
    );
    writeFileSync(relayStatePath({ homeDir, platform: process.platform }), "{broken", "utf8");
    const runHost = makeRunHost();
    const { deps, stderr } = harness({}, { isTTY: true, extra: { homeDir, runHost } });
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(0);
    expect(runHost).toHaveBeenCalledTimes(1);
    expect(stderr()).toContain("is invalid");
    expect(stderr()).toContain("ignoring relay metadata");
    expect(stderr()).not.toContain("host-token-1234");
  });

  it("exits 2 on a stale active selector", async () => {
    const homeDir = home();
    upsertStoredCredential(
      {
        namespace: "abcde",
        token: "host-token-1234",
        relayUrl: "wss://relay.example",
      },
      { homeDir, platform: process.platform },
    );
    writeRelayStateStore(
      {
        version: 1,
        active: "missing",
        entries: {
          abcde: { namespace: "abcde", relayUrl: "wss://relay.example" },
        },
      },
      { homeDir, platform: process.platform },
    );
    const runHost = makeRunHost();
    const runHostWizard = vi.fn(async () => wizardResult());
    const { deps, stderr } = harness(
      {},
      { isTTY: true, extra: { homeDir, runHost, runHostWizard } },
    );
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(2);
    expect(runHost).not.toHaveBeenCalled();
    expect(runHostWizard).not.toHaveBeenCalled();
    expect(stderr()).toContain('active "missing" does not match any credential');
    expect(stderr()).not.toContain("host-token-1234");
  });

  it("exits 2 on an alias/namespace conflict and never chooses one", async () => {
    const homeDir = home();
    writeRawCredentials(
      homeDir,
      "team\ttoken-a\twss://relay.example\nabcde\ttoken-b\twss://relay.example\tteam\n",
    );
    const runHost = makeRunHost();
    const runHostWizard = vi.fn(async () => wizardResult());
    const { deps, stderr } = harness(
      {},
      { isTTY: true, extra: { homeDir, runHost, runHostWizard } },
    );
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(2);
    expect(runHost).not.toHaveBeenCalled();
    expect(runHostWizard).not.toHaveBeenCalled();
    expect(stderr()).toContain("credentials");
    expect(stderr()).not.toContain("token-a");
    expect(stderr()).not.toContain("token-b");
  });

  it("still opens the wizard when both files are missing", async () => {
    const homeDir = home();
    const runHost = makeRunHost();
    const runHostWizard = vi.fn(async () => ({ env: {}, stopped: true, warnings: [] }));
    const { deps } = harness({}, { isTTY: true, extra: { homeDir, runHost, runHostWizard } });
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(1);
    expect(runHostWizard).toHaveBeenCalledTimes(1);
    expect(runHost).not.toHaveBeenCalled();
  });

  it("exits 2 in daemon mode when both files are missing", async () => {
    const homeDir = home();
    const runHost = makeRunHost();
    const { deps, stderr } = harness({}, { extra: { homeDir, runHost } });
    expect(await main(["node", "tokimeki", "claude"], deps)).toBe(2);
    expect(runHost).not.toHaveBeenCalled();
    expect(stderr()).toContain("daemon mode does not offer anonymous hosting");
  });

  it("uses the stored credential for doctor", async () => {
    const homeDir = home();
    upsertStoredCredential(
      {
        namespace: "abcde",
        token: "stored-doctor-token",
        relayUrl: "wss://relay.example",
      },
      { homeDir, platform: process.platform },
    );
    let captured: DoctorConfig | null = null;
    const runDoctor = vi.fn(async (config: DoctorConfig): Promise<number> => {
      captured = config;
      return 0;
    });
    const { deps } = harness({}, { extra: { homeDir, runDoctor } });
    expect(await main(["node", "tokimeki", "doctor"], deps)).toBe(0);
    expect(captured).toMatchObject({
      relayUrl: "wss://relay.example",
      token: "stored-doctor-token",
      namespace: "abcde",
    });
  });

  it("does not read credentials or relay.json for attach", async () => {
    const homeDir = home();
    writeRawCredentials(homeDir, "{broken");
    const runAttach = vi.fn(async (_config: AttachConfig, _logger: Logger): Promise<number> => 0);
    const { deps } = harness(
      {
        TOKIMEKI_RELAY_URL: "wss://relay.example",
        TOKIMEKI_SESSION: "abcde.laptop",
        TOKIMEKI_SESSION_TOKEN: "session-token-value",
      },
      { extra: { homeDir, runAttach } },
    );
    expect(await main(["node", "tokimeki", "attach"], deps)).toBe(0);
    expect(runAttach).toHaveBeenCalledTimes(1);
  });
});

describe("config v1 relay state defaults", () => {
  it("exposes an empty version-1 state", () => {
    expect(emptyRelayState()).toEqual({ version: 1, entries: {} });
  });
});
