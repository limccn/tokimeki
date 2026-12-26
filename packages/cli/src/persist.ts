/**
 * Explicit, user-confirmed config/history persistence (v1.4-E).
 *
 * This is the one deliberate exception to the historical "CLI never writes
 * ~/.tokimeki" rule: only wizard/menu actions call these functions. Both files
 * are 0600, atomically replaced, and refuse symlinks or insecure existing
 * permissions. Error messages name paths/keys, never values.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { ConfigError, isNamespaceScopedSession } from "./config.js";
import { CONFIG_FILE_MAX_BYTES, checkSecretFilePermissions } from "./config-file.js";
import {
  applyLifecycle,
  buildLifecycle,
  type CredentialKind,
  isExpired,
  PURGEABLE_CONFIG_KEYS,
  readStoredLifecycle,
} from "./credential-lifecycle.js";

export const USER_CONFIG_PATH = [".tokimeki", "config.json"] as const;
export const HISTORY_FILE_NAME = "history.json";
export const HISTORY_MAX_ENTRIES = 20;
export const MAX_HISTORY_BYTES = 256 * 1024;

/** The only keys a wizard may persist into ~/.tokimeki/config.json. */
export const CONFIG_WRITE_KEYS = [
  "TOKIMEKI_RELAY_URL",
  "TOKIMEKI_NAMESPACE",
  "TOKIMEKI_TOKEN",
  "TOKIMEKI_SESSION",
  "TOKIMEKI_SESSION_TOKEN",
] as const;

export type ConfigWriteKey = (typeof CONFIG_WRITE_KEYS)[number];

export interface ConfigWriteInput {
  readonly relayUrl?: string;
  readonly namespace?: string;
  readonly token?: string;
  readonly session?: string;
  readonly sessionToken?: string;
  /** Epoch seconds or milliseconds. Omitted when the provider did not say. */
  readonly expiresAt?: number | null;
  readonly credentialKind?: CredentialKind;
  /** Epoch seconds or milliseconds. Defaults to now when other lifecycle fields are set. */
  readonly savedAt?: number;
  /** Remove stale master/retired host credentials before applying this save. */
  readonly clearHostCredentials?: boolean;
}

export interface HistoryEntry {
  readonly relayUrl: string;
  readonly namespace?: string;
  readonly session: string;
  readonly sessionToken?: string;
  readonly lastUsedAt: number;
  readonly label?: string;
  readonly expiresAt?: string;
  readonly credentialKind?: CredentialKind;
  readonly savedAt?: string;
}

export interface PersistOptions {
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  /** Explicitly allow a JWT-shaped session token (hosted short-lived credential). */
  readonly allowJwtSessionToken?: boolean;
  /** Override "now" for deterministic tests. */
  readonly now?: () => number;
}

export interface WriteResult {
  readonly path: string;
  readonly warnings: readonly string[];
}

/**
 * A hosted Session JWT is three non-empty dot-separated base64url segments.
 * It is a short-lived credential and must never be persisted by default.
 */
export function looksLikeJwt(value: string): boolean {
  const parts = value.split(".");
  return (
    parts.length === 3 && parts.every((part) => part.length > 0 && /^[A-Za-z0-9_-]+$/.test(part))
  );
}

function userDir(options: PersistOptions): string {
  return join(options.homeDir ?? homedir(), ".tokimeki");
}

function configPath(options: PersistOptions): string {
  return join(userDir(options), ...USER_CONFIG_PATH.slice(1));
}

function historyPath(options: PersistOptions): string {
  return join(userDir(options), HISTORY_FILE_NAME);
}

function describeErrorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "unknown";
}

function readJsonObject(
  path: string,
  maxBytes: number,
  platform: NodeJS.Platform,
): Record<string, unknown> | null {
  let stats: import("node:fs").Stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (describeErrorCode(error) === "ENOENT") return null;
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
  }
  if (stats.isSymbolicLink()) {
    throw new ConfigError(`${path} must not be a symbolic link`);
  }
  if (!stats.isFile()) {
    throw new ConfigError(`${path} is not a regular file`);
  }
  if (stats.size > maxBytes) {
    throw new ConfigError(`${path} is larger than ${maxBytes} bytes`);
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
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
  const parsedRecord = parsed as Record<string, unknown>;
  if ("v" in parsedRecord && parsedRecord.v !== undefined) {
    throw new ConfigError(`${path}: "v" is not allowed; use "version": 1`);
  }
  if (parsedRecord.version !== undefined && parsedRecord.version !== 1) {
    throw new ConfigError(`${path}: version must be 1 when present`);
  }
  // Existing config files that still hold credentials must already be 0600;
  // never silently chmod or rewrite an insecure file.
  const envLike: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsedRecord)) {
    if (typeof value === "string") envLike[key] = value;
  }
  assertSecretPermissions(path, stats.mode, envLike, platform);
  return parsed as Record<string, unknown>;
}

function assertSecretPermissions(
  path: string,
  mode: number,
  envLike: Record<string, string>,
  platform: NodeJS.Platform,
): readonly string[] {
  const hasSecret = Object.entries(envLike).some(
    ([key, value]) =>
      key.startsWith("TOKIMEKI_") &&
      value.length > 0 &&
      (key.includes("TOKEN") ||
        key.includes("SECRET") ||
        key.includes("PASSCODE") ||
        key.includes("CREDENTIAL")),
  );
  if (!hasSecret) return [];
  const verdict = checkSecretFilePermissions(mode, platform);
  if (verdict === "insecure") {
    throw new ConfigError(
      `${path} must be 0600 when it contains credentials (run: chmod 600 ${path})`,
    );
  }
  if (verdict === "not-enforced") {
    return [`${basename(path)} permissions are not enforced on Windows; keep ${path} private`];
  }
  return [];
}

function sleepSync(milliseconds: number): void {
  // Atomics.wait is the portable synchronous sleep in Node without spawning.
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, milliseconds);
}

/** Serialize writers with an exclusive lockfile next to the target. */
function withFileLock<T>(targetPath: string, action: () => T): T {
  const lockPath = targetPath.endsWith(".lock") ? targetPath : `${targetPath}.lock`;
  const deadline = Date.now() + 2_000;
  let fd: number | null = null;
  for (;;) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      const code = describeErrorCode(error);
      if (code !== "EEXIST") {
        throw new ConfigError(`unable to lock ${targetPath}: ${code}`);
      }
      // A stale lock (crashed writer) is reclaimed after 30 seconds.
      try {
        const stats = statSync(lockPath);
        if (Date.now() - stats.mtimeMs > 30_000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new ConfigError(`timed out waiting for the config lock at ${lockPath}`);
      }
      sleepSync(25);
    }
  }
  try {
    writeSync(fd, `${process.pid}\n`);
    fsyncSync(fd);
  } catch {
    // Lock content is diagnostic only.
  } finally {
    closeSync(fd);
  }
  try {
    return action();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // best effort
    }
  }
}

/**
 * Atomic 0600 write: same-directory temp file -> fsync -> rename.
 * The directory itself is created 0700 when missing.
 */
function atomicWriteFile(path: string, content: string, platform: NodeJS.Platform): string[] {
  const dir = dirname(path);
  const warnings: string[] = [];
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ConfigError(`unable to create ${dir}: ${describeErrorCode(error)}`);
  }
  const tempPath = join(
    dir,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | null = null;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    writeSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    // POSIX rename replaces the destination atomically; Windows uses
    // MOVEFILE_REPLACE_EXISTING via libuv, which can transiently fail with
    // EPERM/EBUSY under AV or Search Indexer handles.
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tempPath, path);
        break;
      } catch (error) {
        const code = describeErrorCode(error);
        if (platform === "win32" && (code === "EPERM" || code === "EBUSY") && attempt < 5) {
          sleepSync(20);
          continue;
        }
        throw error;
      }
    }
    if (platform !== "win32") {
      try {
        const dirFd = openSync(dir, "r");
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Directory fsync is best effort.
      }
      try {
        chmodSync(path, 0o600);
      } catch {
        // openSync already created it 0600; keep best-effort.
      }
    } else {
      warnings.push(
        `file permissions are not enforced on Windows; keep ${path} private and delete it when done`,
      );
    }
  } catch (error) {
    throw new ConfigError(`unable to write ${path}: ${describeErrorCode(error)}`);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // best effort
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // temp file may already have been renamed away
    }
  }
  return warnings;
}

function atomicWriteJson(path: string, value: unknown, platform: NodeJS.Platform): string[] {
  return atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`, platform);
}

export interface PrivateTextFile {
  readonly text: string;
  readonly mode: number;
}

/** Read a regular, non-symlink text file with a byte cap. */
export function readPrivateTextFile(
  path: string,
  maxBytes: number,
  platform: NodeJS.Platform,
): PrivateTextFile | null {
  let stats: import("node:fs").Stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (describeErrorCode(error) === "ENOENT") return null;
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
  }
  if (stats.isSymbolicLink()) {
    throw new ConfigError(`${path} must not be a symbolic link`);
  }
  if (!stats.isFile()) {
    throw new ConfigError(`${path} is not a regular file`);
  }
  if (stats.size > maxBytes) {
    throw new ConfigError(`${path} is larger than ${maxBytes} bytes`);
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
  }
  void platform;
  return { text, mode: stats.mode };
}

/** Atomic 0600 text write with the same directory/rename rules as config. */
export function writePrivateTextFile(
  path: string,
  text: string,
  platform: NodeJS.Platform,
): string[] {
  ensureParentDirectory(path);
  return atomicWriteFile(path, text, platform);
}

/** Expose the per-file lock for config-v1 cross-file operations. */
export function withPersistFileLock<T>(targetPath: string, action: () => T): T {
  return withFileLock(targetPath, action);
}

/**
 * Write the wizard-approved config subset, merging into the existing file.
 *
 * Unknown keys are preserved. Only `CONFIG_WRITE_KEYS` may be written; a
 * JWT-shaped `TOKIMEKI_SESSION_TOKEN` is rejected unless the caller explicitly
 * opts in for an opaque OSS token.
 */
function ensureParentDirectory(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ConfigError(`unable to create ${dirname(path)}: ${describeErrorCode(error)}`);
  }
}

export function writeUserConfig(
  input: ConfigWriteInput,
  options: PersistOptions = {},
): WriteResult {
  const platform = options.platform ?? process.platform;
  if (
    input.sessionToken !== undefined &&
    looksLikeJwt(input.sessionToken) &&
    options.allowJwtSessionToken !== true
  ) {
    throw new ConfigError(
      "TOKIMEKI_SESSION_TOKEN looks like a hosted Session JWT; short-lived Session JWTs must not be persisted",
    );
  }
  const path = configPath(options);
  ensureParentDirectory(path);
  const values: Partial<Record<ConfigWriteKey, string>> = {
    TOKIMEKI_RELAY_URL: input.relayUrl,
    TOKIMEKI_NAMESPACE: input.namespace,
    TOKIMEKI_TOKEN: input.token,
    TOKIMEKI_SESSION: input.session,
    TOKIMEKI_SESSION_TOKEN: input.sessionToken,
  };
  return withFileLock(path, () => {
    const existing = readJsonObject(path, CONFIG_FILE_MAX_BYTES, platform) ?? {};
    const merged: Record<string, unknown> = { ...existing };
    const warnings: string[] = [];
    if (input.clearHostCredentials === true) {
      for (const key of [
        "TOKIMEKI_MASTER_TOKEN",
        "TOKIMEKI_NAMESPACE_TOKEN",
        "TOKIMEKI_NAMESPACE_TOKENS",
      ]) {
        delete merged[key];
      }
    }
    const previousNamespace =
      typeof existing.TOKIMEKI_NAMESPACE === "string" ? existing.TOKIMEKI_NAMESPACE : "";
    const namespaceChanged =
      input.namespace !== undefined &&
      previousNamespace !== input.namespace &&
      (previousNamespace.length > 0 || input.namespace.length > 0);
    const existingSession =
      typeof existing.TOKIMEKI_SESSION === "string" && existing.TOKIMEKI_SESSION.length > 0
        ? existing.TOKIMEKI_SESSION
        : null;
    // A session is still reusable after a namespace rewrite when it already
    // belongs to the new namespace (for example a hand-written config without
    // TOKIMEKI_NAMESPACE). Root (empty namespace) accepts any valid session id.
    if (namespaceChanged && input.token === undefined) {
      // A namespace rewrite without a replacement token cannot retain the old
      // namespace's host credential. This also covers saves that supply a
      // session (the attach wizard), which skip the sessionCompatible branch.
      for (const key of [
        "TOKIMEKI_TOKEN",
        "TOKIMEKI_MASTER_TOKEN",
        "TOKIMEKI_NAMESPACE_TOKEN",
        "TOKIMEKI_NAMESPACE_TOKENS",
      ]) {
        delete merged[key];
      }
      warnings.push(
        "namespace changed; previous host credentials were cleared because this save supplied no token",
      );
    }
    const sessionCompatible =
      input.session !== undefined ||
      existingSession === null ||
      input.namespace === undefined ||
      input.namespace.length === 0 ||
      isNamespaceScopedSession(existingSession, input.namespace);
    if (namespaceChanged && !sessionCompatible) {
      // Sessions and passcodes are namespace-scoped. Keeping a session from the
      // previous namespace leaves the host wizard unable to satisfy its prefix
      // check, so drop it unless this save supplies a replacement.
      if (input.session === undefined) delete merged.TOKIMEKI_SESSION;
      if (input.sessionToken === undefined) delete merged.TOKIMEKI_SESSION_TOKEN;
      delete merged.TOKIMEKI_PASSCODE;
      delete merged.TOKIMEKI_ATTACH_URL;
      warnings.push(
        "namespace changed; previous session, session token, passcode, and attach URL were cleared unless supplied in this save",
      );
    }
    const relayChanged =
      input.relayUrl !== undefined && existing.TOKIMEKI_RELAY_URL !== input.relayUrl;
    if (relayChanged) {
      // Never carry a credential, passcode, or namespace from a previous relay
      // into a config that now targets a different relay. Keep only values
      // explicitly supplied in this save.
      const staleKeys = [
        "TOKIMEKI_NAMESPACE",
        "TOKIMEKI_TOKEN",
        "TOKIMEKI_MASTER_TOKEN",
        "TOKIMEKI_NAMESPACE_TOKEN",
        "TOKIMEKI_NAMESPACE_TOKENS",
        "TOKIMEKI_SESSION",
        "TOKIMEKI_SESSION_TOKEN",
        "TOKIMEKI_PASSCODE",
        "TOKIMEKI_TUNNEL_SECRET",
        "TOKIMEKI_COTURN_SECRET",
        "TOKIMEKI_TURN_API_TOKEN",
        "TOKIMEKI_TURN_CREDENTIAL",
        "TOKIMEKI_CONFIG",
        "TOKIMEKI_ATTACH_URL",
      ] as const;
      for (const key of staleKeys) {
        if (key === "TOKIMEKI_NAMESPACE" && input.namespace !== undefined) continue;
        if (key === "TOKIMEKI_TOKEN" && input.token !== undefined) continue;
        if (key === "TOKIMEKI_SESSION" && input.session !== undefined) continue;
        if (key === "TOKIMEKI_SESSION_TOKEN" && input.sessionToken !== undefined) continue;
        delete merged[key];
      }
      warnings.push(
        "relay URL changed; previous host credentials were cleared unless supplied in this save",
      );
    }
    for (const key of CONFIG_WRITE_KEYS) {
      const value = values[key];
      if (value === undefined) continue;
      if (value.length === 0) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
    const credentialWrite =
      input.token !== undefined || input.sessionToken !== undefined || relayChanged;
    if (credentialWrite) {
      const lifecycleProvided =
        input.expiresAt !== undefined ||
        input.credentialKind !== undefined ||
        input.savedAt !== undefined;
      // A session-only save must not strip the lifecycle of a retained host
      // token; that would make readConfigFile treat an expired token as live.
      const lifecycle =
        input.token !== undefined ||
        relayChanged ||
        (namespaceChanged && input.token === undefined) ||
        lifecycleProvided
          ? buildLifecycle({
              expiresAt: input.expiresAt,
              credentialKind: input.credentialKind,
              savedAt: input.savedAt,
              now: (options.now ?? Date.now)(),
            })
          : readStoredLifecycle(existing);
      applyLifecycle(merged, lifecycle);
    }
    warnings.push(...atomicWriteJson(path, merged, platform));
    return { path, warnings };
  });
}

function mutateExistingUserConfig(
  mutate: (record: Record<string, unknown>) => void,
  options: PersistOptions,
): WriteResult {
  const platform = options.platform ?? process.platform;
  const path = configPath(options);
  const existing = readJsonObject(path, CONFIG_FILE_MAX_BYTES, platform);
  if (existing === null) return { path, warnings: [] };
  return withFileLock(path, () => {
    const current = readJsonObject(path, CONFIG_FILE_MAX_BYTES, platform) ?? {};
    mutate(current);
    const warnings = atomicWriteJson(path, current, platform);
    return { path, warnings };
  });
}

/** Remove legacy host identity keys from config.json, keeping the relay. */
export function clearLegacyHostIdentity(options: PersistOptions = {}): WriteResult {
  return mutateExistingUserConfig((record) => {
    for (const key of [
      "TOKIMEKI_TOKEN",
      "TOKIMEKI_MASTER_TOKEN",
      "TOKIMEKI_NAMESPACE",
      "TOKIMEKI_NAMESPACE_TOKEN",
      "TOKIMEKI_NAMESPACE_TOKENS",
    ]) {
      delete record[key];
    }
    applyLifecycle(record, undefined);
  }, options);
}

/** Clear session-bound fields after an active identity change. */
export function clearSessionState(options: PersistOptions = {}): WriteResult {
  return mutateExistingUserConfig((record) => {
    for (const key of [
      "TOKIMEKI_SESSION",
      "TOKIMEKI_SESSION_TOKEN",
      "TOKIMEKI_PASSCODE",
      "TOKIMEKI_ATTACH_URL",
    ]) {
      delete record[key];
    }
  }, options);
}

/** Clear every credential tied to the previous relay. */
export function clearRelayScopedSecrets(options: PersistOptions = {}): WriteResult {
  return mutateExistingUserConfig((record) => {
    for (const key of [
      "TOKIMEKI_SESSION",
      "TOKIMEKI_SESSION_TOKEN",
      "TOKIMEKI_PASSCODE",
      "TOKIMEKI_ATTACH_URL",
      "TOKIMEKI_TUNNEL_SECRET",
      "TOKIMEKI_COTURN_SECRET",
      "TOKIMEKI_TURN_API_TOKEN",
      "TOKIMEKI_TURN_CREDENTIAL",
    ]) {
      delete record[key];
    }
  }, options);
}

/** Read the full user config (callers treat it as the existing read layer). */
export function readUserConfigRaw(options: PersistOptions = {}): Record<string, unknown> | null {
  return readJsonObject(
    configPath(options),
    CONFIG_FILE_MAX_BYTES,
    options.platform ?? process.platform,
  );
}

function normalizeHistoryEntry(value: unknown, path: string): HistoryEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const relayUrl = record.relayUrl;
  const session = record.session;
  const lastUsedAt = record.lastUsedAt;
  if (typeof relayUrl !== "string" || relayUrl.length === 0) return null;
  if (typeof session !== "string" || session.length === 0) return null;
  if (typeof lastUsedAt !== "number" || !Number.isFinite(lastUsedAt)) return null;
  const namespace = typeof record.namespace === "string" ? record.namespace : undefined;
  const sessionToken =
    typeof record.sessionToken === "string" && record.sessionToken.length > 0
      ? record.sessionToken
      : undefined;
  const label = typeof record.label === "string" ? record.label : undefined;
  const lifecycle = readStoredLifecycle(record);
  void path;
  return {
    relayUrl,
    session,
    lastUsedAt,
    ...(namespace === undefined ? {} : { namespace }),
    ...(sessionToken === undefined ? {} : { sessionToken }),
    ...(label === undefined ? {} : { label }),
    ...lifecycle,
  };
}

export interface HistoryReadResult {
  readonly path: string;
  readonly entries: readonly HistoryEntry[];
  readonly warnings: readonly string[];
}

export function readHistory(options: PersistOptions = {}): HistoryReadResult {
  const platform = options.platform ?? process.platform;
  const path = historyPath(options);
  let stats: import("node:fs").Stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if (describeErrorCode(error) === "ENOENT") {
      return { path, entries: [], warnings: [] };
    }
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
  }
  if (stats.isSymbolicLink()) {
    throw new ConfigError(`${path} must not be a symbolic link`);
  }
  if (!stats.isFile()) {
    throw new ConfigError(`${path} is not a regular file`);
  }
  if (stats.size > MAX_HISTORY_BYTES) {
    throw new ConfigError(`${path} is larger than ${MAX_HISTORY_BYTES} bytes`);
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`${path} must contain valid JSON`);
  }
  let rawEntries: unknown[];
  if (Array.isArray(parsed)) {
    // Legacy top-level array format (pre-Config v1).
    rawEntries = parsed;
  } else if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    if ("v" in record && record.v !== undefined) {
      throw new ConfigError(`${path}: "v" is not allowed; use "version": 1`);
    }
    if (record.version !== undefined && record.version !== 1) {
      throw new ConfigError(`${path}: version must be 1 when present`);
    }
    if (!Array.isArray(record.entries)) {
      throw new ConfigError(`${path} must contain an entries array`);
    }
    rawEntries = record.entries;
  } else {
    throw new ConfigError(`${path} must contain a JSON object or array`);
  }
  const entries: HistoryEntry[] = [];
  for (const value of rawEntries) {
    const entry = normalizeHistoryEntry(value, path);
    if (entry !== null) entries.push(entry);
  }
  const warnings: string[] = [];
  if (entries.some((entry) => entry.sessionToken !== undefined)) {
    const verdict = checkSecretFilePermissions(stats.mode, platform);
    if (verdict === "insecure") {
      throw new ConfigError(
        `${path} must be 0600 when it contains session tokens (run: chmod 600 ${path})`,
      );
    }
    if (verdict === "not-enforced") {
      warnings.push(`history permissions are not enforced on Windows; keep ${path} private`);
    }
  }
  return { path, entries, warnings };
}

function sortAndLimit(entries: readonly HistoryEntry[]): HistoryEntry[] {
  return [...entries]
    .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
    .slice(0, HISTORY_MAX_ENTRIES);
}

/** Caller must hold the history lock. */
function writeHistoryEntriesLocked(
  entries: readonly HistoryEntry[],
  options: PersistOptions,
): WriteResult {
  const platform = options.platform ?? process.platform;
  const path = historyPath(options);
  const warnings = atomicWriteJson(path, { version: 1, entries: sortAndLimit(entries) }, platform);
  return { path, warnings };
}

function writeHistory(entries: readonly HistoryEntry[], options: PersistOptions): WriteResult {
  const path = historyPath(options);
  ensureParentDirectory(path);
  return withFileLock(path, () => writeHistoryEntriesLocked(entries, options));
}

/**
 * Insert/update a history entry. Dedupe key is relayUrl+session; the list is
 * LRU-capped at 20. `sessionToken` is optional and never a hosted Session JWT.
 */
export function addHistoryEntry(
  entry: Omit<HistoryEntry, "lastUsedAt" | "expiresAt" | "savedAt"> & {
    readonly lastUsedAt?: number;
    /** Epoch seconds or milliseconds. */
    readonly expiresAt?: number | null;
    /** Epoch seconds or milliseconds. */
    readonly savedAt?: number;
  },
  options: PersistOptions = {},
): WriteResult {
  if (
    entry.sessionToken !== undefined &&
    looksLikeJwt(entry.sessionToken) &&
    options.allowJwtSessionToken !== true
  ) {
    throw new ConfigError(
      "the session token looks like a hosted Session JWT; it must not be written to history",
    );
  }
  const path = historyPath(options);
  ensureParentDirectory(path);
  return withFileLock(path, () => {
    const existing = readHistory(options).entries;
    const lastUsedAt = entry.lastUsedAt ?? (options.now ?? Date.now)();
    const filtered = existing.filter(
      (item) => !(item.relayUrl === entry.relayUrl && item.session === entry.session),
    );
    const lifecycle = buildLifecycle({
      expiresAt: entry.expiresAt,
      credentialKind: entry.credentialKind,
      savedAt: entry.savedAt,
      now: lastUsedAt,
    });
    const next: HistoryEntry = {
      relayUrl: entry.relayUrl,
      session: entry.session,
      lastUsedAt,
      ...(entry.namespace === undefined ? {} : { namespace: entry.namespace }),
      ...(entry.sessionToken === undefined ? {} : { sessionToken: entry.sessionToken }),
      ...(entry.label === undefined ? {} : { label: entry.label }),
      ...(lifecycle ?? {}),
    };
    return writeHistoryEntriesLocked([next, ...filtered], options);
  });
}

export function removeHistoryEntry(
  session: string,
  options: PersistOptions & { readonly relayUrl?: string } = {},
): WriteResult {
  const path = historyPath(options);
  ensureParentDirectory(path);
  return withFileLock(path, () => {
    const existing = readHistory(options).entries;
    const filtered = existing.filter(
      (item) =>
        !(
          item.session === session &&
          (options.relayUrl === undefined || item.relayUrl === options.relayUrl)
        ),
    );
    return writeHistoryEntriesLocked(filtered, options);
  });
}

export function clearHistory(options: PersistOptions = {}): WriteResult {
  return writeHistory([], options);
}

/**
 * Remove saved credentials and their lifecycle metadata. Relay URL, namespace,
 * and session id stay. Does not create a file that was not already there.
 */
export function purgeUserConfig(options: PersistOptions = {}): WriteResult {
  const platform = options.platform ?? process.platform;
  const path = configPath(options);
  try {
    lstatSync(path);
  } catch (error) {
    if (describeErrorCode(error) === "ENOENT") return { path, warnings: [] };
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
  }
  return withFileLock(path, () => {
    const warnings: string[] = [];
    let current: Record<string, unknown> = {};
    try {
      current = readJsonObject(path, CONFIG_FILE_MAX_BYTES, platform) ?? {};
    } catch (error) {
      // purge --yes must still remove secrets from a corrupt/insecure file.
      warnings.push(
        `${path} could not be parsed (${error instanceof Error ? error.message : "unknown error"}); replacing it with an empty config`,
      );
    }
    const merged: Record<string, unknown> = { ...current };
    for (const key of PURGEABLE_CONFIG_KEYS) delete merged[key];
    applyLifecycle(merged, undefined);
    warnings.push(...atomicWriteJson(path, merged, platform));
    return { path, warnings };
  });
}

export interface HistoryPurgeResult extends WriteResult {
  readonly removedEntries: number;
  readonly strippedTokens: number;
}

/**
 * Drop expired history entries and remove opaque session tokens from the rest.
 * Session names and relay URLs stay. Requires the caller to have confirmed.
 */
export function purgeHistory(options: PersistOptions = {}): HistoryPurgeResult {
  const path = historyPath(options);
  try {
    lstatSync(path);
  } catch (error) {
    if (describeErrorCode(error) === "ENOENT") {
      return { path, warnings: [], removedEntries: 0, strippedTokens: 0 };
    }
    throw new ConfigError(`unable to read ${path}: ${describeErrorCode(error)}`);
  }
  const now = (options.now ?? Date.now)();
  return withFileLock(path, () => {
    let existing: readonly HistoryEntry[] = [];
    const warnings: string[] = [];
    try {
      existing = readHistory(options).entries;
    } catch (error) {
      warnings.push(
        `${path} could not be parsed (${error instanceof Error ? error.message : "unknown error"}); replacing it with an empty history`,
      );
    }
    let removedEntries = 0;
    let strippedTokens = 0;
    const kept: HistoryEntry[] = [];
    for (const entry of existing) {
      if (isExpired(entry.expiresAt, now)) {
        removedEntries += 1;
        continue;
      }
      if (entry.sessionToken !== undefined) strippedTokens += 1;
      const {
        sessionToken: _sessionToken,
        expiresAt: _expiresAt,
        credentialKind: _credentialKind,
        savedAt: _savedAt,
        ...rest
      } = entry;
      kept.push(rest);
    }
    const written = writeHistoryEntriesLocked(kept, options);
    return {
      ...written,
      warnings: [...warnings, ...written.warnings],
      removedEntries,
      strippedTokens,
    };
  });
}
