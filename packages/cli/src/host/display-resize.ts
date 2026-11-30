/**
 * Fixed-grid live-resize gate (v1.8; v1.9 client eviction).
 *
 * Applying a new PTY size to a fixed window requires the relay to store the
 * new grid (`display-size`). Clients that advertised `capabilities.display.
 * resize = 1` either rebuild their local mirror in place from that message or
 * render no fixed viewport and ignore it. Clients that did not are retired by
 * the relay with close code 4000 and re-attach with the new grid already in
 * `welcome`, so a connected legacy client no longer blocks the resize. Only the
 * local window mode and the relay's capability decide whether the resize may
 * be applied.
 */

export type DisplayResizeGate =
  | {
      readonly ok: true;
      /** Viewer/listener sockets that accept `display-size` without a reconnect. */
      readonly liveClients: number;
      /** Viewer/listener sockets the relay retires on a changed grid. */
      readonly reconnectingClients: number;
    }
  | { readonly ok: false; readonly reason: string };

export interface DisplayResizeClient {
  readonly clientId: string;
  /** True only when the client advertised `capabilities.display.resize === 1`. */
  readonly supported: boolean;
}

export interface DisplayResizeGateInput {
  readonly fixedGeometryEnabled: boolean;
  /** True while the relay WebSocket is connected and past welcome. */
  readonly relayReady: boolean;
  /** True when the relay welcome advertised `capabilities.display.resize === 1`. */
  readonly relaySupported: boolean;
  /** Every connected viewer and listener (observers/agents are excluded). */
  readonly clients: Iterable<DisplayResizeClient>;
}

export interface DisplayResizeSize {
  readonly cols: number;
  readonly rows: number;
}

export interface DisplayResizeCounts {
  readonly liveClients: number;
  readonly reconnectingClients: number;
}

/** Decide whether a fixed-grid live resize may be applied right now. */
export function resolveDisplayResizeGate(input: DisplayResizeGateInput): DisplayResizeGate {
  if (!input.fixedGeometryEnabled) {
    return { ok: false, reason: "fixed geometry is disabled" };
  }
  if (!input.relayReady) {
    return { ok: false, reason: "relay connection is not ready" };
  }
  if (!input.relaySupported) {
    return { ok: false, reason: "relay does not support display-size; upgrade the relay" };
  }
  // Counts are best-effort menu feedback: they never decide whether the
  // resize is allowed, because the relay evicts legacy clients itself.
  let liveClients = 0;
  let reconnectingClients = 0;
  for (const client of input.clients) {
    if (client.supported) liveClients += 1;
    else reconnectingClients += 1;
  }
  return { ok: true, liveClients, reconnectingClients };
}

/** In-page result after a fixed resize was applied. */
export function formatDisplayResizeApplied(
  size: DisplayResizeSize,
  counts: DisplayResizeCounts,
): string {
  return (
    `applied ${size.cols}x${size.rows} · ` +
    `${counts.liveClients} live · ${counts.reconnectingClients} reconnecting`
  );
}

/** In-page result when the requested grid already matches the PTY. */
export function formatDisplayResizeCurrent(size: DisplayResizeSize): string {
  return `applied ${size.cols}x${size.rows} · already current`;
}

/** In-page result while the resize waits for the in-flight snapshot pass. */
export function formatDisplayResizePending(size: DisplayResizeSize): string {
  return `pending ${size.cols}x${size.rows} · waiting for the current snapshot`;
}
