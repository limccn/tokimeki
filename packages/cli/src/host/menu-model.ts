/**
 * Pure F12 connection-menu model for the host.
 *
 * Kept free of session state so the artifact/no-artifact layouts can be
 * unit-tested; `HostSession` supplies the live values. The share URL is a
 * capability secret and only ever lives in the local viewport overlay.
 */

import type { ResizePolicy } from "@limccn/tokimeki-protocol";

import type { LogLevel } from "../logger.js";
import type { MenuItem, MenuModel } from "../terminal/viewport/menu.js";
import type { ViewportRelayState, ViewportTransport } from "../terminal/viewport/renderer.js";
import type { TerminalSize } from "./resize-policy.js";
import type { ShareArtifact } from "./share-output.js";

export interface HostMenuModelInput {
  readonly relayUrl: string;
  readonly namespace: string | null;
  readonly session: string;
  readonly sessionToken: string;
  readonly revealToken: boolean;
  readonly viewers: number;
  readonly listeners: number;
  readonly transport: ViewportTransport;
  readonly relayState: ViewportRelayState;
  readonly window: TerminalSize;
  /** `fixed` for fixed-geometry hosts, otherwise the configured policy. */
  readonly windowPolicy: ResizePolicy | "fixed";
  readonly shareArtifact: ShareArtifact | null;
  readonly logLevel: LogLevel;
  readonly logViewRows: number;
}

/** Mask a secret for the local menu unless the user explicitly reveals it. */
export function maskSecretToken(value: string): string {
  if (value.length <= 8) return "*".repeat(Math.max(4, value.length));
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function buildHostMenuModel(input: HostMenuModelInput): MenuModel {
  const token = input.revealToken ? input.sessionToken : maskSecretToken(input.sessionToken);
  const lines = [
    `relay: ${input.relayUrl}`,
    ...(input.namespace === null ? [] : [`namespace: ${input.namespace}`]),
    `session: ${input.session}`,
    `session token (viewer capability): ${token}`,
    `viewers: ${input.viewers}   listeners: ${input.listeners}`,
    `transport: ${input.transport}   relay: ${input.relayState}`,
    `window: ${input.window.cols}x${input.window.rows} (${input.windowPolicy})`,
    ...(input.shareArtifact === null ? [] : [`share URL: ${input.shareArtifact.webUrl}`]),
  ];
  const items: MenuItem[] = [
    { id: "status", label: "Refresh status" },
    { id: "show-token", label: "Show/hide session token" },
    { id: "copy-config", label: "Copy viewer config (OSC 52)" },
    ...(input.shareArtifact === null
      ? []
      : [
          { id: "copy-invite", label: "Copy share web URL (OSC 52)" },
          { id: "share-qr", label: "Show share QR / URL" },
        ]),
    ...(input.logLevel === "debug" && input.logViewRows > 0
      ? [{ id: "debug-log", label: "Debug log" }]
      : []),
    { id: "resize", label: "Resize hosted window" },
  ];
  return { title: "TOKIMEKI CONNECTION", lines, items };
}
