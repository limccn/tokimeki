/**
 * Non-secret credential index (`~/.tokimeki/relay.json`).
 *
 * It stores the active selector and optional lifecycle metadata, never tokens.
 * The file is rebuildable: a corrupt/missing index is treated as absent.
 */

import {
  ConfigError,
  HOST_NAMESPACE_PATTERN,
  isLoopbackHostname,
  normalizeRelayBaseUrl,
} from "../config.js";
import type { CredentialEntry } from "./credentials.js";

export const RELAY_STATE_FILE_NAME = "relay.json";
export const RELAY_STATE_MAX_BYTES = 64 * 1024;

export type ShareProvider = "tokiapi" | "none";
export type HostCredentialKind = "host-jwt" | "namespace-token" | "static-namespace";

const SHARE_PROVIDERS: readonly ShareProvider[] = ["tokiapi", "none"];
const HOST_CREDENTIAL_KINDS: readonly HostCredentialKind[] = [
  "host-jwt",
  "namespace-token",
  "static-namespace",
];
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function hasLineBreakOrNul(value: string): boolean {
  return value.includes("\n") || value.includes("\r") || value.includes("\u0000");
}

export interface RelayStateEntry {
  readonly namespace: string;
  readonly relayUrl: string;
  readonly alias?: string;
  readonly credentialKind?: HostCredentialKind;
  readonly shareProvider?: ShareProvider;
  readonly tokiapiOrigin?: string;
  readonly expiresAt?: string;
  readonly savedAt?: string;
  readonly lastUsedAt?: string;
}

export interface RelayState {
  readonly version: 1;
  readonly active?: string;
  readonly entries: Readonly<Record<string, RelayStateEntry>>;
}

function fieldError(path: string, field: string, expected: string): ConfigError {
  return new ConfigError(`${path}: ${field} ${expected}`);
}

function optionalString(
  record: Record<string, unknown>,
  path: string,
  field: string,
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || hasLineBreakOrNul(value)) {
    throw fieldError(path, field, "must be a non-empty single-line string");
  }
  return value;
}

function optionalTimestamp(
  record: Record<string, unknown>,
  path: string,
  field: string,
): string | undefined {
  const value = optionalString(record, path, field);
  if (value === undefined) return undefined;
  if (Number.isNaN(Date.parse(value))) throw fieldError(path, field, "must be an ISO timestamp");
  return value;
}

function parseEntry(path: string, key: string, raw: unknown): RelayStateEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw fieldError(path, `entries.${key}`, "must be an object");
  }
  const record = raw as Record<string, unknown>;
  const namespace = record.namespace;
  if (typeof namespace !== "string" || !HOST_NAMESPACE_PATTERN.test(namespace)) {
    throw fieldError(path, `entries.${key}.namespace`, "is invalid");
  }
  const relayRaw = record.relayUrl;
  if (typeof relayRaw !== "string") {
    throw fieldError(path, `entries.${key}.relayUrl`, "must be a string");
  }
  let relayUrl: string;
  try {
    relayUrl = normalizeRelayBaseUrl(relayRaw);
  } catch (error) {
    throw fieldError(
      path,
      `entries.${key}.relayUrl`,
      error instanceof Error ? `is invalid: ${error.message}` : "is invalid",
    );
  }
  const alias = optionalString(record, path, "alias");
  if (alias !== undefined && !ALIAS_PATTERN.test(alias)) {
    throw fieldError(path, `entries.${key}.alias`, "is invalid");
  }
  const kind = record.credentialKind;
  if (
    kind !== undefined &&
    (typeof kind !== "string" || !(HOST_CREDENTIAL_KINDS as readonly string[]).includes(kind))
  ) {
    throw fieldError(path, `entries.${key}.credentialKind`, "is invalid");
  }
  const shareProvider = record.shareProvider;
  if (
    shareProvider !== undefined &&
    (typeof shareProvider !== "string" ||
      !(SHARE_PROVIDERS as readonly string[]).includes(shareProvider))
  ) {
    throw fieldError(path, `entries.${key}.shareProvider`, "must be TokiAPI or none");
  }
  const tokiapiOrigin = optionalString(record, path, "tokiapiOrigin");
  if (tokiapiOrigin !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(tokiapiOrigin);
    } catch {
      throw fieldError(path, `entries.${key}.tokiapiOrigin`, "must be a URL");
    }
    const loopbackHttp = parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
    if (
      (parsed.protocol !== "https:" && !loopbackHttp) ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw fieldError(
        path,
        `entries.${key}.tokiapiOrigin`,
        "must be an https origin (http is loopback-only)",
      );
    }
  }
  return {
    namespace,
    relayUrl,
    ...(alias === undefined ? {} : { alias }),
    ...(kind === undefined ? {} : { credentialKind: kind as HostCredentialKind }),
    ...(shareProvider === undefined ? {} : { shareProvider: shareProvider as ShareProvider }),
    ...(tokiapiOrigin === undefined ? {} : { tokiapiOrigin }),
    ...(() => {
      const expiresAt = optionalTimestamp(record, path, "expiresAt");
      const savedAt = optionalTimestamp(record, path, "savedAt");
      const lastUsedAt = optionalTimestamp(record, path, "lastUsedAt");
      return {
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(savedAt === undefined ? {} : { savedAt }),
        ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
      };
    })(),
  };
}

export function parseRelayState(raw: string, path = RELAY_STATE_FILE_NAME): RelayState {
  if (Buffer.byteLength(raw, "utf8") > RELAY_STATE_MAX_BYTES) {
    throw new ConfigError(`${path} is larger than ${RELAY_STATE_MAX_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`${path} must contain valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`${path} must contain a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  if ("v" in record && record.v !== undefined) {
    throw new ConfigError(`${path}: "v" is not allowed; use "version": 1`);
  }
  const version = record.version;
  if (version !== undefined && version !== 1) {
    throw new ConfigError(`${path}: version must be 1 when present`);
  }
  const activeRaw = record.active;
  if (
    activeRaw !== undefined &&
    (typeof activeRaw !== "string" || activeRaw.length === 0 || hasLineBreakOrNul(activeRaw))
  ) {
    throw new ConfigError(`${path}: active must be a non-empty single-line string`);
  }
  const entriesRaw = record.entries;
  if (
    entriesRaw !== undefined &&
    (typeof entriesRaw !== "object" || entriesRaw === null || Array.isArray(entriesRaw))
  ) {
    throw new ConfigError(`${path}: entries must be an object`);
  }
  const entries: Record<string, RelayStateEntry> = {};
  for (const [key, value] of Object.entries((entriesRaw ?? {}) as Record<string, unknown>)) {
    if (key.length === 0 || hasLineBreakOrNul(key)) {
      throw new ConfigError(`${path}: entries keys must be non-empty single-line strings`);
    }
    entries[key] = parseEntry(path, key, value);
  }
  return {
    version: 1,
    ...(activeRaw === undefined ? {} : { active: activeRaw }),
    entries,
  };
}

export function emptyRelayState(): RelayState {
  return { version: 1, entries: {} };
}

/**
 * Rebuild the index from the authoritative credentials document.
 * Metadata is preserved by `(relayUrl, namespace)` so alias renames keep it.
 */
export function reconcileRelayState(
  state: RelayState,
  credentials: readonly CredentialEntry[],
): RelayState {
  const previous = Object.values(state.entries);
  const entries: Record<string, RelayStateEntry> = {};
  let active = state.active;
  for (const credential of credentials) {
    const old =
      previous.find(
        (entry) =>
          entry.relayUrl === credential.relayUrl && entry.namespace === credential.namespace,
      ) ?? state.entries[credential.selector];
    const next: RelayStateEntry = {
      namespace: credential.namespace,
      relayUrl: credential.relayUrl,
      ...(credential.alias === null ? {} : { alias: credential.alias }),
      ...(old?.credentialKind === undefined ? {} : { credentialKind: old.credentialKind }),
      ...(old?.shareProvider === undefined ? {} : { shareProvider: old.shareProvider }),
      ...(old?.tokiapiOrigin === undefined ? {} : { tokiapiOrigin: old.tokiapiOrigin }),
      ...(old?.expiresAt === undefined ? {} : { expiresAt: old.expiresAt }),
      ...(old?.savedAt === undefined ? {} : { savedAt: old.savedAt }),
      ...(old?.lastUsedAt === undefined ? {} : { lastUsedAt: old.lastUsedAt }),
    };
    entries[credential.selector] = next;
  }
  if (active !== undefined && !credentials.some((entry) => entry.selector === active)) {
    // An alias rename or removal changes selectors without changing the
    // relay+namespace identity. Follow the old active entry instead of leaving
    // a dangling selector. If there is no metadata for the active key at all,
    // keep it so resolution reports an actionable "active does not match"
    // error instead of silently switching credentials.
    const previousActive = state.entries[active];
    if (previousActive !== undefined) {
      const renamed = credentials.find(
        (entry) =>
          entry.relayUrl === previousActive.relayUrl &&
          entry.namespace === previousActive.namespace,
      );
      active = renamed?.selector;
    }
  }
  return {
    version: 1,
    ...(active === undefined ? {} : { active }),
    entries,
  };
}

export function relayStateEntryMatches(
  entry: RelayStateEntry,
  credential: CredentialEntry,
): boolean {
  return entry.relayUrl === credential.relayUrl && entry.namespace === credential.namespace;
}
