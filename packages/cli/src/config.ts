/**
 * Environment-driven configuration for the tokimeki CLI.
 *
 * Every runtime knob is an environment variable; only `--help`/`--version`
 * style flags are accepted on the command line. Secrets are never part of a
 * URL or a log line: they travel in WebSocket headers only.
 */

import { randomBytes } from "node:crypto";
import { hostname as defaultHostname } from "node:os";
import {
  isTerminalSizeWithinLimits,
  isValidSessionId,
  MAX_SESSION_ID_LENGTH,
  MAX_TERMINAL_DIMENSION,
  MIN_TUNNEL_SECRET_BYTES,
  RESIZE_POLICIES,
  type ResizePolicy,
  type TunnelKeyMode,
} from "@limccn/tokimeki-protocol";
import { ConfigEnvelopeError, parseConfigEnvelope } from "./config-envelope.js";
import { INVITE_KEYS, type InviteKey } from "./invite.js";
import { isLogLevel, LOG_LEVELS, type LogLevel } from "./logger.js";
import { PASSCODE_PATTERN } from "./passcode.js";
import { parseTuiCommandList, WINDOW_MODES, type WindowMode } from "./window-policy.js";

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export type P2PMode = "auto" | "off";
export type IceTransportPolicy = "all" | "relay";
export type PiTuiMode = "fullscreen" | "regular";
/** TUN profile switch (`TOKIMEKI_TUNNEL`). F1 is opt-in. */
export type TunnelMode = "off" | "auto";
/** Local parity sender policy (`TOKIMEKI_TUNNEL_FEC`). */
export type TunnelFecMode = "off" | "xor";
/**
 * Host credential source: the single-owner fallback credential
 * (`TOKIMEKI_MASTER_TOKEN`) or an opaque host token (`TOKIMEKI_TOKEN`, which
 * may be a TokiAPI Host JWT or a static namespace token — the CLI never
 * parses it). `token` only works for `<namespace>.<slug>` sessions and takes
 * precedence when both are set.
 */
export type HostAuthMode = "token" | "master";

/** Namespace names match the relay's `^[a-z0-9][a-z0-9_-]{0,31}$` rule. */
export const HOST_NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

export interface CommonConfig {
  /** Normalized relay base URL (`ws://` or `wss://`, no trailing slash). */
  readonly relayUrl: string;
  /** Fully normalized WebSocket URL including `/ws/<session>`. */
  readonly websocketUrl: string;
  readonly session: string;
  readonly heartbeatSeconds: number;
  readonly p2p: P2PMode;
  readonly iceTransportPolicy: IceTransportPolicy;
  /** Opt-in v1.1 TUN profile; default off. P2P-only. */
  readonly tunnel: TunnelMode;
  /** Local parity sender policy; `off` never sends FEC records. */
  readonly tunnelFec: TunnelFecMode;
  readonly tunnelKeyMode: TunnelKeyMode;
  /** Shared secret for relay-blind mode; null derives from the session token. */
  readonly tunnelSecret: string | null;
  /** Optional per-session passcode (v1.2-D); null when not configured. */
  readonly passcode: string | null;
  readonly logLevel: LogLevel;
  /** Global TUI window switch (`TOKIMEKI_WINDOW`). */
  readonly windowMode: WindowMode;
  /** One-line warnings (for example, recognized-but-unimplemented v1.1 vars). */
  readonly warnings: readonly string[];
  /** Known secret values; the logger redacts every occurrence of these. */
  readonly secrets: readonly string[];
}

export interface HostConfig extends CommonConfig {
  readonly role: "host";
  /** Which credential authenticated this host at the relay. */
  readonly authMode: HostAuthMode;
  /**
   * Value sent as `X-Tokimeki-Token`: the opaque host token in token mode,
   * otherwise the single-owner fallback credential. Never logged.
   */
  readonly hostToken: string;
  /** Opaque host token (`TOKIMEKI_TOKEN`); a Host JWT or namespace token. */
  readonly token: string | null;
  readonly masterToken: string | null;
  /** Namespace name from `TOKIMEKI_NAMESPACE` (token mode only). */
  readonly namespace: string | null;
  readonly sessionToken: string;
  readonly sessionTokenGenerated: boolean;
  readonly term: string;
  readonly colorterm: string;
  readonly resizePolicy: ResizePolicy;
  readonly ptySize: TerminalSize | null;
  /** Fixed logical window when `TOKIMEKI_PTY_SIZE` is not set. */
  readonly windowSize: TerminalSize;
  /** Commands that opt into the fixed TUI window when `windowMode=tui`. */
  readonly windowTuiCommands: ReadonlySet<string>;
  /** Debug log-ring capacity (F12 banner debug log page); 0 disables. */
  readonly logViewRows: number;
  /** TokiAPI share eligibility from stored credential metadata. */
  readonly shareProvider: "tokiapi" | "none";
  /** TokiAPI origin for share API calls; null for self-hosted/static. */
  readonly tokiapiOrigin: string | null;
  /** Local key that opens the connection menu. */
  readonly inviteKey: InviteKey;
  readonly scrollbackLines: number;
  readonly snapshotMaxBytes: number;
  readonly listenerSnapshotMs: number;
  /**
   * Minimum drain rate (bytes/s) on a ready P2P/TUN link; 0 disables the v1.7
   * slow-path fallback.
   */
  readonly p2pDrainBytesPerSec: number;
  /**
   * Process-wide send pace (bytes/s) for snapshots and OUTPUT frames above the
   * small-output budget; 0 disables the v1.7 pacer.
   */
  readonly sendPaceBytesPerSec: number;
  readonly piTuiMode: PiTuiMode;
  readonly claudeBg: boolean;
  /** Opt-in remote child-shell spawning (`TOKIMEKI_ALLOW_SPAWN=1`); default false. */
  readonly allowSpawn: boolean;
  /** Maximum concurrent spawned child shells (`TOKIMEKI_MAX_SPAWN_CHILDREN`, 1..8). */
  readonly maxSpawnChildren: number;
}

export interface AttachConfig extends CommonConfig {
  /** `listener` is the v1.1 read-only snapshot-only mode (`attach --listen`). */
  readonly role: "viewer" | "listener";
  readonly sessionToken: string;
  /** Local key that opens the connection menu. */
  readonly inviteKey: InviteKey;
  /** Debug log-ring capacity (F12 banner debug log page); 0 disables. */
  readonly logViewRows: number;
}

export interface DoctorConfig {
  readonly relayUrl: string | null;
  readonly session: string | null;
  /** Path of the config file when it was loaded, else null. */
  readonly configFilePath: string | null;
  /** Opaque host token (`TOKIMEKI_TOKEN`); a Host JWT or namespace token. */
  readonly hasToken: boolean;
  /** Host token value, used only for the `/auth/whoami` probe; never printed. */
  readonly token: string | null;
  /** Single-owner fallback credential; also used for the whoami probe. */
  readonly masterToken: string | null;
  readonly namespace: string | null;
  /** Host credential source, or null when no host token is configured. */
  readonly authMode: HostAuthMode | null;
  readonly hasSessionToken: boolean;
  /** True when a valid `TOKIMEKI_PASSCODE` is configured (value never printed). */
  readonly hasPasscode: boolean;
  readonly warnings: readonly string[];
  readonly secrets: readonly string[];
}

export interface HostConfigInputs {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly hostname?: string;
  /** Metadata from the config-v1 credential store (no token values). */
  readonly storedCredential?: {
    readonly shareProvider?: "tokiapi" | "none";
    readonly tokiapiOrigin?: string | null;
  };
}

const V11_ENV_VARS = [
  "TOKIMEKI_TUNNEL_WINDOW",
  "TOKIMEKI_TUNNEL_MTU",
  "TOKIMEKI_VIEW_MODE",
  "TOKIMEKI_ROUTE_POLICY",
  "TOKIMEKI_LAN_DISCOVERY",
  "TOKIMEKI_LAN_FANOUT",
] as const;

export const DEFAULT_HEARTBEAT_SECONDS = 25;
export const DEFAULT_SCROLLBACK_LINES = 1000;
export const MIN_SCROLLBACK_LINES = 500;
export const MAX_SCROLLBACK_LINES = 2000;
export const DEFAULT_SNAPSHOT_MAX_BYTES = 262_144;
export const DEFAULT_LISTENER_SNAPSHOT_MS = 1000;
export const MIN_LISTENER_SNAPSHOT_MS = 250;
export const MAX_LISTENER_SNAPSHOT_MS = 60_000;
export const DEFAULT_TERM = "xterm-256color";
export const DEFAULT_COLORTERM = "truecolor";
export const DEFAULT_WINDOW_SIZE: TerminalSize = { cols: 120, rows: 40 };
export const DEFAULT_LOG_VIEW_ROWS = 200;
export const MAX_LOG_VIEW_ROWS = 2000;
/** @deprecated Use TOKIMEKI_LOG_VIEW_ROWS; kept as a compatibility fallback. */
export const DEFAULT_LOG_PANEL_ROWS = 8;
export const MAX_LOG_PANEL_ROWS = 200;
export const DEFAULT_MAX_SPAWN_CHILDREN = 4;
export const MIN_SPAWN_CHILDREN = 1;
export const MAX_SPAWN_CHILDREN_LIMIT = 8;

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value.length === 0) {
    throw new ConfigError(`${name} is required`);
  }
  return value;
}

/**
 * Merge a JSON config envelope underneath the explicit process environment.
 *
 * Empty environment strings are treated as unset so a `.env` placeholder such
 * as `TOKIMEKI_SESSION_TOKEN=` does not erase a config-provided value.
 */
function applyConfigEnvelope(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const raw = env.TOKIMEKI_CONFIG;
  if (raw === undefined || raw.trim() === "") return env;
  let mapped: Record<string, string>;
  try {
    mapped = parseConfigEnvelope(raw);
  } catch (error) {
    const message =
      error instanceof ConfigEnvelopeError ? error.message : "TOKIMEKI_CONFIG is invalid";
    throw new ConfigError(message);
  }
  const merged: NodeJS.ProcessEnv = { ...mapped };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (value === "" && key !== "TOKIMEKI_CONFIG") continue;
    merged[key] = value;
  }
  return merged;
}

function optionalEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

function parseInteger(
  name: string,
  raw: string,
  options: { min?: number; max?: number } = {},
): number {
  if (!/^[+-]?\d+$/.test(raw.trim())) {
    throw new ConfigError(`${name} must be an integer (received ${JSON.stringify(raw)})`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (options.min !== undefined && value < options.min) {
    throw new ConfigError(`${name} must be at least ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new ConfigError(`${name} must be at most ${options.max}`);
  }
  return value;
}

function parseEnum<T extends string>(
  name: string,
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if ((allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  throw new ConfigError(
    `${name} must be one of ${allowed.join(", ")} (received ${JSON.stringify(raw)})`,
  );
}

export function parseBooleanish(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off", ""].includes(normalized)) return false;
  throw new ConfigError(`${name} must be a boolean-like value (1/0/true/false)`);
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Normalize a relay URL to a WebSocket base URL.
 *
 * `https://` becomes `wss://`, `http://` becomes `ws://`, trailing slashes are
 * stripped, and query strings/hashes are rejected because credentials must
 * never be placed in a URL. Plaintext ws/http is loopback-only; credentials
 * must not cross a non-loopback network without TLS.
 */
export function normalizeRelayBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError("TOKIMEKI_RELAY_URL is not a valid URL");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConfigError(
      "TOKIMEKI_RELAY_URL must not contain credentials; use environment tokens instead",
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new ConfigError(
      "TOKIMEKI_RELAY_URL must not contain a query string or fragment; tokens belong in headers",
    );
  }
  let protocol: string;
  switch (parsed.protocol) {
    case "wss:":
    case "https:":
      protocol = "wss:";
      break;
    case "ws:":
    case "http:":
      protocol = "ws:";
      break;
    default:
      throw new ConfigError(
        `TOKIMEKI_RELAY_URL must use http(s):// or ws(s):// (received ${parsed.protocol})`,
      );
  }
  if (protocol === "ws:" && !isLoopbackHostname(parsed.hostname)) {
    throw new ConfigError("TOKIMEKI_RELAY_URL must use wss:// (ws:// is loopback-only)");
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${protocol}//${parsed.host}${pathname}`;
}

/** Convert a relay base URL into an HTTP(S) endpoint below its path prefix. */
function relayHttpEndpoint(baseUrl: string, endpoint: string): string {
  const parsed = new URL(baseUrl);
  const protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${protocol}//${parsed.host}${pathname}/${endpoint}`;
}

/** Convert a relay base URL into the `/healthz` HTTP(S) endpoint. */
export function relayHealthUrl(baseUrl: string): string {
  return relayHttpEndpoint(baseUrl, "healthz");
}

/** Convert a relay base URL into the authenticated `/auth/whoami` endpoint. */
export function relayWhoamiUrl(baseUrl: string): string {
  return relayHttpEndpoint(baseUrl, "auth/whoami");
}

/** Append `/ws/<session>` and the role hint to a normalized relay base URL. */
export function buildRelayWebSocketUrl(baseUrl: string, session: string): string {
  if (!isValidSessionId(session)) {
    throw new ConfigError("TOKIMEKI_SESSION must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
  }
  // The URL carries only the public session name. The connection role and
  // every credential travel in headers/hello, never in the query string.
  return `${baseUrl}/ws/${session}`;
}

/** Sanitize an arbitrary string into a valid session ID. */
export function sanitizeSessionId(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : "session";
}

/** True when `session` is exactly `<namespace>.<slug>` with a non-empty slug. */
export function isNamespaceScopedSession(session: string, namespace: string): boolean {
  const prefix = `${namespace}.`;
  return session.startsWith(prefix) && session.length > prefix.length;
}

/**
 * Resolve the host session id.
 *
 * Namespace hosts must use `<namespace>.<slug>` so the relay can enforce
 * isolation; when `TOKIMEKI_SESSION` is omitted the slug is derived from the
 * hostname and cwd. Root/master hosts keep the pre-namespace behavior.
 */
function resolveHostSession(
  explicit: string | undefined,
  namespace: string | null,
  defaults: { readonly hostname: string; readonly cwd: string },
  warnings: string[],
): string {
  if (explicit !== undefined) {
    if (!isValidSessionId(explicit)) {
      throw new ConfigError("TOKIMEKI_SESSION must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
    }
    if (namespace !== null && !isNamespaceScopedSession(explicit, namespace)) {
      throw new ConfigError(
        `TOKIMEKI_SESSION must start with "${namespace}." when TOKIMEKI_TOKEN is set`,
      );
    }
    return explicit;
  }
  const slug = sanitizeSessionId(`${defaults.hostname}-${defaults.cwd}`);
  if (namespace === null) {
    return slug;
  }
  const prefix = `${namespace}.`;
  const budget = Math.max(1, MAX_SESSION_ID_LENGTH - prefix.length);
  let trimmed = slug.slice(0, budget);
  // A dot at the end is legal but a trailing cut is confusing; trim it.
  trimmed = trimmed.replace(/\.+$/, "") || "session";
  if (trimmed.length < slug.length) {
    warnings.push(
      `the auto-generated session id was truncated to fit the ${MAX_SESSION_ID_LENGTH}-character limit with namespace "${namespace}"; set TOKIMEKI_SESSION to choose it explicitly`,
    );
  }
  return `${prefix}${trimmed.slice(0, budget)}`;
}

/** Recognize v1.1-only variables and describe them without printing values. */
export function collectV11Warnings(env: NodeJS.ProcessEnv): string[] {
  const present = V11_ENV_VARS.filter((name) => optionalEnv(env, name) !== undefined);
  if (present.length === 0) return [];
  return [`v1.1 options are not implemented in this release; ignoring ${present.join(", ")}`];
}

function parseHeartbeat(env: NodeJS.ProcessEnv): number {
  const raw = optionalEnv(env, "TOKIMEKI_HEARTBEAT_SECONDS");
  if (raw === undefined) return DEFAULT_HEARTBEAT_SECONDS;
  return parseInteger("TOKIMEKI_HEARTBEAT_SECONDS", raw, { min: 0, max: 3600 });
}

function parseScrollback(env: NodeJS.ProcessEnv): number {
  const raw = optionalEnv(env, "TOKIMEKI_SCROLLBACK_LINES");
  if (raw === undefined) return DEFAULT_SCROLLBACK_LINES;
  const value = parseInteger("TOKIMEKI_SCROLLBACK_LINES", raw, { min: 1 });
  return Math.min(MAX_SCROLLBACK_LINES, Math.max(MIN_SCROLLBACK_LINES, value));
}

function parseSnapshotMax(env: NodeJS.ProcessEnv): number {
  const raw = optionalEnv(env, "TOKIMEKI_SNAPSHOT_MAX_BYTES");
  if (raw === undefined) return DEFAULT_SNAPSHOT_MAX_BYTES;
  return parseInteger("TOKIMEKI_SNAPSHOT_MAX_BYTES", raw, { min: 1024, max: 900_000 });
}

/**
 * Listener snapshot interval (`TOKIMEKI_LISTENER_SNAPSHOT_MS`).
 *
 * Out-of-range values are clamped and non-integer values fall back to the
 * default with a warning instead of aborting the host: this timer only affects
 * the optional read-only fan-out and must not block the shared PTY session.
 */
function parseListenerSnapshotMs(env: NodeJS.ProcessEnv, warnings: string[]): number {
  const raw = optionalEnv(env, "TOKIMEKI_LISTENER_SNAPSHOT_MS");
  if (raw === undefined) return DEFAULT_LISTENER_SNAPSHOT_MS;
  if (!/^\d+$/.test(raw.trim())) {
    warnings.push(
      `TOKIMEKI_LISTENER_SNAPSHOT_MS must be an integer; using ${DEFAULT_LISTENER_SNAPSHOT_MS}`,
    );
    return DEFAULT_LISTENER_SNAPSHOT_MS;
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (value < MIN_LISTENER_SNAPSHOT_MS) {
    warnings.push(`TOKIMEKI_LISTENER_SNAPSHOT_MS is below ${MIN_LISTENER_SNAPSHOT_MS}; clamping`);
    return MIN_LISTENER_SNAPSHOT_MS;
  }
  if (value > MAX_LISTENER_SNAPSHOT_MS) {
    warnings.push(`TOKIMEKI_LISTENER_SNAPSHOT_MS is above ${MAX_LISTENER_SNAPSHOT_MS}; clamping`);
    return MAX_LISTENER_SNAPSHOT_MS;
  }
  return value;
}

/**
 * Optional byte-rate option (`TOKIMEKI_P2P_DRAIN_BYTES_PER_SEC`,
 * `TOKIMEKI_SEND_PACE_BYTES_PER_SEC`).
 *
 * Unset/0 disables the feature. Invalid values warn and disable instead of
 * aborting the host: both mechanisms are opt-in traffic policy and must never
 * prevent a session from starting.
 */
function parseOptionalByteRate(name: string, env: NodeJS.ProcessEnv, warnings: string[]): number {
  const raw = optionalEnv(env, name);
  if (raw === undefined) return 0;
  if (!/^\d+$/.test(raw.trim())) {
    warnings.push(`${name} must be a non-negative integer; the option is disabled`);
    return 0;
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value)) {
    warnings.push(`${name} is out of range; the option is disabled`);
    return 0;
  }
  return value;
}

function parseTerminalSize(name: string, raw: string): TerminalSize {
  const match = /^(\d+)\s*[xX]\s*(\d+)$/.exec(raw.trim());
  if (match === null) {
    throw new ConfigError(`${name} must use the <cols>x<rows> form`);
  }
  const cols = Number.parseInt(match[1] ?? "", 10);
  const rows = Number.parseInt(match[2] ?? "", 10);
  if (cols < 1 || rows < 1 || cols > MAX_TERMINAL_DIMENSION || rows > MAX_TERMINAL_DIMENSION) {
    throw new ConfigError(
      `${name} must be between 1x1 and ${MAX_TERMINAL_DIMENSION}x${MAX_TERMINAL_DIMENSION}`,
    );
  }
  if (!isTerminalSizeWithinLimits(cols, rows)) {
    throw new ConfigError(`${name} exceeds the terminal cell limit`);
  }
  return { cols, rows };
}

function parsePtySize(env: NodeJS.ProcessEnv): TerminalSize | null {
  const raw = optionalEnv(env, "TOKIMEKI_PTY_SIZE");
  if (raw === undefined) return null;
  return parseTerminalSize("TOKIMEKI_PTY_SIZE", raw);
}

function parseWindowSize(env: NodeJS.ProcessEnv): TerminalSize {
  const raw = optionalEnv(env, "TOKIMEKI_WINDOW_SIZE");
  if (raw === undefined) {
    return { cols: DEFAULT_WINDOW_SIZE.cols, rows: DEFAULT_WINDOW_SIZE.rows };
  }
  return parseTerminalSize("TOKIMEKI_WINDOW_SIZE", raw);
}

function parseWindowMode(env: NodeJS.ProcessEnv): WindowMode {
  return parseEnum("TOKIMEKI_WINDOW", optionalEnv(env, "TOKIMEKI_WINDOW"), WINDOW_MODES, "tui");
}

/**
 * Debug log-ring capacity.
 *
 * `TOKIMEKI_LOG_VIEW_ROWS` is the v1.4 key (default 200, max 2000, 0 disables);
 * it now caps the F12 banner debug log page. The retired
 * `TOKIMEKI_LOG_PANEL_ROWS` is still parsed as a compatibility fallback when
 * the new key is unset; it no longer affects layout.
 */
function parseLogViewRows(env: NodeJS.ProcessEnv, warnings: string[]): number {
  const viewRaw = optionalEnv(env, "TOKIMEKI_LOG_VIEW_ROWS");
  const panelRaw = optionalEnv(env, "TOKIMEKI_LOG_PANEL_ROWS");
  if (viewRaw !== undefined) {
    if (panelRaw !== undefined) {
      warnings.push(
        "TOKIMEKI_LOG_PANEL_ROWS is deprecated and ignored when TOKIMEKI_LOG_VIEW_ROWS is set",
      );
    }
    return parseInteger("TOKIMEKI_LOG_VIEW_ROWS", viewRaw, { min: 0, max: MAX_LOG_VIEW_ROWS });
  }
  if (panelRaw !== undefined) {
    warnings.push(
      "TOKIMEKI_LOG_PANEL_ROWS is deprecated; using it as the log-view capacity (set TOKIMEKI_LOG_VIEW_ROWS)",
    );
    return parseInteger("TOKIMEKI_LOG_PANEL_ROWS", panelRaw, { min: 0, max: MAX_LOG_PANEL_ROWS });
  }
  return DEFAULT_LOG_VIEW_ROWS;
}

function parseLogLevel(env: NodeJS.ProcessEnv, warnings: string[]): LogLevel {
  const raw = optionalEnv(env, "TOKIMEKI_LOG_LEVEL");
  if (raw === undefined) return "info";
  if (isLogLevel(raw)) return raw;
  warnings.push(`TOKIMEKI_LOG_LEVEL is not one of ${LOG_LEVELS.join(", ")}; using info`);
  return "info";
}

function parseP2P(env: NodeJS.ProcessEnv): P2PMode {
  return parseEnum(
    "TOKIMEKI_P2P",
    optionalEnv(env, "TOKIMEKI_P2P"),
    ["auto", "off"] as const,
    "auto",
  );
}

function parseIcePolicy(env: NodeJS.ProcessEnv): IceTransportPolicy {
  return parseEnum(
    "TOKIMEKI_ICE_TRANSPORT_POLICY",
    optionalEnv(env, "TOKIMEKI_ICE_TRANSPORT_POLICY"),
    ["all", "relay"] as const,
    "all",
  );
}

interface CommonConfigParts {
  readonly relayUrl: string;
  readonly websocketUrl: string;
  readonly session: string;
  readonly heartbeatSeconds: number;
  readonly p2p: P2PMode;
  readonly iceTransportPolicy: IceTransportPolicy;
  readonly tunnel: TunnelMode;
  readonly tunnelFec: TunnelFecMode;
  readonly tunnelKeyMode: TunnelKeyMode;
  readonly tunnelSecret: string | null;
  readonly passcode: string | null;
  readonly logLevel: LogLevel;
  readonly windowMode: WindowMode;
  readonly warnings: string[];
  readonly secrets: string[];
}

function parseTunnelMode(env: NodeJS.ProcessEnv): TunnelMode {
  return parseEnum(
    "TOKIMEKI_TUNNEL",
    optionalEnv(env, "TOKIMEKI_TUNNEL"),
    ["off", "auto"] as const,
    "off",
  );
}

function parseTunnelFec(env: NodeJS.ProcessEnv): TunnelFecMode {
  const raw = optionalEnv(env, "TOKIMEKI_TUNNEL_FEC");
  if (raw === undefined) return "off";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "none" || normalized === "0") return "off";
  if (normalized === "xor") return "xor";
  throw new ConfigError(
    `TOKIMEKI_TUNNEL_FEC must be one of off, xor (received ${JSON.stringify(raw)})`,
  );
}

function parseTunnelSecret(env: NodeJS.ProcessEnv, tunnel: TunnelMode): string | null {
  const raw = optionalEnv(env, "TOKIMEKI_TUNNEL_SECRET");
  if (raw === undefined) return null;
  if (tunnel === "auto" && Buffer.byteLength(raw, "utf8") < MIN_TUNNEL_SECRET_BYTES) {
    throw new ConfigError(
      `TOKIMEKI_TUNNEL_SECRET must be at least ${MIN_TUNNEL_SECRET_BYTES} bytes when TOKIMEKI_TUNNEL=auto`,
    );
  }
  return raw;
}

/** Maximum host token length (header safety; matches the relay JWT cap). */
export const MAX_HOST_TOKEN_LENGTH = 8192;

/**
 * Header builder for host credentials. The relay only accepts host
 * authentication on `X-Tokimeki-Token`; the CLI never sends `Authorization`.
 */
export function buildHostAuthHeaders(hostToken: string): Record<string, string> {
  return { "X-Tokimeki-Token": hostToken };
}

/** Reject a non-empty retired `TOKIMEKI_NAMESPACE_TOKEN` value. */
function rejectRetiredNamespaceToken(env: NodeJS.ProcessEnv): void {
  const value = env.TOKIMEKI_NAMESPACE_TOKEN;
  // An empty value is treated as unset (e.g. a leftover `export ...=`).
  if (typeof value === "string" && value.length > 0) {
    throw new ConfigError("TOKIMEKI_NAMESPACE_TOKEN is retired; rename it to TOKIMEKI_TOKEN");
  }
}

/** Header-safety checks for the opaque host token. */
function validateHostTokenValue(name: string, token: string): void {
  if (token.length > MAX_HOST_TOKEN_LENGTH) {
    throw new ConfigError(`${name} must be at most ${MAX_HOST_TOKEN_LENGTH} characters`);
  }
  if (/\s/.test(token)) {
    throw new ConfigError(`${name} must not contain whitespace or line breaks`);
  }
}

export const MIN_PASSCODE_LENGTH = 6;
export const MAX_PASSCODE_LENGTH = 128;

/** Validate a passcode value from env or an explicit CLI flag. */
export function validatePasscodeValue(name: string, raw: string): string {
  if (raw.length < MIN_PASSCODE_LENGTH || raw.length > MAX_PASSCODE_LENGTH) {
    throw new ConfigError(
      `${name} must be ${MIN_PASSCODE_LENGTH}..${MAX_PASSCODE_LENGTH} characters`,
    );
  }
  if (!PASSCODE_PATTERN.test(raw)) {
    throw new ConfigError(`${name} must use visible ASCII letters/digits and ._~@#*+=:- only`);
  }
  return raw;
}

/**
 * Optional session passcode (v1.2-D). Empty/whitespace means unset; line
 * breaks are rejected because the viewer sends it in a header.
 */
function parsePasscode(env: NodeJS.ProcessEnv): string | null {
  const raw = optionalEnv(env, "TOKIMEKI_PASSCODE");
  if (raw === undefined || raw.trim().length === 0) {
    return null;
  }
  return validatePasscodeValue("TOKIMEKI_PASSCODE", raw);
}

function loadCommon(env: NodeJS.ProcessEnv, session: string): CommonConfigParts {
  const relayUrl = normalizeRelayBaseUrl(requireEnv(env, "TOKIMEKI_RELAY_URL"));
  if (!isValidSessionId(session)) {
    throw new ConfigError("TOKIMEKI_SESSION must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
  }
  const warnings: string[] = [];
  warnings.push(...collectV11Warnings(env));
  const logLevel = parseLogLevel(env, warnings);
  const p2p = parseP2P(env);
  const tunnel = parseTunnelMode(env);
  const tunnelFec = parseTunnelFec(env);
  const tunnelSecret = parseTunnelSecret(env, tunnel);
  const passcode = parsePasscode(env);
  if (tunnel === "auto" && p2p === "off") {
    warnings.push("TOKIMEKI_TUNNEL=auto requires P2P; the tunnel will not be used");
  }
  const secrets = [
    optionalEnv(env, "TOKIMEKI_TOKEN"),
    optionalEnv(env, "TOKIMEKI_MASTER_TOKEN"),
    optionalEnv(env, "TOKIMEKI_SESSION_TOKEN"),
    optionalEnv(env, "TOKIMEKI_TUNNEL_SECRET"),
    optionalEnv(env, "TOKIMEKI_PASSCODE"),
  ].filter((value): value is string => value !== undefined);
  return {
    relayUrl,
    websocketUrl: buildRelayWebSocketUrl(relayUrl, session),
    session,
    heartbeatSeconds: parseHeartbeat(env),
    p2p,
    iceTransportPolicy: parseIcePolicy(env),
    tunnel,
    tunnelFec,
    tunnelKeyMode: tunnelSecret === null ? "session-token" : "shared-secret",
    tunnelSecret,
    passcode,
    logLevel,
    windowMode: parseWindowMode(env),
    warnings,
    secrets,
  };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Parse and bind optional `TOKIMEKI_TOKIAPI_ORIGIN` to the configured relay URL.
 *
 * Ensures an explicit provider origin cannot redirect Host JWT invite requests
 * to an unrelated host or a mismatched relay.
 */
function validateBoundTokiapiOrigin(raw: string, relayUrl: string, name: string): string {
  let provider: URL;
  let relay: URL;
  try {
    provider = new URL(raw);
    relay = new URL(relayUrl);
  } catch {
    throw new ConfigError(`${name} must be a valid URL`);
  }
  if (provider.username !== "" || provider.password !== "") {
    throw new ConfigError(`${name} must not contain credentials`);
  }
  if (provider.search !== "" || provider.hash !== "") {
    throw new ConfigError(`${name} must not contain a query or fragment`);
  }
  if (provider.pathname !== "/" && provider.pathname !== "") {
    throw new ConfigError(`${name} must not contain a path`);
  }
  if (
    provider.protocol !== "https:" &&
    !(provider.protocol === "http:" && isLoopbackHost(provider.hostname))
  ) {
    throw new ConfigError(`${name} must use https (http is loopback-only)`);
  }
  const providerHost = provider.hostname.toLowerCase();
  const relayHost = relay.hostname.toLowerCase();
  const sameHost = relayHost === providerHost;
  const sibling = relayHost === `relay.${providerHost}`;
  const tokiapiRelay =
    (providerHost === "tokiapi.app" || providerHost === "stg.tokiapi.app") &&
    relayHost === "relay.tokiapi.app";
  if (!(sameHost || sibling || tokiapiRelay)) {
    throw new ConfigError(`${name} is not bound to TOKIMEKI_RELAY_URL`);
  }
  return `${provider.protocol}//${provider.host}`;
}

function parseTokiapiOrigin(env: NodeJS.ProcessEnv, relayUrl: string): string | null {
  const raw = optionalEnv(env, "TOKIMEKI_TOKIAPI_ORIGIN");
  if (raw === undefined) return null;
  return validateBoundTokiapiOrigin(raw, relayUrl, "TOKIMEKI_TOKIAPI_ORIGIN");
}

export function loadHostConfig(inputs: HostConfigInputs = {}): HostConfig {
  const env = applyConfigEnvelope(inputs.env ?? process.env);
  rejectRetiredNamespaceToken(env);
  const cwd = inputs.cwd ?? process.cwd();
  const hostname = inputs.hostname ?? defaultHostname();
  const token = optionalEnv(env, "TOKIMEKI_TOKEN") ?? null;
  const masterToken = optionalEnv(env, "TOKIMEKI_MASTER_TOKEN") ?? null;
  const namespaceRaw = optionalEnv(env, "TOKIMEKI_NAMESPACE") ?? null;
  const warnings: string[] = [];

  if (token !== null) {
    validateHostTokenValue("TOKIMEKI_TOKEN", token);
  }
  if (masterToken !== null) {
    validateHostTokenValue("TOKIMEKI_MASTER_TOKEN", masterToken);
  }

  let authMode: HostAuthMode;
  let hostToken: string;
  let namespace: string | null = null;
  if (token !== null) {
    // The opaque host token (Host JWT or static namespace token) outranks the
    // single-owner fallback credential; relying on the master here would give
    // the host more access than the operator intended.
    if (masterToken !== null) {
      warnings.push(
        "TOKIMEKI_TOKEN takes precedence over TOKIMEKI_MASTER_TOKEN; the master token is ignored",
      );
    }
    if (namespaceRaw === null) {
      throw new ConfigError("TOKIMEKI_NAMESPACE and TOKIMEKI_TOKEN must be set together");
    }
    if (!HOST_NAMESPACE_PATTERN.test(namespaceRaw)) {
      throw new ConfigError("TOKIMEKI_NAMESPACE must match ^[a-z0-9][a-z0-9_-]{0,31}$");
    }
    authMode = "token";
    hostToken = token;
    namespace = namespaceRaw;
  } else if (masterToken !== null) {
    authMode = "master";
    hostToken = masterToken;
  } else {
    throw new ConfigError("TOKIMEKI_TOKEN or TOKIMEKI_MASTER_TOKEN is required");
  }

  const explicitSession = optionalEnv(env, "TOKIMEKI_SESSION");
  const session = resolveHostSession(explicitSession, namespace, { hostname, cwd }, warnings);
  const envSessionToken = optionalEnv(env, "TOKIMEKI_SESSION_TOKEN");
  const sessionToken = envSessionToken ?? randomBytes(32).toString("base64url");
  if (hostToken === sessionToken) {
    // Never let the value shared with viewers double as the host credential.
    const name = authMode === "token" ? "TOKIMEKI_TOKEN" : "TOKIMEKI_MASTER_TOKEN";
    throw new ConfigError(`${name} and TOKIMEKI_SESSION_TOKEN must be different`);
  }
  if (token !== null && masterToken !== null && token === masterToken) {
    warnings.push(
      "TOKIMEKI_TOKEN equals TOKIMEKI_MASTER_TOKEN; a relay in fallback mode would treat the host as the single-owner credential",
    );
  }
  const common = loadCommon(env, session);
  common.warnings.push(...warnings);
  const envTokiapiOrigin = parseTokiapiOrigin(env, common.relayUrl);
  let storedTokiapiOrigin: string | null = null;
  if (envTokiapiOrigin === null && inputs.storedCredential?.tokiapiOrigin != null) {
    try {
      storedTokiapiOrigin = validateBoundTokiapiOrigin(
        inputs.storedCredential.tokiapiOrigin,
        common.relayUrl,
        "stored tokiapiOrigin",
      );
    } catch {
      common.warnings.push(
        "stored TokiAPI origin is not bound to the credential relay; ignoring stored origin",
      );
      storedTokiapiOrigin = null;
    }
  }
  const tokiapiOrigin = envTokiapiOrigin ?? storedTokiapiOrigin;
  const shareProvider: "tokiapi" | "none" =
    envTokiapiOrigin !== null
      ? "tokiapi"
      : storedTokiapiOrigin !== null
        ? (inputs.storedCredential?.shareProvider ?? "none")
        : "none";
  return {
    ...common,
    role: "host",
    authMode,
    hostToken,
    token,
    masterToken,
    namespace,
    sessionToken,
    sessionTokenGenerated: envSessionToken === undefined,
    term: optionalEnv(env, "TOKIMEKI_TERM") ?? DEFAULT_TERM,
    colorterm: optionalEnv(env, "TOKIMEKI_COLORTERM") ?? DEFAULT_COLORTERM,
    resizePolicy: parseEnum(
      "TOKIMEKI_RESIZE_POLICY",
      optionalEnv(env, "TOKIMEKI_RESIZE_POLICY"),
      RESIZE_POLICIES,
      "latest",
    ),
    ptySize: parsePtySize(env),
    windowSize: parseWindowSize(env),
    windowTuiCommands: parseTuiCommandList(env.TOKIMEKI_WINDOW_TUI),
    logViewRows: parseLogViewRows(env, common.warnings),
    shareProvider,
    tokiapiOrigin,
    inviteKey: parseEnum(
      "TOKIMEKI_INVITE_KEY",
      optionalEnv(env, "TOKIMEKI_INVITE_KEY"),
      INVITE_KEYS,
      "f12",
    ),
    scrollbackLines: parseScrollback(env),
    snapshotMaxBytes: parseSnapshotMax(env),
    listenerSnapshotMs: parseListenerSnapshotMs(env, common.warnings),
    p2pDrainBytesPerSec: parseOptionalByteRate(
      "TOKIMEKI_P2P_DRAIN_BYTES_PER_SEC",
      env,
      common.warnings,
    ),
    sendPaceBytesPerSec: parseOptionalByteRate(
      "TOKIMEKI_SEND_PACE_BYTES_PER_SEC",
      env,
      common.warnings,
    ),
    piTuiMode: parseEnum(
      "TOKIMEKI_PI_TUI_MODE",
      optionalEnv(env, "TOKIMEKI_PI_TUI_MODE"),
      ["fullscreen", "regular"] as const,
      "fullscreen",
    ),
    claudeBg: parseBooleanish("TOKIMEKI_CLAUDE_BG", optionalEnv(env, "TOKIMEKI_CLAUDE_BG"), false),
    allowSpawn: parseBooleanish(
      "TOKIMEKI_ALLOW_SPAWN",
      optionalEnv(env, "TOKIMEKI_ALLOW_SPAWN"),
      false,
    ),
    maxSpawnChildren: (() => {
      const raw = optionalEnv(env, "TOKIMEKI_MAX_SPAWN_CHILDREN");
      if (raw === undefined) return DEFAULT_MAX_SPAWN_CHILDREN;
      return parseInteger("TOKIMEKI_MAX_SPAWN_CHILDREN", raw, {
        min: MIN_SPAWN_CHILDREN,
        max: MAX_SPAWN_CHILDREN_LIMIT,
      });
    })(),
    secrets: [...common.secrets, hostToken, sessionToken],
  };
}

export interface AttachConfigOptions {
  /** Connect as a read-only snapshot-only listener (`attach --listen`). */
  readonly listener?: boolean;
}

export function loadAttachConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: AttachConfigOptions = {},
): AttachConfig {
  env = applyConfigEnvelope(env);
  const session = requireEnv(env, "TOKIMEKI_SESSION");
  const sessionToken = requireEnv(env, "TOKIMEKI_SESSION_TOKEN");
  const common = loadCommon(env, session);
  const role = options.listener === true ? "listener" : "viewer";
  if (role === "listener" && common.tunnel === "auto") {
    common.warnings.push("TOKIMEKI_TUNNEL=auto is ignored for read-only listeners");
  }
  return {
    ...common,
    role,
    sessionToken,
    inviteKey: parseEnum(
      "TOKIMEKI_INVITE_KEY",
      optionalEnv(env, "TOKIMEKI_INVITE_KEY"),
      INVITE_KEYS,
      "f12",
    ),
    logViewRows: parseLogViewRows(env, common.warnings),
    secrets: [...common.secrets, sessionToken],
  };
}

/**
 * Lenient configuration for `tokimeki doctor`.
 *
 * Doctor must be able to report problems instead of throwing on the first one,
 * so this only normalizes what is present and lets the command assemble the
 * pass/fail report.
 */
export function loadDoctorConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { configFile?: { readonly path: string; readonly exists: boolean } } = {},
): DoctorConfig {
  const warnings: string[] = [...collectV11Warnings(env)];
  try {
    env = applyConfigEnvelope(env);
  } catch (error) {
    warnings.push(error instanceof Error ? error.message : "TOKIMEKI_CONFIG is invalid");
  }
  // Structural failures (including the retired key) still throw: doctor must
  // exit 2 before it can report anything else.
  rejectRetiredNamespaceToken(env);
  const relayRaw = optionalEnv(env, "TOKIMEKI_RELAY_URL");
  let relayUrl: string | null = null;
  if (relayRaw !== undefined) {
    try {
      relayUrl = normalizeRelayBaseUrl(relayRaw);
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }
  const sessionRaw = optionalEnv(env, "TOKIMEKI_SESSION");
  let session: string | null = null;
  if (sessionRaw !== undefined) {
    if (isValidSessionId(sessionRaw)) {
      session = sessionRaw;
    } else {
      warnings.push("TOKIMEKI_SESSION is not a valid session ID");
    }
  }
  parseLogLevel(env, warnings);
  const token = optionalEnv(env, "TOKIMEKI_TOKEN");
  const masterToken = optionalEnv(env, "TOKIMEKI_MASTER_TOKEN");
  const namespaceRaw = optionalEnv(env, "TOKIMEKI_NAMESPACE");
  const sessionToken = optionalEnv(env, "TOKIMEKI_SESSION_TOKEN");
  const passcodeRaw = optionalEnv(env, "TOKIMEKI_PASSCODE");
  let hasPasscode = false;
  if (passcodeRaw !== undefined) {
    if (
      passcodeRaw.length >= MIN_PASSCODE_LENGTH &&
      passcodeRaw.length <= MAX_PASSCODE_LENGTH &&
      PASSCODE_PATTERN.test(passcodeRaw)
    ) {
      hasPasscode = true;
    } else {
      warnings.push(
        `TOKIMEKI_PASSCODE must be ${MIN_PASSCODE_LENGTH}..${MAX_PASSCODE_LENGTH} visible ASCII characters (._~@#*+=:-)`,
      );
    }
  }
  let namespace: string | null = null;
  if (namespaceRaw !== undefined) {
    if (HOST_NAMESPACE_PATTERN.test(namespaceRaw)) {
      namespace = namespaceRaw;
    } else {
      warnings.push("TOKIMEKI_NAMESPACE must match ^[a-z0-9][a-z0-9_-]{0,31}$");
    }
  }
  if (token !== undefined) {
    if (masterToken !== undefined) {
      warnings.push(
        "TOKIMEKI_TOKEN takes precedence over TOKIMEKI_MASTER_TOKEN; the master token is ignored",
      );
    }
    if (namespace === null) {
      warnings.push("TOKIMEKI_NAMESPACE and TOKIMEKI_TOKEN must be set together");
    } else if (session !== null && !isNamespaceScopedSession(session, namespace)) {
      warnings.push(`TOKIMEKI_SESSION must start with "${namespace}." when TOKIMEKI_TOKEN is set`);
    }
    if (typeof token === "string" && token.length > 0) {
      if (token.length > MAX_HOST_TOKEN_LENGTH) {
        warnings.push(`TOKIMEKI_TOKEN must be at most ${MAX_HOST_TOKEN_LENGTH} characters`);
      }
      if (/\s/.test(token)) {
        warnings.push("TOKIMEKI_TOKEN must not contain whitespace or line breaks");
      }
    }
  } else if (namespace !== null) {
    warnings.push("TOKIMEKI_NAMESPACE is set without TOKIMEKI_TOKEN; it will be ignored");
  }
  if (token !== undefined && sessionToken !== undefined && token === sessionToken) {
    warnings.push("TOKIMEKI_TOKEN and TOKIMEKI_SESSION_TOKEN are identical; use different values");
  }
  if (masterToken !== undefined && sessionToken !== undefined && masterToken === sessionToken) {
    warnings.push(
      "TOKIMEKI_MASTER_TOKEN and TOKIMEKI_SESSION_TOKEN are identical; use different values",
    );
  }
  const secrets = [
    token,
    masterToken,
    sessionToken,
    optionalEnv(env, "TOKIMEKI_TUNNEL_SECRET"),
    passcodeRaw,
  ].filter((value): value is string => value !== undefined);
  return {
    relayUrl,
    session,
    configFilePath: options.configFile?.exists === true ? options.configFile.path : null,
    hasToken: token !== undefined,
    token: token ?? null,
    masterToken: masterToken ?? null,
    namespace,
    authMode: token !== undefined ? "token" : masterToken !== undefined ? "master" : null,
    hasSessionToken: sessionToken !== undefined,
    hasPasscode,
    warnings,
    secrets,
  };
}
