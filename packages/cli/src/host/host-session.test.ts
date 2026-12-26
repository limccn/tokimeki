import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";

import {
  decodeFrame,
  encodeFrame,
  PROTOCOL_VERSION,
  type SpawnShellResultMessage,
  type WelcomeMessage,
} from "@limccn/tokimeki-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { type HostConfig, loadHostConfig } from "../config.js";
import { Logger } from "../logger.js";
import { formatSessionInfo, runHostSession } from "./host-session.js";

class FakeInput extends EventEmitter {
  isTTY = false;
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
}

class FakeOutput extends EventEmitter {
  isTTY = false;
  columns = 80;
  rows = 24;
  text = "";

  write(chunk: string | Uint8Array): boolean {
    this.text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }
}

function makeHostConfig(relayUrl: string, overrides: Partial<HostConfig> = {}): HostConfig {
  const base = loadHostConfig({
    env: {
      TOKIMEKI_RELAY_URL: relayUrl,
      TOKIMEKI_TOKEN: "host-secret-should-never-leak",
      TOKIMEKI_NAMESPACE: "ns",
      TOKIMEKI_SESSION: "ns.host-unit-test",
      TOKIMEKI_SESSION_TOKEN: "sess-token-0123456789abcdef0123456789abcdef",
      TOKIMEKI_P2P: "off",
      TOKIMEKI_WINDOW: "off",
      TOKIMEKI_LOG_LEVEL: "silent",
    },
  });
  return {
    ...base,
    windowSize: { cols: 80, rows: 24 },
    ...overrides,
  };
}

describe("formatSessionInfo", () => {
  it("formats session metadata without leaking host or master tokens", () => {
    const config = makeHostConfig("wss://relay.example.com");
    const lines = formatSessionInfo(config, 2);
    const joined = lines.join("\n");

    expect(joined).toContain("session: ns.host-unit-test");
    expect(joined).toContain("relay: wss://relay.example.com");
    expect(joined).toContain("viewers: 2");
    expect(joined).toContain("window: 80x24");
    expect(joined).toContain("press F12 to show this again");
    expect(joined).not.toContain(config.hostToken);
    if (config.masterToken) {
      expect(joined).not.toContain(config.masterToken);
    }
  });

  it("omits the invite key hint when inviteKey is off", () => {
    const config = makeHostConfig("wss://relay.example.com", { inviteKey: "off" });
    const joined = formatSessionInfo(config, 0).join("\n");
    expect(joined).not.toContain("press ");
  });
});

describe("runHostSession", () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    for (let server = servers.pop(); server !== undefined; server = servers.pop()) {
      for (const client of server.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("completes hello/welcome, streams PTY output, serves viewer snapshot, accepts input, rejects disabled spawn-shell, and exits cleanly", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address() as AddressInfo;
    const relayUrl = `ws://127.0.0.1:${address.port}`;

    let capturedHeaders: Record<string, string | string[] | undefined> = {};
    let helloMsg: Record<string, unknown> | null = null;
    let hostExitedCode: number | null = null;
    let spawnResult: SpawnShellResultMessage | null = null;
    let snapshotReceived = false;
    let outputText = "";
    let sentInput = false;

    wss.on("connection", (ws, req) => {
      capturedHeaders = req.headers;
      ws.on("message", (raw, isBinary) => {
        if (!isBinary) {
          const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          if (msg.type === "hello") {
            helloMsg = msg;
            const welcome: WelcomeMessage = {
              v: PROTOCOL_VERSION,
              type: "welcome",
              session: "ns.host-unit-test",
              protocolVersion: PROTOCOL_VERSION,
              hostOnline: true,
              clients: [],
              iceServers: [],
              iceProvider: "stun",
              iceExpiresAt: null,
              transportPolicy: "all",
              sessionTtlSeconds: 86_400,
              capabilities: { display: { resize: 1 } },
            };
            ws.send(JSON.stringify(welcome));

            // Simulate a viewer joining and sending a spawn-shell request
            ws.send(
              JSON.stringify({
                v: PROTOCOL_VERSION,
                type: "peer-joined",
                clientId: "viewer-1",
                role: "viewer",
                capabilities: {
                  transports: {
                    modes: ["relay"],
                    fragmentation: { version: 1, maxFrameBytes: 1_048_576 },
                  },
                  display: { resize: 1 },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                v: PROTOCOL_VERSION,
                type: "spawn-shell",
                requestId: "req-disabled-1",
                from: "viewer-1",
                shell: "default",
                cwd: "inherit",
              }),
            );
          } else if (msg.type === "spawn-shell-result") {
            spawnResult = msg as unknown as SpawnShellResultMessage;
          } else if (msg.type === "host-exited") {
            hostExitedCode = typeof msg.exitCode === "number" ? msg.exitCode : null;
          }
          return;
        }

        const buf = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array(raw as ArrayBuffer);
        const frame = decodeFrame(buf);
        if (frame.type === "snapshot_to" && frame.targetId === "viewer-1") {
          snapshotReceived = true;
          const snapText = Buffer.from(frame.payload).toString("utf8");
          outputText += snapText;
          if (!sentInput) {
            sentInput = true;
            ws.send(
              encodeFrame({
                type: "input",
                payload: Buffer.from("QUIT_NOW\r", "utf8"),
              }),
            );
          }
        } else if (frame.type === "output") {
          outputText += Buffer.from(frame.payload).toString("utf8");
          if (outputText.includes("HOST_READY") && !sentInput) {
            sentInput = true;
            ws.send(
              encodeFrame({
                type: "input",
                payload: Buffer.from("QUIT_NOW\r", "utf8"),
              }),
            );
          }
        }
      });
    });

    const script = [
      'process.stdout.write("HOST_READY\\n");',
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", (d) => {',
      "  buf += d;",
      '  if (buf.includes("QUIT_NOW")) {',
      '    process.stdout.write("ECHO_QUIT_NOW\\n");',
      "    setTimeout(() => process.exit(0), 30);",
      "  }",
      "});",
      "setTimeout(() => process.exit(1), 10000);",
    ].join(" ");

    let welcomeFired = false;
    const stdout = new FakeOutput();
    const stderr = new FakeOutput();
    const stdin = new FakeInput();

    const exitCode = await runHostSession(
      makeHostConfig(relayUrl),
      process.execPath,
      ["-e", script],
      "run",
      {
        logger: new Logger({ level: "silent" }),
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        mode: "daemon",
        headless: true,
        onWelcome: () => {
          welcomeFired = true;
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(welcomeFired).toBe(true);
    expect(capturedHeaders["x-tokimeki-token"]).toBe("host-secret-should-never-leak");
    expect(capturedHeaders["x-tokimeki-session"]).toBe(
      "sess-token-0123456789abcdef0123456789abcdef",
    );
    expect(helloMsg).not.toBeNull();
    expect((helloMsg as unknown as Record<string, unknown>).role).toBe("host");
    expect(snapshotReceived).toBe(true);
    expect(outputText).toContain("HOST_READY");
    expect(outputText).toContain("ECHO_QUIT_NOW");
    expect(spawnResult).toMatchObject({
      type: "spawn-shell-result",
      requestId: "req-disabled-1",
      to: "viewer-1",
      ok: false,
      error: "spawn_disabled",
    });
    expect(hostExitedCode).toBe(0);
  }, 15_000);
});
