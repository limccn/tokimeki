import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import {
  formatSharePageLines,
  formatShareQrLines,
  formatShareWebLines,
  type PrintShareOutputOptions,
  printShareOutput,
  relayOnboardingUrl,
  renderShareQr,
  waitForEnter,
} from "./share-output.js";

function collector(isTTY: boolean): {
  stream: NodeJS.WriteStream;
  text: () => string;
} {
  let buffer = "";
  const stream = {
    isTTY,
    write(chunk: string | Uint8Array): boolean {
      buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return { stream, text: () => buffer };
}

function ttyInput(): NodeJS.ReadStream {
  const stream = new PassThrough() as unknown as NodeJS.ReadStream & PassThrough;
  (stream as unknown as { isTTY: boolean }).isTTY = true;
  return stream;
}

const artifact = {
  webUrl: "https://tokiapi.app/#t-code123",
  attachPageUrl: "https://tokiapi.app/tokimeki/attach/#t-code123",
};

function options(
  overrides: Partial<PrintShareOutputOptions> & {
    stderr?: NodeJS.WriteStream;
    stdin?: NodeJS.ReadStream;
  } = {},
): PrintShareOutputOptions {
  const err = collector(true);
  return {
    mode: "interactive",
    config: {
      relayUrl: "wss://relay.tokiapi.app",
      shareProvider: "tokiapi",
      passcodeRequired: false,
    },
    artifact,
    stdin: ttyInput(),
    stderr: err.stream,
    waitForEnter: async () => "entered",
    ...overrides,
  };
}

describe("share output", () => {
  it("derives the onboarding site URL from the relay base URL", () => {
    expect(relayOnboardingUrl("wss://relay.example.com")).toBe("https://relay.example.com/");
    expect(relayOnboardingUrl("wss://relay.example.com/base/")).toBe(
      "https://relay.example.com/base/",
    );
    expect(relayOnboardingUrl("ws://127.0.0.1:8787")).toBe("http://127.0.0.1:8787/");
    expect(relayOnboardingUrl("not a url")).toBeNull();
  });

  it("renders a Unicode QR whose payload is the web URL", () => {
    const qr = renderShareQr(artifact.webUrl);
    expect(qr.length).toBeGreaterThan(0);
    expect(qr).toMatch(/[▀▄█ ]/);
    expect(formatShareQrLines(artifact, false).join("\n")).toContain("share QR");
    expect(formatShareWebLines(artifact)).toEqual([
      "[tokimeki] share web: https://tokiapi.app/#t-code123",
      "[tokimeki] share page: https://tokiapi.app/tokimeki/attach/#t-code123",
    ]);
  });

  it("prints web/page URLs and the QR, then waits for Enter", async () => {
    const err = collector(true);
    const waitForEnterMock = vi.fn(async () => "entered" as const);
    const result = await printShareOutput(
      options({ stderr: err.stream, waitForEnter: waitForEnterMock }),
    );
    expect(result).toBe("ok");
    expect(waitForEnterMock).toHaveBeenCalledTimes(1);
    const output = err.text();
    expect(output).toContain("share web: https://tokiapi.app/#t-code123");
    expect(output).toContain("share page: https://tokiapi.app/tokimeki/attach/#t-code123");
    expect(output).toContain("share QR");
    expect(output).toContain("press Enter to start");
    expect(output).not.toContain("session-token");
  });

  it("mentions a separately shared passcode but never embeds one", async () => {
    const err = collector(true);
    await printShareOutput(
      options({
        stderr: err.stream,
        config: {
          relayUrl: "wss://relay.tokiapi.app",
          shareProvider: "tokiapi",
          passcodeRequired: true,
        },
      }),
    );
    const output = err.text();
    expect(output).toContain("passcode required: share it separately");
    expect(output).not.toContain("abc123");
  });

  it("returns aborted and stops startup when the Enter gate is aborted", async () => {
    const err = collector(true);
    const result = await printShareOutput(
      options({ stderr: err.stream, waitForEnter: async () => "aborted" }),
    );
    expect(result).toBe("aborted");
    expect(err.text()).toContain("share web");
  });

  it("prints no page line when the provider returned only a web URL", async () => {
    const err = collector(true);
    await printShareOutput(
      options({
        stderr: err.stream,
        artifact: { webUrl: "https://tokiapi.app/#t-legacy", attachPageUrl: null },
      }),
    );
    expect(err.text()).toContain("share web: https://tokiapi.app/#t-legacy");
    expect(err.text()).not.toContain("share page:");
  });

  it("is silent for daemon and non-TTY hosts", async () => {
    const daemon = collector(true);
    const daemonWait = vi.fn(async () => "entered" as const);
    expect(
      await printShareOutput(
        options({ mode: "daemon", stderr: daemon.stream, waitForEnter: daemonWait }),
      ),
    ).toBe("disabled");
    expect(daemon.text()).toBe("");
    expect(daemonWait).not.toHaveBeenCalled();

    const pipe = collector(false);
    const pipeWait = vi.fn(async () => "entered" as const);
    expect(await printShareOutput(options({ stderr: pipe.stream, waitForEnter: pipeWait }))).toBe(
      "disabled",
    );
    expect(pipe.text()).toBe("");
    expect(pipeWait).not.toHaveBeenCalled();
  });

  it("prints the self-hosted onboarding URL without QR or Enter", async () => {
    const err = collector(true);
    const waitForEnterMock = vi.fn(async () => "entered" as const);
    const result = await printShareOutput(
      options({
        stderr: err.stream,
        artifact: null,
        waitForEnter: waitForEnterMock,
        config: {
          relayUrl: "wss://relay.example.com/base",
          shareProvider: "none",
          passcodeRequired: false,
        },
      }),
    );
    expect(result).toBe("ok");
    expect(err.text()).toContain("self-hosted onboarding: https://relay.example.com/base/");
    expect(err.text()).toContain("attach there");
    expect(err.text()).not.toContain("share QR");
    expect(waitForEnterMock).not.toHaveBeenCalled();
  });

  it("warns and skips when a TokiAPI share artifact is missing", async () => {
    const err = collector(true);
    const result = await printShareOutput(options({ stderr: err.stream, artifact: null }));
    expect(result).toBe("skipped");
    expect(err.text()).toContain("share URL unavailable");
    expect(err.text()).not.toContain("share QR");
  });
});

describe("F12 share page layout", () => {
  const qrBlocks = /[▀▄█]/;
  const pageArtifact = {
    webUrl: "https://tokiapi.app/#t-code123",
    attachPageUrl: "https://tokiapi.app/tokimeki/attach/#t-code123",
  };

  function renderedRows(lines: readonly string[], width: number): number {
    return lines.reduce((total, line) => total + Math.max(1, Math.ceil(line.length / width)), 0);
  }

  it("lays out title, URLs, QR and footer for an 80x24 terminal", () => {
    const lines = formatSharePageLines({
      artifact: pageArtifact,
      passcodeRequired: false,
      innerWidth: 76,
      maxRows: 22,
    });
    expect(lines[0]).toBe("TOKIMEKI SHARE");
    expect(lines).toContain(`web: ${pageArtifact.webUrl}`);
    expect(lines).toContain(`page: ${pageArtifact.attachPageUrl}`);
    expect(lines.at(-1)).toBe("q/Esc back");
    expect(renderedRows(lines, 76)).toBe(22);
    // The QR block is emitted contiguously and byte-for-byte intact.
    expect(lines.join("\n")).toContain(renderShareQr(pageArtifact.webUrl));
  });

  it("drops optional URL rows before truncating the QR on a short terminal", () => {
    const qrLines = renderShareQr(pageArtifact.webUrl).split("\n");
    const lines = formatSharePageLines({
      artifact: pageArtifact,
      passcodeRequired: false,
      innerWidth: 76,
      maxRows: qrLines.length + 1,
    });
    expect(lines).toEqual([...qrLines, "q/Esc back"]);
  });

  it("keeps the QR intact in a 40-column terminal for a short URL", () => {
    const lines = formatSharePageLines({
      artifact: pageArtifact,
      passcodeRequired: false,
      innerWidth: 36,
      maxRows: 22,
    });
    expect(renderedRows(lines, 36)).toBeLessThanOrEqual(22);
    expect(lines.join("\n")).toContain(renderShareQr(pageArtifact.webUrl));
    const qrWidth = Math.max(
      ...renderShareQr(pageArtifact.webUrl)
        .split("\n")
        .map((line) => line.length),
    );
    expect(qrWidth).toBeLessThanOrEqual(36);
  });

  it("shows the minimum column hint instead of a broken QR for a long URL", () => {
    const artifact = {
      webUrl: `https://relay.example.com/attach/${"x".repeat(60)}`,
      attachPageUrl: null,
    };
    const qrWidth = Math.max(
      ...renderShareQr(artifact.webUrl)
        .split("\n")
        .map((line) => line.length),
    );
    expect(qrWidth).toBeGreaterThan(36);
    const lines = formatSharePageLines({
      artifact,
      passcodeRequired: false,
      innerWidth: 36,
      maxRows: 22,
    });
    expect(lines).toContain("TOKIMEKI SHARE");
    expect(lines).toContain(`terminal too narrow for QR: need at least ${qrWidth + 4} cols`);
    expect(lines).toContain(`web: ${artifact.webUrl}`);
    expect(lines.at(-1)).toBe("q/Esc back");
    expect(lines.join("\n")).not.toMatch(qrBlocks);
    expect(lines.join("\n")).not.toContain("page:");
  });

  it("shows the minimum row hint instead of a truncated QR", () => {
    const qrRows = renderShareQr(pageArtifact.webUrl).split("\n").length;
    const lines = formatSharePageLines({
      artifact: pageArtifact,
      passcodeRequired: false,
      innerWidth: 76,
      maxRows: qrRows,
    });
    expect(lines).toContain("TOKIMEKI SHARE");
    expect(lines).toContain(`terminal too short for QR: need at least ${qrRows + 1} rows`);
    expect(lines).toContain(`web: ${pageArtifact.webUrl}`);
    expect(lines.at(-1)).toBe("q/Esc back");
    expect(lines.join("\n")).not.toMatch(qrBlocks);
  });

  it("notes a separately shared passcode without printing a value", () => {
    const lines = formatSharePageLines({
      artifact: pageArtifact,
      passcodeRequired: true,
      innerWidth: 76,
      maxRows: 22,
    });
    const text = lines.join("\n");
    expect(text).toContain("q/Esc back · passcode shared separately");
    expect(text).not.toContain("passcode:");
    expect(lines.join("\n")).toContain(renderShareQr(pageArtifact.webUrl));
  });

  it("omits the attach page line when the provider returned only a web URL", () => {
    const lines = formatSharePageLines({
      artifact: { webUrl: "https://tokiapi.app/#t-legacy", attachPageUrl: null },
      passcodeRequired: false,
      innerWidth: 76,
      maxRows: 22,
    });
    expect(lines.join("\n")).not.toContain("page:");
    expect(lines.join("\n")).toContain("web: https://tokiapi.app/#t-legacy");
  });

  it("clamps a degenerate layout context instead of throwing", () => {
    const lines = formatSharePageLines({
      artifact: pageArtifact,
      passcodeRequired: false,
      innerWidth: 0,
      maxRows: 0,
    });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toMatch(qrBlocks);
  });
});

describe("waitForEnter", () => {
  it("resolves entered on a newline and cleans up listeners", async () => {
    const stdin = ttyInput() as unknown as PassThrough;
    const pending = waitForEnter(stdin as unknown as NodeJS.ReadStream);
    stdin.write("x");
    stdin.write("\n");
    await expect(pending).resolves.toBe("entered");
    expect(stdin.listenerCount("data")).toBe(0);
    stdin.destroy();
  });

  it("resolves aborted on EOF", async () => {
    const stdin = ttyInput() as unknown as PassThrough;
    const pending = waitForEnter(stdin as unknown as NodeJS.ReadStream);
    stdin.end();
    await expect(pending).resolves.toBe("aborted");
  });
});
