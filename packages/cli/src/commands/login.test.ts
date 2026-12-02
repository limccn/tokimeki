import {
  chmodSync,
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
  return JSON.parse(readFileSync(join(homeDir, ".tokimeki", "config.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

describe("runLogin", () => {
  it("saves a namespace token with relay, namespace, and credential kind", async () => {
    const homeDir = tempHome();
    const printed: string[] = [];
    const result = await runLogin({
      env: { TOKIMEKI_RELAY_URL: "wss://relay.example", TOKIMEKI_NAMESPACE: "abcde" },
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
    const saved = readConfig(homeDir);
    expect(saved).toMatchObject({
      TOKIMEKI_RELAY_URL: "wss://relay.example",
      TOKIMEKI_TOKEN: "host-token-1234",
      TOKIMEKI_NAMESPACE: "abcde",
      credentialKind: "namespace-token",
    });
    expect(saved.expiresAt).toBeUndefined();
    expect(saved.TOKIMEKI_SESSION).toBeUndefined();
    expect(saved.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    if (process.platform !== "win32") {
      expect(statSync(join(homeDir, ".tokimeki", "config.json")).mode & 0o777).toBe(0o600);
    }
    expect(printed.join("\n")).toContain("[ok] authenticated (auth=namespace, namespace=abcde)");
    expect(printed.join("\n")).not.toContain("host-token-1234");
  });

  it("marks a Host JWT login as host-jwt without inventing an expiry", async () => {
    const homeDir = tempHome();
    const result = await runLogin({
      env: { TOKIMEKI_RELAY_URL: "wss://relay.example" },
      explicitEnv: { TOKIMEKI_TOKEN: "aaa.bbb.ccc" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "jwt", namespace: "ab12" }),
      ) as unknown as typeof fetch,
    });
    expect(result.credentialKind).toBe("host-jwt");
    const saved = readConfig(homeDir);
    expect(saved.credentialKind).toBe("host-jwt");
    expect(saved.TOKIMEKI_NAMESPACE).toBe("ab12");
    expect(saved.expiresAt).toBeUndefined();
  });

  it("rejects a master token and never writes it", async () => {
    const homeDir = tempHome();
    await expect(
      runLogin({
        env: { TOKIMEKI_RELAY_URL: "wss://relay.example" },
        explicitEnv: { TOKIMEKI_MASTER_TOKEN: "master-token-1234" },
        interactive: false,
        homeDir,
        platform: process.platform,
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(() => readConfig(homeDir)).toThrow();
  });

  it("rejects a namespace mismatch reported by whoami", async () => {
    await expect(
      runLogin({
        env: { TOKIMEKI_RELAY_URL: "wss://relay.example", TOKIMEKI_NAMESPACE: "abcde" },
        explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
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
      env: { TOKIMEKI_RELAY_URL: "wss://relay.example" },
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

  it("preserves session keys on the same relay and clears stale host credentials", async () => {
    const homeDir = tempHome();
    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    const path = join(homeDir, ".tokimeki", "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        TOKIMEKI_RELAY_URL: "wss://relay.example",
        TOKIMEKI_MASTER_TOKEN: "stale-master",
        TOKIMEKI_NAMESPACE_TOKEN: "retired",
        TOKIMEKI_NAMESPACE_TOKENS: '{"old":"token"}',
        TOKIMEKI_SESSION: "abcde.laptop",
        TOKIMEKI_SESSION_TOKEN: "session-token",
      }),
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(path, 0o600);
    await runLogin({
      env: { TOKIMEKI_RELAY_URL: "wss://relay.example" },
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    const saved = readConfig(homeDir);
    expect(saved.TOKIMEKI_SESSION).toBe("abcde.laptop");
    expect(saved.TOKIMEKI_SESSION_TOKEN).toBe("session-token");
    expect(saved.TOKIMEKI_MASTER_TOKEN).toBeUndefined();
    expect(saved.TOKIMEKI_NAMESPACE_TOKEN).toBeUndefined();
    expect(saved.TOKIMEKI_NAMESPACE_TOKENS).toBeUndefined();
  });

  it("drops stale session/passcode/tunnel keys when the relay changes", async () => {
    const homeDir = tempHome();
    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    const path = join(homeDir, ".tokimeki", "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        TOKIMEKI_RELAY_URL: "wss://old.example",
        TOKIMEKI_SESSION: "old.laptop",
        TOKIMEKI_SESSION_TOKEN: "old-session-token",
        TOKIMEKI_PASSCODE: "oldpasscode",
        TOKIMEKI_TUNNEL_SECRET: "old-tunnel-secret",
      }),
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(path, 0o600);
    await runLogin({
      env: { TOKIMEKI_RELAY_URL: "wss://new.example" },
      explicitEnv: { TOKIMEKI_TOKEN: "host-token-1234" },
      interactive: false,
      homeDir,
      platform: process.platform,
      fetchImpl: vi.fn(async () =>
        jsonResponse(200, { authMode: "namespace", namespace: "abcde" }),
      ) as unknown as typeof fetch,
    });
    const saved = readConfig(homeDir);
    expect(saved.TOKIMEKI_RELAY_URL).toBe("wss://new.example");
    expect(saved.TOKIMEKI_SESSION).toBeUndefined();
    expect(saved.TOKIMEKI_SESSION_TOKEN).toBeUndefined();
    expect(saved.TOKIMEKI_PASSCODE).toBeUndefined();
    expect(saved.TOKIMEKI_TUNNEL_SECRET).toBeUndefined();
  });

  it("requires a token without a TTY", async () => {
    await expect(
      runLogin({
        env: { TOKIMEKI_RELAY_URL: "wss://relay.example" },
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
      env: { TOKIMEKI_RELAY_URL: "wss://relay.example" },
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
    expect(readConfig(homeDir).TOKIMEKI_TOKEN).toBe("host-token-1234");
  });

  it("retries an invalid token interactively and reports a final failure", async () => {
    const prompt = new FakePrompt({ secret: ["bad-token"], confirm: [false] });
    await expect(
      runLogin({
        env: { TOKIMEKI_RELAY_URL: "wss://relay.example" },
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
