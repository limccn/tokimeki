/**
 * Opt-in host share QR.
 *
 * The QR (and the explicit `share URL:` stderr line) is a capability-secret
 * display. It is written directly to stderr because the user opted in with
 * `--qr`/`--show-qr`/`TOKIMEKI_QR=1`; it never goes to stdout, daemon events,
 * files, the logger, or the viewport log ring.
 */

import { renderUnicodeCompact } from "uqr";

import { formatViewerConfigJson, type ViewerConfigSource } from "../client-info.js";

export interface ShareQrInput {
  readonly config: ViewerConfigSource;
  readonly inviteUrl: string | null;
}

export interface PrintShareQrOptions extends ShareQrInput {
  readonly enabled: boolean;
  readonly mode: "interactive" | "daemon";
  readonly passcodeRequired: boolean;
  readonly stdin: NodeJS.ReadStream;
  readonly stderr: NodeJS.WriteStream;
  /** Test seam for the Enter gate. */
  readonly waitForEnter?: (stdin: NodeJS.ReadStream) => Promise<"entered" | "aborted">;
}

export type ShareQrResult = "disabled" | "ok" | "aborted" | "skipped";

/** The invite URL wins; otherwise share the viewer config JSON. */
export function selectShareQrPayload(input: ShareQrInput): string {
  return input.inviteUrl ?? formatViewerConfigJson(input.config);
}

/** Compact half-block Unicode QR with medium error correction. */
export function renderShareQr(payload: string): string {
  return renderUnicodeCompact(payload, { ecc: "M", border: 2 });
}

export function formatShareUrlLine(inviteUrl: string | null): string | null {
  return inviteUrl === null ? null : `[tokimeki] share URL: ${inviteUrl}`;
}

export interface ShareQrLinesInput extends ShareQrInput {
  readonly passcodeRequired: boolean;
}

/** Warning + payload label + QR body + separate-passcode note. */
export function formatShareQrLines(input: ShareQrLinesInput): string[] {
  const payloadLabel = input.inviteUrl === null ? "viewer config JSON" : "invite URL";
  const lines = [
    "[tokimeki] share QR (capability secret; share only with the intended viewer)",
    `[tokimeki] payload: ${payloadLabel}`,
    ...renderShareQr(selectShareQrPayload(input)).split("\n"),
  ];
  if (input.passcodeRequired) {
    lines.push("[tokimeki] passcode required: share it separately");
  }
  return lines;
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
 * Print the share URL line (when an invite exists) and the QR when the output
 * is an interactive TTY. Returns `aborted` when the Enter gate sees EOF.
 */
export async function printShareQr(options: PrintShareQrOptions): Promise<ShareQrResult> {
  if (!options.enabled) return "disabled";

  const urlLine = formatShareUrlLine(options.inviteUrl);
  if (urlLine !== null) writeLine(options.stderr, urlLine);

  if (options.mode === "daemon" || options.stderr.isTTY !== true) {
    writeLine(options.stderr, "[tokimeki] warning: share QR needs an interactive TTY; QR skipped");
    return options.inviteUrl === null ? "skipped" : "ok";
  }

  for (const line of formatShareQrLines({
    config: options.config,
    inviteUrl: options.inviteUrl,
    passcodeRequired: options.passcodeRequired,
  })) {
    writeLine(options.stderr, line);
  }

  if (options.stdin.isTTY === true) {
    writeLine(options.stderr, "[tokimeki] scan the QR, then press Enter to start the session");
    const result = await (options.waitForEnter ?? waitForEnter)(options.stdin);
    if (result === "aborted") return "aborted";
  }
  return "ok";
}
