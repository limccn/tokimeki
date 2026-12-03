/**
 * Safe file access for the config-v1 credential and relay index files.
 *
 * Credentials are authoritative secrets; relay.json is a rebuildable
 * non-secret index. No file is created by read paths.
 */

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { ConfigError } from "../config.js";
import {
  type PersistOptions,
  readPrivateTextFile,
  type WriteResult,
  withPersistFileLock,
  writePrivateTextFile,
} from "../persist.js";
import {
  CREDENTIALS_FILE_NAME,
  CREDENTIALS_MAX_BYTES,
  type CredentialDocument,
  parseCredentialsDocument,
  serializeCredentialsDocument,
} from "./credentials.js";
import {
  emptyRelayState,
  parseRelayState,
  RELAY_STATE_FILE_NAME,
  RELAY_STATE_MAX_BYTES,
  type RelayState,
} from "./relay-state.js";

function userDir(options: PersistOptions): string {
  return join(options.homeDir ?? homedir(), ".tokimeki");
}

function permissionVerdict(
  mode: number,
  platform: NodeJS.Platform,
): "ok" | "insecure" | "not-enforced" {
  if (platform === "win32") return "not-enforced";
  return (mode & 0o077) === 0 ? "ok" : "insecure";
}

export function credentialsPath(options: PersistOptions = {}): string {
  return join(userDir(options), CREDENTIALS_FILE_NAME);
}

export function relayStatePath(options: PersistOptions = {}): string {
  return join(userDir(options), RELAY_STATE_FILE_NAME);
}

export interface CredentialStoreRead {
  readonly path: string;
  readonly exists: boolean;
  readonly document: CredentialDocument;
  readonly warnings: readonly string[];
}

export function readCredentialStore(options: PersistOptions = {}): CredentialStoreRead {
  const platform = options.platform ?? process.platform;
  const path = credentialsPath(options);
  const file = readPrivateTextFile(path, CREDENTIALS_MAX_BYTES, platform);
  if (file === null) {
    return {
      path,
      exists: false,
      document: parseCredentialsDocument("", path),
      warnings: [],
    };
  }
  const verdict = permissionVerdict(file.mode, platform);
  if (verdict === "insecure") {
    throw new ConfigError(
      `${path} must be 0600 when it contains credentials (run: chmod 600 ${path})`,
    );
  }
  const warnings =
    verdict === "not-enforced"
      ? [`${path} permissions are not enforced on Windows; keep it private`]
      : [];
  return {
    path,
    exists: true,
    document: parseCredentialsDocument(file.text, path),
    warnings,
  };
}

export function writeCredentialStore(
  document: CredentialDocument,
  options: PersistOptions = {},
): WriteResult {
  const platform = options.platform ?? process.platform;
  const path = credentialsPath(options);
  const warnings = writePrivateTextFile(path, serializeCredentialsDocument(document), platform);
  return { path, warnings };
}

export interface RelayStateRead {
  readonly path: string;
  readonly exists: boolean;
  readonly state: RelayState;
  readonly warnings: readonly string[];
  readonly corrupt: boolean;
}

export function readRelayStateStore(options: PersistOptions = {}): RelayStateRead {
  const platform = options.platform ?? process.platform;
  const path = relayStatePath(options);
  const file = readPrivateTextFile(path, RELAY_STATE_MAX_BYTES, platform);
  if (file === null) {
    return { path, exists: false, state: emptyRelayState(), warnings: [], corrupt: false };
  }
  const warnings: string[] = [];
  const verdict = permissionVerdict(file.mode, platform);
  if (verdict === "insecure") {
    warnings.push(`${path} should be 0600; relay.json contains no tokens but keep it private`);
  } else if (verdict === "not-enforced") {
    warnings.push(`${path} permissions are not enforced on Windows; keep it private`);
  }
  try {
    return {
      path,
      exists: true,
      state: parseRelayState(file.text, path),
      warnings,
      corrupt: false,
    };
  } catch (error) {
    warnings.push(
      `${path} is invalid (${error instanceof Error ? error.message : "unknown error"}); ignoring relay metadata`,
    );
    return { path, exists: true, state: emptyRelayState(), warnings, corrupt: true };
  }
}

export function writeRelayStateStore(state: RelayState, options: PersistOptions = {}): WriteResult {
  const platform = options.platform ?? process.platform;
  const path = relayStatePath(options);
  const warnings = writePrivateTextFile(path, `${JSON.stringify(state, null, 2)}\n`, platform);
  return { path, warnings };
}

/** Serialize a cross-file credentials/relay.json mutation. */
export function withConfigV1Lock<T>(options: PersistOptions, action: () => T): T {
  const dir = userDir(options);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new ConfigError(
      `unable to create ${dir}: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`,
    );
  }
  return withPersistFileLock(join(dir, ".lock"), action);
}
