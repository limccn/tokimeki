import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import type { ViewerConfigSource } from "../client-info.js";
import {
  formatShareQrLines,
  formatShareUrlLine,
  printShareQr,
  renderShareQr,
  selectShareQrPayload,
  waitForEnter,
} from "./share-qr.js";

const config: ViewerConfigSource = {
  relayUrl: "wss://relay.example",
  session: "abcde.laptop",
  sessionToken: "session-token-1234",
  windowSize: { cols: 120, rows: 40 },
  ptySize: null,
};

function writeStream(isTTY: boolean): NodeJS.WriteStream & { text: () => string } {
  let buffer = "";
  const stream = {
    isTTY,
    write(chunk: string | Uint8Array): boolean {
      buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    },
    once(): void {},
    on(): void {},
    removeListener(): void {},
    text: () => buffer,
  } as unknown as NodeJS.WriteStream & { text: () => string };
  return stream;
}

class FakeStdin extends EventEmitter {
  readonly isTTY: boolean;
  constructor(isTTY: boolean) {
    super();
    this.isTTY = isTTY;
  }
  resume(): void {}
  pause(): void {}
}

describe("share QR payload", () => {
  it("prefers the invite URL and falls back to viewer config JSON", () => {
    expect(selectShareQrPayload({ config, inviteUrl: "https://tokiapi.app/#t-code" })).toBe(
      "https://tokiapi.app/#t-code",
    );
    const fallback = selectShareQrPayload({ config, inviteUrl: null });
    expect(JSON.parse(fallback)).toMatchObject({
      version: 1,
      relayUrl: "wss://relay.example",
      session: "abcde.laptop",
      sessionToken: "session-token-1234",
    });
  });

  it("renders a deterministic non-empty Unicode QR", () => {
    const first = renderShareQr("https://tokiapi.app/#t-code");
    const second = renderShareQr("https://tokiapi.app/#t-code");
    expect(first).toBe(second);
    expect(first.length).toBeGreaterThan(50);
    expect(first).toContain("█");
  });

  it("formats the share URL line only when an invite URL exists", () => {
    expect(formatShareUrlLine(null)).toBeNull();
    expect(formatShareUrlLine("https://tokiapi.app/#t-code")).toBe(
      "[tokimeki] share URL: https://tokiapi.app/#t-code",
    );
  });

  it("labels the payload and keeps the passcode separate", () => {
    const lines = formatShareQrLines({
      config,
      inviteUrl: "https://tokiapi.app/#t-code",
      passcodeRequired: true,
    }).join("\n");
    expect(lines).toContain("capability secret");
    expect(lines).toContain("payload: invite URL");
    expect(lines).toContain("passcode required: share it separately");
    expect(lines).not.toContain("123456");

    const fallback = formatShareQrLines({
      config,
      inviteUrl: null,
      passcodeRequired: false,
    }).join("\n");
    expect(fallback).toContain("payload: viewer config JSON");
    expect(fallback).not.toContain("share URL:");
  });
});

describe("printShareQr", () => {
  it("does nothing when disabled", async () => {
    const stderr = writeStream(true);
    const result = await printShareQr({
      enabled: false,
      mode: "interactive",
      config,
      inviteUrl: "https://tokiapi.app/#t-code",
      passcodeRequired: false,
      stdin: new FakeStdin(true) as unknown as NodeJS.ReadStream,
      stderr,
    });
    expect(result).toBe("disabled");
    expect(stderr.text()).toBe("");
  });

  it("prints the URL line and QR to stderr and waits for Enter on a TTY", async () => {
    const stderr = writeStream(true);
    const waitForEnter = vi.fn(async () => "entered" as const);
    const result = await printShareQr({
      enabled: true,
      mode: "interactive",
      config,
      inviteUrl: "https://tokiapi.app/#t-code",
      passcodeRequired: true,
      stdin: new FakeStdin(true) as unknown as NodeJS.ReadStream,
      stderr,
      waitForEnter,
    });
    expect(result).toBe("ok");
    const output = stderr.text();
    expect(output).toContain("[tokimeki] share URL: https://tokiapi.app/#t-code");
    expect(output).toContain("share QR (capability secret");
    expect(output).toContain("payload: invite URL");
    expect(output).toContain("passcode required");
    expect(output).toContain("press Enter");
    expect(output).not.toContain("session-token-1234");
    expect(waitForEnter).toHaveBeenCalledTimes(1);
  });

  it("prints the URL line but skips QR pixels on a non-TTY", async () => {
    const stderr = writeStream(false);
    const result = await printShareQr({
      enabled: true,
      mode: "interactive",
      config,
      inviteUrl: "https://tokiapi.app/#t-code",
      passcodeRequired: false,
      stdin: new FakeStdin(false) as unknown as NodeJS.ReadStream,
      stderr,
    });
    expect(result).toBe("ok");
    const output = stderr.text();
    expect(output).toContain("[tokimeki] share URL: https://tokiapi.app/#t-code");
    expect(output).toContain("QR skipped");
    expect(output).not.toContain("█");
  });

  it("skips QR pixels and shows no URL line without an invite", async () => {
    const stderr = writeStream(false);
    const result = await printShareQr({
      enabled: true,
      mode: "daemon",
      config,
      inviteUrl: null,
      passcodeRequired: false,
      stdin: new FakeStdin(false) as unknown as NodeJS.ReadStream,
      stderr,
    });
    expect(result).toBe("skipped");
    expect(stderr.text()).not.toContain("share URL:");
    expect(stderr.text()).toContain("QR skipped");
  });

  it("uses the viewer config payload when there is no invite URL", async () => {
    const stderr = writeStream(true);
    await printShareQr({
      enabled: true,
      mode: "interactive",
      config,
      inviteUrl: null,
      passcodeRequired: false,
      stdin: new FakeStdin(false) as unknown as NodeJS.ReadStream,
      stderr,
    });
    const output = stderr.text();
    expect(output).toContain("payload: viewer config JSON");
    expect(output).not.toContain("share URL:");
  });

  it("returns aborted when the Enter gate aborts", async () => {
    const stderr = writeStream(true);
    const result = await printShareQr({
      enabled: true,
      mode: "interactive",
      config,
      inviteUrl: "https://tokiapi.app/#t-code",
      passcodeRequired: false,
      stdin: new FakeStdin(true) as unknown as NodeJS.ReadStream,
      stderr,
      waitForEnter: async () => "aborted",
    });
    expect(result).toBe("aborted");
  });
});

describe("waitForEnter", () => {
  it("resolves entered on a newline", async () => {
    const stdin = new FakeStdin(true);
    const pending = waitForEnter(stdin as unknown as NodeJS.ReadStream);
    stdin.emit("data", Buffer.from("\r"));
    await expect(pending).resolves.toBe("entered");
  });

  it("resolves aborted on end", async () => {
    const stdin = new FakeStdin(true);
    const pending = waitForEnter(stdin as unknown as NodeJS.ReadStream);
    stdin.emit("end");
    await expect(pending).resolves.toBe("aborted");
  });
});
