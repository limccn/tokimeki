import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { type CliDeps, main } from "./cli.js";
import type { AttachConfig, DoctorConfig, HostConfig } from "./config.js";
import type { HostCommandKind } from "./host/host-session.js";
import type { Logger } from "./logger.js";

interface MemoryWriteStream {
  readonly stream: NodeJS.WriteStream;
  readonly text: () => string;
}

function createWriteStream(): MemoryWriteStream {
  let buffer = "";
  const stream = {
    isTTY: false,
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

function createReadStream(): NodeJS.ReadStream {
  return {
    isTTY: false,
    resume(): void {},
    pause(): void {},
    on(): void {},
    once(): void {},
    removeListener(): void {},
    setRawMode(): void {},
  } as unknown as NodeJS.ReadStream;
}

function harness(
  env: NodeJS.ProcessEnv,
  extra: Partial<CliDeps> = {},
): { deps: CliDeps; stdout: () => string; stderr: () => string } {
  const out = createWriteStream();
  const err = createWriteStream();
  const deps: CliDeps = {
    env,
    stdin: createReadStream(),
    stdout: out.stream,
    stderr: err.stream,
    platform: "linux",
    cwd: "/work/project",
    hostname: "testhost",
    ...extra,
  };
  return { deps, stdout: out.text, stderr: err.text };
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hostEnv: NodeJS.ProcessEnv = {
  TOKIMEKI_RELAY_URL: "https://relay.example",
  TOKIMEKI_MASTER_TOKEN: "master-token-1234",
  TOKIMEKI_SESSION: "sess-1",
  TOKIMEKI_SESSION_TOKEN: "session-token-9876",
};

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

describe("tokimeki CLI wiring", () => {
  it("prints the version without any relay configuration", async () => {
    const { deps, stdout } = harness({});
    const code = await main(["node", "tokimeki", "--version"], deps);
    expect(code).toBe(0);
    const packageJson = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(stdout()).toContain(packageJson.version);
  });

  it("prints help without any relay configuration", async () => {
    const { deps, stdout } = harness({});
    const code = await main(["node", "tokimeki", "--help"], deps);
    expect(code).toBe(0);
    expect(stdout()).toContain("Usage: tokimeki");
    for (const command of ["host", "attach", "login", "relay", "doctor", "acp", "history"]) {
      expect(stdout()).toContain(command);
    }
    for (const text of [
      "--passcode <value>",
      "tokimeki-event: ",
      "Exit codes: 0 success, 1 runtime/connection, 2 configuration/usage",
      "TOKIMEKI_RELAY_URL",
      "Precedence: explicit env",
      "tokimeki login",
      "~/.tokimeki/credentials",
    ]) {
      expect(stdout()).toContain(text);
    }
    expect(stdout()).not.toContain("--qr");
    expect(stdout()).not.toContain("TOKIMEKI_QR");
  });

  it("prints help with a broken config file and no network", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "tokimeki-help-"));
    tempDirs.push(homeDir);
    mkdirSync(join(homeDir, ".tokimeki"), { recursive: true });
    writeFileSync(join(homeDir, ".tokimeki", "config.json"), "{broken", "utf8");
    const fetchImpl = vi.fn(async () => {
      throw new Error("network must not be used by help");
    }) as unknown as typeof fetch;
    const { deps, stdout } = harness({}, { homeDir, fetchImpl });
    expect(await main(["node", "tokimeki", "--help"], deps)).toBe(0);
    expect(stdout()).toContain("Usage: tokimeki");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("prints attach and login help without relay config", async () => {
    const attach = harness({});
    expect(await main(["node", "tokimeki", "attach", "--help"], attach.deps)).toBe(0);
    expect(attach.stdout()).toContain("TokiAPI invite");
    expect(attach.stdout()).toContain("TOKIMEKI_PASSCODE");

    const login = harness({});
    expect(await main(["node", "tokimeki", "login", "--help"], login.deps)).toBe(0);
    expect(login.stdout()).toContain("TOKIMEKI_TOKEN");
    expect(login.stdout()).toContain("TOKIMEKI_MASTER_TOKEN is rejected");
  });

  it("runs claude --help locally without relay configuration", async () => {
    for (const flag of ["--help", "-h", "--version"]) {
      const runLocal = vi.fn(async (): Promise<number> => 0);
      const runHost = makeRunHost();
      const { deps, stderr } = harness({}, { runLocal, runHost });
      const code = await main(["node", "tokimeki", "claude", flag], deps);
      expect(code).toBe(0);
      expect(runLocal).toHaveBeenCalledTimes(1);
      expect(runLocal).toHaveBeenCalledWith("claude", [flag], {}, "linux");
      expect(runHost).not.toHaveBeenCalled();
      expect(stderr()).toBe("");
    }
  });

  it("runs pi --help locally without relay configuration", async () => {
    for (const flag of ["--help", "-h", "--version"]) {
      const runLocal = vi.fn(async (): Promise<number> => 0);
      const runHost = makeRunHost();
      const { deps, stderr } = harness({}, { runLocal, runHost });
      const code = await main(["node", "tokimeki", "pi", flag], deps);
      expect(code).toBe(0);
      expect(runLocal).toHaveBeenCalledTimes(1);
      expect(runLocal).toHaveBeenCalledWith("pi", [flag], {}, "linux");
      expect(runHost).not.toHaveBeenCalled();
      expect(stderr()).toBe("");
    }
  });

  it("dispatches allow-listed TUI subcommands dynamically", async () => {
    const runHost = makeRunHost();
    const { deps } = harness({ ...hostEnv, TOKIMEKI_WINDOW_TUI: "claude,pi,omp" }, { runHost });
    const code = await main(["node", "tokimeki", "omp", "--flag", "x"], deps);
    expect(code).toBe(0);
    expect(runHost).toHaveBeenCalledTimes(1);
    const call = runHost.mock.calls[0];
    expect(call?.[1]).toBe("omp");
    expect(call?.[2]).toEqual(["--flag", "x"]);
    expect(call?.[3]).toBe("custom");
    expect(call?.[0].windowMode).toBe("tui");
  });

  it("runs allow-listed subcommand help locally without relay configuration", async () => {
    const runLocal = vi.fn(async (): Promise<number> => 0);
    const runHost = makeRunHost();
    const { deps } = harness({ TOKIMEKI_WINDOW_TUI: "omp" }, { runLocal, runHost });
    const code = await main(["node", "tokimeki", "omp", "--help"], deps);
    expect(code).toBe(0);
    expect(runLocal).toHaveBeenCalledTimes(1);
    expect(runLocal).toHaveBeenCalledWith(
      "omp",
      ["--help"],
      { TOKIMEKI_WINDOW_TUI: "omp" },
      "linux",
    );
    expect(runHost).not.toHaveBeenCalled();
  });

  it("rejects unknown subcommands unless they are allow-listed", async () => {
    const runHost = makeRunHost();
    const { deps, stderr } = harness({}, { runHost });
    const code = await main(["node", "tokimeki", "htop"], deps);
    expect(code).toBe(1);
    expect(runHost).not.toHaveBeenCalled();
    expect(stderr()).toContain("unknown command: htop");
    expect(stderr()).toContain("TOKIMEKI_WINDOW_TUI");
  });

  it("dispatches the expanded default catalog, including aliases", async () => {
    const commands = [
      "kimi",
      "qoder",
      "qodercn",
      "qoderclicn",
      "codebuddy",
      "cbc",
      "zcode",
      "omp",
      "opencode",
    ];
    for (const command of commands) {
      const runHost = makeRunHost();
      const { deps } = harness(hostEnv, { runHost });
      expect(await main(["node", "tokimeki", command, "--flag"], deps)).toBe(0);
      expect(runHost).toHaveBeenCalledTimes(1);
      expect(runHost.mock.calls[0]?.[1]).toBe(command);
      expect(runHost.mock.calls[0]?.[2]).toEqual(["--flag"]);
      expect(runHost.mock.calls[0]?.[3]).toBe("custom");
    }
  });

  it("runs expanded default catalog help locally without relay configuration", async () => {
    for (const command of ["kimi", "qoder", "cbc"]) {
      for (const flag of ["--help", "--version"]) {
        const runLocal = vi.fn(async (): Promise<number> => 0);
        const runHost = makeRunHost();
        const { deps } = harness({}, { runLocal, runHost });
        expect(await main(["node", "tokimeki", command, flag], deps)).toBe(0);
        expect(runLocal).toHaveBeenCalledWith(command, [flag], {}, "linux");
        expect(runHost).not.toHaveBeenCalled();
      }
    }
  });

  it("keeps known commands ahead of the dynamic TUI allow-list", async () => {
    const runAttach = vi.fn(async (): Promise<number> => 0);
    const runHost = makeRunHost();
    const { deps } = harness(
      { ...hostEnv, TOKIMEKI_WINDOW_TUI: "attach,omp" },
      { runAttach, runHost },
    );
    const code = await main(["node", "tokimeki", "attach"], deps);
    expect(code).toBe(0);
    expect(runAttach).toHaveBeenCalledTimes(1);
    expect(runHost).not.toHaveBeenCalled();
  });

  it("dispatches the allow-list even when the window mode is off", async () => {
    const runHost = makeRunHost();
    const { deps } = harness(
      { ...hostEnv, TOKIMEKI_WINDOW: "off", TOKIMEKI_WINDOW_TUI: "omp" },
      { runHost },
    );
    const code = await main(["node", "tokimeki", "omp"], deps);
    expect(code).toBe(0);
    expect(runHost).toHaveBeenCalledTimes(1);
    expect(runHost.mock.calls[0]?.[0].windowMode).toBe("off");
  });

  it("still requires relay configuration to host pi or run", async () => {
    const runHost = makeRunHost();
    const hostPi = harness({}, { runHost });
    expect(await main(["node", "tokimeki", "pi", "--model", "x"], hostPi.deps)).toBe(2);
    expect(hostPi.stderr()).toContain("TOKIMEKI_TOKEN or TOKIMEKI_MASTER_TOKEN is required");

    const hostRun = harness({}, { runHost });
    expect(await main(["node", "tokimeki", "run", "--", "node", "script.mjs"], hostRun.deps)).toBe(
      2,
    );
    expect(hostRun.stderr()).toContain("TOKIMEKI_TOKEN or TOKIMEKI_MASTER_TOKEN is required");
    expect(runHost).not.toHaveBeenCalled();
  });

  it("hosts claude through the relay when configured", async () => {
    const runHost = makeRunHost();
    const runLocal = vi.fn(async (): Promise<number> => 1);
    const { deps, stderr } = harness(hostEnv, { runHost, runLocal });

    const code = await main(["node", "tokimeki", "claude", "--resume", "abc"], deps);
    expect(code).toBe(0);
    expect(runLocal).not.toHaveBeenCalled();
    expect(runHost).toHaveBeenCalledTimes(1);

    const [config, command, args, kind, logger] = runHost.mock.calls[0] ?? [];
    expect(config).toMatchObject({
      role: "host",
      session: "sess-1",
      websocketUrl: "wss://relay.example/ws/sess-1",
      sessionTokenGenerated: false,
    });
    expect(command).toBe("claude");
    expect(args).toEqual(["--resume", "abc"]);
    expect(kind).toBe("claude");
    expect(logger).toBeDefined();
    expect(stderr()).not.toContain("master-token-1234");
    expect(stderr()).not.toContain("session-token-9876");
  });

  it("passes pi arguments through and honours the regular TUI mode", async () => {
    const runHost = makeRunHost();
    const { deps } = harness({ ...hostEnv, TOKIMEKI_PI_TUI_MODE: "regular" }, { runHost });

    const code = await main(["node", "tokimeki", "pi", "--model", "x"], deps);
    expect(code).toBe(0);

    const [config, command, args, kind] = runHost.mock.calls[0] ?? [];
    expect(config).toMatchObject({ piTuiMode: "regular" });
    expect(command).toBe("pi");
    expect(args).toEqual(["--model", "x"]);
    expect(kind).toBe("pi");
  });

  it("hosts run -- <cmd...> without shell splitting", async () => {
    const runHost = makeRunHost();
    const { deps } = harness(hostEnv, { runHost });

    const code = await main(
      ["node", "tokimeki", "run", "--", "node", "scripts/fake.mjs", "--flag", "a b"],
      deps,
    );
    expect(code).toBe(0);

    const [_config, command, args, kind] = runHost.mock.calls[0] ?? [];
    expect(command).toBe("node");
    expect(args).toEqual(["scripts/fake.mjs", "--flag", "a b"]);
    expect(kind).toBe("run");
  });

  it("wires attach with viewer configuration", async () => {
    const runAttach = vi.fn(async (_config: AttachConfig, _logger: Logger): Promise<number> => 0);
    const { deps } = harness(
      {
        TOKIMEKI_RELAY_URL: "https://relay.example/base/",
        TOKIMEKI_SESSION: "sess-1",
        TOKIMEKI_SESSION_TOKEN: "session-token-9876",
      },
      { runAttach },
    );

    const code = await main(["node", "tokimeki", "attach"], deps);
    expect(code).toBe(0);
    expect(runAttach).toHaveBeenCalledTimes(1);
    const [config] = runAttach.mock.calls[0] ?? [];
    expect(config).toMatchObject({
      role: "viewer",
      session: "sess-1",
      websocketUrl: "wss://relay.example/base/ws/sess-1",
    });
  });

  it("uses a config-file passcode for a share-URL attach", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokimeki-cli-"));
    tempDirs.push(home);
    mkdirSync(join(home, ".tokimeki"), { recursive: true });
    const configPath = join(home, ".tokimeki", "config.json");
    writeFileSync(configPath, JSON.stringify({ TOKIMEKI_PASSCODE: "passcode1234" }), {
      mode: 0o600,
    });
    if (process.platform !== "win32") chmodSync(configPath, 0o600);

    const runAttach = vi.fn(async (_config: AttachConfig, _logger: Logger): Promise<number> => 0);
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith("/api/config")) {
        return new Response(
          JSON.stringify({ tokimekiEnabled: true, tokimekiRelayUrl: "wss://relay.tokiapi.app" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          token: "session-token-1234",
          session: "abcde.laptop",
          mode: "viewer",
          passcodeRequired: true,
          allowWeb: true,
          expiresAt: "2026-11-27T06:53:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const { deps, stderr } = harness(
      {},
      {
        runAttach,
        homeDir: home,
        platform: process.platform,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );

    const code = await main(["node", "tokimeki", "attach", "https://tokiapi.app/#t-code123"], deps);
    expect(code, stderr()).toBe(0);
    const [config] = runAttach.mock.calls[0] ?? [];
    expect(config).toMatchObject({
      session: "abcde.laptop",
      passcode: "passcode1234",
    });
  });

  it("uses a config-file TOKIMEKI_ATTACH_URL for attach", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokimeki-cli-"));
    tempDirs.push(home);
    mkdirSync(join(home, ".tokimeki"), { recursive: true });
    const configPath = join(home, ".tokimeki", "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ TOKIMEKI_ATTACH_URL: "https://tokiapi.app/#t-code123" }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") chmodSync(configPath, 0o600);

    const runAttach = vi.fn(async (_config: AttachConfig, _logger: Logger): Promise<number> => 0);
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith("/api/config")) {
        return new Response(
          JSON.stringify({ tokimekiEnabled: true, tokimekiRelayUrl: "wss://relay.tokiapi.app" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          token: "session-token-1234",
          session: "abcde.laptop",
          mode: "viewer",
          allowWeb: true,
          passcodeRequired: false,
          expiresAt: "2026-11-27T06:53:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const { deps, stderr } = harness(
      {},
      {
        runAttach,
        homeDir: home,
        platform: process.platform,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );

    const code = await main(["node", "tokimeki", "attach"], deps);
    expect(code, stderr()).toBe(0);
    const [config] = runAttach.mock.calls[0] ?? [];
    expect(config).toMatchObject({
      session: "abcde.laptop",
      sessionToken: "session-token-1234",
    });
  });

  it("uses the hosted relay when TokiAPI returns an empty relay URL", async () => {
    const home = mkdtempSync(join(tmpdir(), "tokimeki-cli-"));
    tempDirs.push(home);
    const runAttach = vi.fn(async (_config: AttachConfig, _logger: Logger): Promise<number> => 0);
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).endsWith("/api/config")) {
        return new Response(
          JSON.stringify({
            apiBaseUrl: "https://tokiapi.app",
            platformBaseUrl: "https://tokiapi.app",
            smsAuthEnabled: false,
            tokimekiEnabled: true,
            tokimekiRelayUrl: "",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          token: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbm9uIn0.sig",
          session: "k3m7.calm-otter",
          mode: "viewer",
          allowWeb: true,
          passcodeRequired: false,
          expiresAt: "2026-11-27T06:53:00.000Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const { deps, stderr } = harness(
      {},
      {
        runAttach,
        homeDir: home,
        platform: process.platform,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );

    const code = await main(
      ["node", "tokimeki", "attach", "https://tokiapi.app/#t-5rph2dgcuz7pa6qh"],
      deps,
    );
    expect(code, stderr()).toBe(0);
    const [config] = runAttach.mock.calls[0] ?? [];
    expect(config).toMatchObject({
      relayUrl: "wss://relay.tokiapi.app",
      session: "k3m7.calm-otter",
      sessionToken: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbm9uIn0.sig",
    });
  });

  it("wires attach --listen as a read-only listener", async () => {
    const runAttach = vi.fn(async (_config: AttachConfig, _logger: Logger): Promise<number> => 0);
    const { deps } = harness(
      {
        TOKIMEKI_RELAY_URL: "https://relay.example/base/",
        TOKIMEKI_SESSION: "sess-1",
        TOKIMEKI_SESSION_TOKEN: "session-token-9876",
      },
      { runAttach },
    );

    const code = await main(["node", "tokimeki", "attach", "--listen"], deps);
    expect(code).toBe(0);
    expect(runAttach).toHaveBeenCalledTimes(1);
    const [config] = runAttach.mock.calls[0] ?? [];
    expect(config).toMatchObject({
      role: "listener",
      session: "sess-1",
      websocketUrl: "wss://relay.example/base/ws/sess-1",
    });
  });

  it("wires doctor with normalized configuration", async () => {
    const runDoctor = vi.fn(
      async (_config: DoctorConfig, _stdout: NodeJS.WriteStream): Promise<number> => 0,
    );
    const { deps } = harness(
      {
        TOKIMEKI_RELAY_URL: "http://localhost:8787/",
        TOKIMEKI_SESSION: "sess-1",
        TOKIMEKI_SESSION_TOKEN: "session-token-9876",
      },
      { runDoctor },
    );

    const code = await main(["node", "tokimeki", "doctor"], deps);
    expect(code).toBe(0);
    expect(runDoctor).toHaveBeenCalledTimes(1);
    const [config] = runDoctor.mock.calls[0] ?? [];
    expect(config).toMatchObject({
      relayUrl: "ws://localhost:8787",
      session: "sess-1",
      hasSessionToken: true,
      masterToken: null,
      authMode: null,
    });
  });

  it("exits 2 with a redacted error when host configuration is incomplete", async () => {
    const runHost = makeRunHost();
    const { deps, stderr } = harness({ TOKIMEKI_RELAY_URL: "https://relay.example" }, { runHost });

    const code = await main(["node", "tokimeki", "claude"], deps);
    expect(code).toBe(2);
    expect(runHost).not.toHaveBeenCalled();
    expect(stderr()).toContain("TOKIMEKI_TOKEN or TOKIMEKI_MASTER_TOKEN is required");
  });

  it("exits 2 when the retired TOKIMEKI_NAMESPACE_TOKEN is set", async () => {
    const runHost = makeRunHost();
    const { deps, stderr } = harness(
      { ...hostEnv, TOKIMEKI_NAMESPACE_TOKEN: "old-token" },
      { runHost },
    );

    const code = await main(["node", "tokimeki", "claude"], deps);
    expect(code).toBe(2);
    expect(runHost).not.toHaveBeenCalled();
    expect(stderr()).toContain("retired");
    expect(stderr()).toContain("TOKIMEKI_TOKEN");
    expect(stderr()).not.toContain("old-token");
  });

  it("exits 2 when attach configuration is incomplete", async () => {
    const runAttach = vi.fn(async (): Promise<number> => 0);
    const { deps, stderr } = harness(
      { TOKIMEKI_RELAY_URL: "https://relay.example", TOKIMEKI_SESSION: "sess-1" },
      { runAttach },
    );

    const code = await main(["node", "tokimeki", "attach"], deps);
    expect(code).toBe(2);
    expect(runAttach).not.toHaveBeenCalled();
    expect(stderr()).toContain("TOKIMEKI_SESSION_TOKEN is required");
  });

  it("propagates the host exit code", async () => {
    const runHost = vi.fn(async (): Promise<number> => 7);
    const { deps } = harness(hostEnv, { runHost });
    const code = await main(["node", "tokimeki", "run", "--", "sleep", "1"], deps);
    expect(code).toBe(7);
  });

  it("exits 2 when --allow-spawn is passed to a non-host command and documents it in --help", async () => {
    const runAttach = vi.fn(async (): Promise<number> => 0);
    const { deps, stderr } = harness(
      {
        TOKIMEKI_RELAY_URL: "https://relay.example",
        TOKIMEKI_SESSION: "sess-1",
        TOKIMEKI_SESSION_TOKEN: "tok",
      },
      { runAttach },
    );

    const code = await main(["node", "tokimeki", "--allow-spawn", "attach"], deps);
    expect(code).toBe(2);
    expect(runAttach).not.toHaveBeenCalled();
    expect(stderr()).toContain("--allow-spawn is only supported for host commands");

    const helpHarness = harness({});
    const helpCode = await main(["node", "tokimeki", "--help"], helpHarness.deps);
    expect(helpCode).toBe(0);
    expect(helpHarness.stdout()).toContain("--allow-spawn");
  });
});
