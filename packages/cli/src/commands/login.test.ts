import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigError } from "../config.js";
import { readCredentialStore, readRelayStateStore } from "../config-v1/store.js";
import type { PromptIO } from "../onboarding/prompt.js";
import { LoginError, runLogin } from "./login.js";

class FakePrompt implements PromptIO {
  readonly printed: string[] = [];
  readonly textQueue: string[];
  readonly secretQueue: string[];
  readonly confirmQueue: boolean[];

  constructor(options: { text?: string[]; secret?: string[]; confirm?: boolean[] }) {
    this.textQueue = options.text ?? [];
    this.secretQueue = options.secret ?? [];
    this.confirmQueue = options.confirm ?? [];
  }

  async text(options: { message: string; defaultValue?: string }): Promise<string> {
    const value = this.textQueue.shift();
    if (value === undefined || value === "") return options.defaultValue ?? "";
    return value;
  }

  async secret(): Promise<string> {
    return this.secretQueue.shift() ?? "";
  }

  async confirm(options: { message: string; defaultYes?: boolean }): Promise<boolean> {
    return this.confirmQueue.shift() ?? options.defaultYes ?? false;
  }

  async select(): Promise<string> {
    return "";
  }

  print(message: string): void {
    this.printed.push(message);
  }

  close(): void {}
}

const tempDirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-login-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readConfig(homeDir: string): Record<string, unknown> {
  const path = join(homeDir, ".tokimeki", "config.json");
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function writeConfig(homeDir: string, values: Record<string, unknown>): void {
  mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
  const path = join(homeDir, ".tokimeki", "config.json");
  writeFileSync(path, JSON.stringify(values), "utf8");
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

function credentialEnv(relay = "wss://relay.example"): NodeJS.ProcessEnv {
  return { TOKIMEKI_RELAY_URL: relay };
}

describe("runLogin", () => {
  it("saves a namespace token to credentials and relay.json", async () => {
    const homeDir = tempHome();
    const printed: string[] = [];
    const result = await runLogin({
      env: credentialEnv(),
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      print: (line) => printed.push(line),
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    expect(result.credentialKind).toBe("namespace-token");
    expect(result.shareProvider).toBe("none");
    const credentials = readCredentialStore({ homeDir, platform: process.platform });
    expect(credentials.document.entries[0]).toMatchObject({
      relayUrl: "wss://relay.example",
      token: "host-token-1234",
      namespace: "abcde",
    });
    const state = readRelayStateStore({ homeDir, platform: process.platform }).state;
    expect(state.active).toBe("abcde");
    expect(state.entries.abcde?.credentialKind).toBe("namespace-token");
    const config = readConfig(homeDir);
    expect(config.TOKIMEKI_TOKEN).toBeUndefined();
    expect(config.TOKIMEKI_NAMESPACE).toBeUndefined();
    if (process.platform !== "win32") {
      expect(statSync(join(homeDir, ".tokimeki", "credentials")).mode & 0o777).toBe(0o600);
    }
    expect(printed.join("\n")).toContain("[ok] authenticated (auth=namespace, namespace=abcde)");
    expect(printed.join("\n")).not.toContain("host-token-1234");
  });

  it("marks a Host JWT login as host-jwt and infers TokiAPI share provider", async () => {
    const homeDir = tempHome();
    const result = await runLogin({
      env: credentialEnv("wss://relay.tokiapi.app"),
      explicitEnv: { TOKIMEKI_TOKEN: "aaa.bbb.ccc" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "jwt", namespace: "ab12" }),
      ) as unknown as typeof fetch,
    });
    expect(result.credentialKind).toBe("host-jwt");
    expect(result.shareProvider).toBe("tokiapi");
    const state = readRelayStateStore({ homeDir, platform: process.platform }).state;
    expect(state.entries.ab12).toMatchObject({
      credentialKind: "host-jwt",
      shareProvider: "tokiapi",
      tokiapiOrigin: "https://tokiapi.app",
    });
  });

  it("does not mark a static namespace token on a TokiAPI relay as shareable", async () => {
    const homeDir = tempHome();
    const result = await runLogin({
      env: credentialEnv("wss://relay.tokiapi.app"),
      explicitEnv: { TOKIMEKI_TOKEN: "static-namespace-token" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    expect(result.credentialKind).toBe("namespace-token");
    expect(result.shareProvider).toBe("none");
    expect(readRelayStateStore({ homeDir }).state.entries.abcde?.shareProvider).toBe("none");
  });

  it("compares equivalent relay spellings without clearing session secrets", async () => {
    const homeDir = tempHome();
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "https://relay.example/",
      TOKIMEKI_NAMESPACE: "abcde",
      TOKIMEKI_SESSION: "abcde.laptop",
      TOKIMEKI_SESSION_TOKEN: "session-token-1234",
      TOKIMEKI_PASSCODE: "abc123",
      TOKIMEKI_TUNNEL_SECRET: "keep-this-tunnel-secret",
    });
    await runLogin({
      env: credentialEnv("wss://relay.example"),
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    const config = readConfig(homeDir);
    expect(config.TOKIMEKI_SESSION).toBe("abcde.laptop");
    expect(config.TOKIMEKI_SESSION_TOKEN).toBe("session-token-1234");
    expect(config.TOKIMEKI_PASSCODE).toBe("abc123");
    expect(config.TOKIMEKI_TUNNEL_SECRET).toBe("keep-this-tunnel-secret");
  });

  it("rejects a master token and never writes it", async () => {
    const homeDir = tempHome();
    await expect(
      runLogin({
        env: credentialEnv(),
        explicitEnv: { TOKIMEKI_MASTER_TOKEN: "master-token-1234" },
        interactive: false,
        homeDir,
        platform: process.platform,
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(readCredentialStore({ homeDir }).exists).toBe(false);
  });

  it("treats a config.json namespace as a default, not a whoami assertion", async () => {
    const homeDir = tempHome();
    writeConfig(homeDir, { TOKIMEKI_NAMESPACE: "vgym" });
    const result = await runLogin({
      env: { ...credentialEnv(), TOKIMEKI_NAMESPACE: "vgym" },
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "yaya3" }),
      ) as unknown as typeof fetch,
    });
    expect(result.namespace).toBe("yaya3");
    expect(readRelayStateStore({ homeDir }).state.active).toBe("yaya3");
  });

  it("rejects an explicit namespace mismatch reported by whoami", async () => {
    await expect(
      runLogin({
        env: { ...credentialEnv(), TOKIMEKI_NAMESPACE: "abcde" },
        explicitEnv: {
          TOKIMEKI_TOKEN: "host-token-1234",
          TOKIMEKI_NAMESPACE: "abcde",
        },
        interactive: false,
        homeDir: tempHome(),
        platform: process.platform,
        fetchImpl: vi.fn(async () =>
          jsonResponse(200, { authMode: "namespace", namespace: "other" }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/does not match TOKIMEKI_NAMESPACE/);
  });

  it("maps 401, 503, and network failures", async () => {
    const base = {
      env: credentialEnv(),
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir: tempHome(),
      platform: process.platform,
    };
    await expect(
      runLogin({
        ...base,
        fetchImpl: vi.fn(async () => jsonResponse(401, {})) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ kind: "invalid" });
    await expect(
      runLogin({
        ...base,
        fetchImpl: vi.fn(async () => jsonResponse(503, {})) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      runLogin({
        ...base,
        fetchImpl: vi.fn(async () => {
          throw new Error("network down");
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ kind: "network" });
  });

  it("preserves session keys on the same relay and clears legacy host keys", async () => {
    const homeDir = tempHome();
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_SESSION: "abcde.laptop",
      TOKIMEKI_SESSION_TOKEN: "session-token",
      TOKIMEKI_TOKEN: "stale-token",
      TOKIMEKI_NAMESPACE: "abcde",
      TOKIMEKI_MASTER_TOKEN: "stale-master",
    });
    await runLogin({
      env: credentialEnv(),
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    const config = readConfig(homeDir);
    expect(config.TOKIMEKI_SESSION).toBe("abcde.laptop");
    expect(config.TOKIMEKI_SESSION_TOKEN).toBe("session-token");
    expect(config.TOKIMEKI_TOKEN).toBeUndefined();
    expect(config.TOKIMEKI_NAMESPACE).toBeUndefined();
    expect(config.TOKIMEKI_MASTER_TOKEN).toBeUndefined();
  });

  it("preserves a different legacy identity as a credential line", async () => {
    const homeDir = tempHome();
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_TOKEN: "legacy-token",
      TOKIMEKI_NAMESPACE: "legacy",
    });
    await runLogin({
      env: credentialEnv(),
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    const entries = readCredentialStore({ homeDir }).document.entries;
    expect(entries.map((entry) => entry.token)).toContain("legacy-token");
    expect(entries.map((entry) => entry.token)).toContain("host-token-1234");
    expect(readRelayStateStore({ homeDir }).state.active).toBe("abcde");
    expect(readConfig(homeDir).TOKIMEKI_TOKEN).toBeUndefined();
  });

  it("clears stale namespace-scoped session state when login changes namespace", async () => {
    const homeDir = tempHome();
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_NAMESPACE: "yaya3",
      TOKIMEKI_SESSION: "yaya3.old-anon",
      TOKIMEKI_SESSION_TOKEN: "old-anon-token",
      TOKIMEKI_PASSCODE: "oldpasscode",
      TOKIMEKI_ATTACH_URL: "https://tokiapi.app/#t-old",
    });
    await runLogin({
      env: credentialEnv(),
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcdefgh" }),
      ) as unknown as typeof fetch,
    });
    const config = readConfig(homeDir);
    expect(config.TOKIMEKI_SESSION).toBeUndefined();
    expect(config.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    expect(config.TOKIMEKI_PASSCODE).toBeUndefined();
    expect(config.TOKIMEKI_ATTACH_URL).toBeUndefined();
  });

  it("drops relay-scoped secrets when login changes relay", async () => {
    const homeDir = tempHome();
    writeConfig(homeDir, {
      TOKIMEKI_RELAY_URL: "wss://old.example",
      TOKIMEKI_SESSION: "old.laptop",
      TOKIMEKI_SESSION_TOKEN: "old-session-token",
      TOKIMEKI_PASSCODE: "oldpasscode",
      TOKIMEKI_TUNNEL_SECRET: "old-tunnel-secret",
    });
    await runLogin({
      env: credentialEnv("wss://new.example"),
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    const config = readConfig(homeDir);
    expect(config.TOKIMEKI_SESSION).toBeUndefined();
    expect(config.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    expect(config.TOKIMEKI_PASSCODE).toBeUndefined();
    expect(config.TOKIMEKI_TUNNEL_SECRET).toBeUndefined();
  });

  it("requires a token without a TTY", async () => {
    await expect(
      runLogin({
        env: credentialEnv(),
        explicitEnv: {},
        interactive: false,
        homeDir: tempHome(),
        platform: process.platform,
      }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it("prompts for a hidden token and never prints it", async () => {
    const homeDir = tempHome();
    const prompt = new FakePrompt({ secret: ["", "host-token-1234"] });
    await runLogin({
      env: credentialEnv(),
      explicitEnv: {},
      interactive: true,
      prompt,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    expect(prompt.printed.join("\n")).toContain("must be 1..");
    expect(prompt.printed.join("\n")).not.toContain("host-token-1234");
    expect(readCredentialStore({ homeDir }).document.entries[0]?.token).toBe("host-token-1234");
  });

  it("retries an invalid token interactively and reports a final failure", async () => {
    const prompt = new FakePrompt({ secret: ["bad-token"], confirm: [false] });
    await expect(
      runLogin({
        env: credentialEnv(),
        explicitEnv: {},
        interactive: true,
        prompt,
        homeDir: tempHome(),
        platform: process.platform,
        fetchImpl: vi.fn(async () => jsonResponse(401, {})) as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(LoginError);
  });
});
