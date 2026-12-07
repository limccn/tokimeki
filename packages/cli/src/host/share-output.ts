/**
 * Interactive host share output.
 *
 * In an interactive TTY host, share URLs + QR are the default. The startup
 * output is stderr-only and never goes to stdout, daemon events, or files.
 * Non-TTY/daemon hosts write nothing here. `formatSharePageLines()` is the
 * exception: it renders the same capability secret inside the local F12
 * viewport only (memory, never logs/files/relay/daemon events).
 */

import { renderUnicodeCompact } from "uqr";

export interface ShareArtifact {
  /** TokiAPI web viewer URL; also the QR payload. */
  readonly webUrl: string;
  /** TokiAPI attach page (client-side QR + download). */
  readonly attachPageUrl: string | null;
  readonly expiresAt?: string | null;
}

export interface ShareOutputConfig {
  readonly relayUrl: string;
  readonly shareProvider: "tokiapi" | "none";
  readonly passcodeRequired: boolean;
}

export interface PrintShareOutputOptions {
  readonly mode: "interactive" | "daemon";
  readonly config: ShareOutputConfig;
  readonly artifact: ShareArtifact | null;
  readonly stdin: NodeJS.ReadStream;
  readonly stderr: NodeJS.WriteStream;
  /** Test seam for the Enter gate. */
  readonly waitForEnter?: (stdin: NodeJS.ReadStream) => Promise<"entered" | "aborted">;
}

export type ShareOutputResult = "disabled" | "ok" | "aborted" | "skipped";

/** Compact half-block Unicode QR with medium error correction. */
export function renderShareQr(payload: string): string {
  return renderUnicodeCompact(payload, { ecc: "M", border: 2 });
}

/** Derive the relay's onboarding-site URL from a normalized relay URL. */
export function relayOnboardingUrl(relayUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(relayUrl);
  } catch {
    return null;
  }
  const protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${protocol}//${parsed.host}${path}/`;
}

export function formatShareWebLines(artifact: ShareArtifact): string[] {
  return [
    `[tokimeki] share web: ${artifact.webUrl}`,
    ...(artifact.attachPageUrl === null
      ? []
      : [`[tokimeki] share page: ${artifact.attachPageUrl}`]),
  ];
}

export function formatShareQrLines(artifact: ShareArtifact, passcodeRequired: boolean): string[] {
  const lines = [
    "[tokimeki] share QR (capability secret; share only with the intended viewer)",
    "[tokimeki] payload: web URL",
    ...renderShareQr(artifact.webUrl).split("\n"),
  ];
  if (passcodeRequired) {
    lines.push("[tokimeki] passcode required: share it separately");
  }
  return lines;
}

export interface SharePageLayoutOptions {
  readonly artifact: ShareArtifact;
  readonly passcodeRequired: boolean;
  /** Banner inner text width (`menuInnerWidth(localCols)`). */
  readonly innerWidth: number;
  /** Rows the banner can render (`local.rows - 2`). */
  readonly maxRows: number;
}

const SHARE_PAGE_TITLE = "TOKIMEKI SHARE";
const SHARE_PAGE_FOOTER = "q/Esc back";

/** Mirror the viewport renderer's hard wrapping when budgeting rows. */
function wrappedRowCount(line: string, width: number): number {
  return Math.max(1, Math.ceil(line.length / width));
}

/**
 * F12 share page: capability-secret URLs plus a QR of the web URL, kept in
 * local viewport memory only. Degrades to a text-only hint when the terminal
 * cannot hold the QR without hard-wrapping it.
 */
export function formatSharePageLines(options: SharePageLayoutOptions): string[] {
  const width = Math.max(1, Math.floor(options.innerWidth));
  const maxRows = Math.max(1, Math.floor(options.maxRows));
  const qrLines = renderShareQr(options.artifact.webUrl).split("\n");
  const qrWidth = qrLines.reduce((max, line) => Math.max(max, line.length), 0);
  const footer = options.passcodeRequired
    ? `${SHARE_PAGE_FOOTER} · passcode shared separately`
    : SHARE_PAGE_FOOTER;
  const footerRows = wrappedRowCount(footer, width);
  const webLine = `web: ${options.artifact.webUrl}`;
  const pageLine =
    options.artifact.attachPageUrl === null ? null : `page: ${options.artifact.attachPageUrl}`;
  const hintLines = (hint: string): string[] => [
    SHARE_PAGE_TITLE,
    hint,
    webLine,
    ...(pageLine === null ? [] : [pageLine]),
    footer,
  ];

  if (qrWidth > width) {
    return hintLines(`terminal too narrow for QR: need at least ${qrWidth + 4} cols`);
  }
  if (qrLines.length + footerRows > maxRows) {
    return hintLines(
      `terminal too short for QR: need at least ${qrLines.length + footerRows} rows`,
    );
  }

  // Reserve the QR + footer rows first so the code is never truncated; add
  // the title/URLs/blank separator only while budget remains.
  let budget = maxRows - qrLines.length - footerRows;
  const head: string[] = [];
  if (budget >= 1) {
    head.push(SHARE_PAGE_TITLE);
    budget -= 1;
  }
  const webRows = wrappedRowCount(webLine, width);
  if (budget >= webRows) {
    head.push(webLine);
    budget -= webRows;
  }
  if (pageLine !== null) {
    const pageRows = wrappedRowCount(pageLine, width);
    if (budget >= pageRows) {
      head.push(pageLine);
      budget -= pageRows;
    }
  }
  if (budget >= 1) head.push("");
  return [...head, ...qrLines, footer];
}

function writeLine(stream: NodeJS.WriteStream, line: string): void {
  try {
    stream.write(`${line}\n`);
  } catch {
    // stderr may be gone during shutdown
  }
}

/**
 * Wait for Enter/Return. Resolves `aborted` on EOF/close/error.
 * Raw mode is not enabled here; the caller has not entered the alternate
 * screen yet.
 */
export async function waitForEnter(stdin: NodeJS.ReadStream): Promise<"entered" | "aborted"> {
  return await new Promise<"entered" | "aborted">((resolve) => {
    let settled = false;
    const finish = (result: "entered" | "aborted"): void => {
      if (settled) return;
      settled = true;
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onAbort);
      stdin.removeListener("close", onAbort);
      stdin.removeListener("error", onAbort);
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (text.includes("\n") || text.includes("\r")) finish("entered");
    };
    const onAbort = (): void => finish("aborted");
    stdin.on("data", onData);
    stdin.once("end", onAbort);
    stdin.once("close", onAbort);
    stdin.once("error", onAbort);
    if (typeof stdin.resume === "function") stdin.resume();
  });
}

/**
 * Print share output for an interactive TTY host. Non-TTY/daemon hosts are
 * silent. Returns `aborted` when the Enter gate sees EOF.
 */
export async function printShareOutput(
  options: PrintShareOutputOptions,
): Promise<ShareOutputResult> {
  if (options.mode !== "interactive" || options.stderr.isTTY !== true) {
    return "disabled";
  }

  if (options.artifact !== null) {
    for (const line of formatShareWebLines(options.artifact)) {
      writeLine(options.stderr, line);
    }
    for (const line of formatShareQrLines(options.artifact, options.config.passcodeRequired)) {
      writeLine(options.stderr, line);
    }
    if (options.stdin.isTTY === true) {
      writeLine(options.stderr, "[tokimeki] scan the QR, then press Enter to start the session");
      const result = await (options.waitForEnter ?? waitForEnter)(options.stdin);
      if (result === "aborted") return "aborted";
    }
    return "ok";
  }

  if (options.config.shareProvider === "none") {
    const onboarding = relayOnboardingUrl(options.config.relayUrl);
    if (onboarding !== null) {
      writeLine(options.stderr, `[tokimeki] self-hosted onboarding: ${onboarding}`);
      writeLine(
        options.stderr,
        "[tokimeki] attach there with the session name/token shown by the host banner or F12",
      );
    }
    return "ok";
  }

  writeLine(
    options.stderr,
    "[tokimeki] share URL unavailable; the host will continue without QR/share output",
  );
  return "skipped";
}
