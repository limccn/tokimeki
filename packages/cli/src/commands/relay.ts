/**
 * `tokimeki relay ...` — manage the line-oriented credential store.
 *
 * All output is redacted: token values are never printed. `refresh` performs
 * an explicit whoami and updates only non-secret metadata.
 */

import { ConfigError } from "../config.js";
import {
  CREDENTIALS_MAX_BYTES,
  type CredentialEntry,
  findCredential,
} from "../config-v1/credentials.js";
import {
  importStoredCredentials,
  listStoredCredentials,
  migrateLegacyHostIdentity,
  purgeStoredCredentials,
  removeStoredCredential,
  setActiveStoredCredential,
  updateStoredCredentialMetadata,
} from "../config-v1/operations.js";
import type { RelayStateEntry } from "../config-v1/relay-state.js";
import { readCredentialStore } from "../config-v1/store.js";
import { DEFAULT_TOKIAPI_ORIGIN, normalizeProviderOrigin } from "../onboarding/tokiapi.js";
import {
  clearLegacyHostIdentity,
  clearRelayScopedSecrets,
  clearSessionState,
  type PersistOptions,
  readPrivateTextFile,
} from "../persist.js";
import { probeHostToken } from "./login.js";

export interface RelayCommandDeps {
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout: NodeJS.WriteStream;
  readonly stderr: NodeJS.WriteStream;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

function options(deps: RelayCommandDeps): PersistOptions & {
  readonly platform: NodeJS.Platform;
} {
  return {
    platform: deps.platform ?? process.platform,
    ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
}

/**
 * Migrate the legacy config.json host triple before a mutating relay command.
 * Read-only list/current never migrate; purge deliberately skips migration.
 */
function migrateForWrite(deps: RelayCommandDeps): readonly string[] {
  return migrateLegacyHostIdentity(options(deps))?.warnings ?? [];
}

function writeLine(stream: NodeJS.WriteStream, line: string): void {
  try {
    stream.write(`${line}\n`);
  } catch {
    // best effort
  }
}

function writeWarnings(deps: RelayCommandDeps, warnings: readonly string[]): void {
  for (const warning of warnings) writeLine(deps.stderr, `[tokimeki] warn: ${warning}`);
}

function formatEntry(
  entry: Pick<CredentialEntry, "selector" | "namespace" | "relayUrl" | "alias">,
  metadata: RelayStateEntry | undefined,
  active: boolean,
): string {
  return [
    active ? "*" : " ",
    entry.selector,
    `namespace=${entry.namespace}`,
    `relay=${entry.relayUrl}`,
    ...(entry.alias === null ? [] : [`alias=${entry.alias}`]),
    ...(metadata?.credentialKind === undefined ? [] : [`kind=${metadata.credentialKind}`]),
    ...(metadata?.shareProvider === undefined ? [] : [`share=${metadata.shareProvider}`]),
    ...(metadata?.expiresAt === undefined ? [] : [`expires=${metadata.expiresAt}`]),
  ].join("  ");
}

export function runRelayList(deps: RelayCommandDeps): number {
  try {
    const result = listStoredCredentials(options(deps));
    writeWarnings(deps, result.warnings);
    if (result.credentials.length === 0) {
      writeLine(deps.stdout, "no saved relay credentials");
      return 0;
    }
    for (const entry of result.credentials) {
      writeLine(deps.stdout, formatEntry(entry, entry.metadata, entry.active));
    }
    return 0;
  } catch (error) {
    return relayError(deps, error);
  }
}

export function runRelayCurrent(deps: RelayCommandDeps): number {
  try {
    const result = listStoredCredentials(options(deps));
    writeWarnings(deps, result.warnings);
    const active = result.credentials.find((entry) => entry.active);
    if (active === undefined) {
      writeLine(deps.stdout, "no active relay credential");
      return 0;
    }
    writeLine(deps.stdout, formatEntry(active, active.metadata, true));
    return 0;
  } catch (error) {
    return relayError(deps, error);
  }
}

interface IdentityKey {
  readonly relayUrl: string;
  readonly namespace: string;
}

function activeIdentity(deps: RelayCommandDeps): IdentityKey | null {
  const result = listStoredCredentials(options(deps));
  // A single credential is used implicitly when relay.json has no active
  // marker (or is missing). Treat it as the previous identity so switching
  // relays/namespaces still clears stale session state.
  const active =
    result.credentials.find((entry) => entry.active) ??
    (result.credentials.length === 1 ? result.credentials[0] : undefined);
  return active === undefined ? null : { relayUrl: active.relayUrl, namespace: active.namespace };
}

function invalidateAgainst(
  deps: RelayCommandDeps,
  previous: IdentityKey | null,
  target: IdentityKey,
): readonly string[] {
  if (previous === null) return [];
  if (previous.relayUrl === target.relayUrl && previous.namespace === target.namespace) {
    return [];
  }
  if (previous.relayUrl !== target.relayUrl) {
    return clearRelayScopedSecrets(options(deps)).warnings;
  }
  return clearSessionState(options(deps)).warnings;
}

export function runRelayUse(name: string, deps: RelayCommandDeps): number {
  try {
    const migrationWarnings = migrateForWrite(deps);
    const credentials = readCredentialStore(options(deps));
    const target = findCredential(credentials.document.entries, name);
    if (target === undefined) {
      throw new ConfigError(`unknown credential selector: ${name}`);
    }
    const warnings = invalidateAgainst(deps, activeIdentity(deps), target);
    const result = setActiveStoredCredential(name, options(deps));
    writeWarnings(deps, [...migrationWarnings, ...warnings, ...result.warnings]);
    writeLine(deps.stdout, `active relay: ${name}`);
    return 0;
  } catch (error) {
    return relayError(deps, error);
  }
}

export function runRelayRemove(name: string, deps: RelayCommandDeps): number {
  try {
    const migrationWarnings = migrateForWrite(deps);
    const result = listStoredCredentials(options(deps));
    const entry = findCredential(readCredentialStore(options(deps)).document.entries, name);
    if (entry === undefined) {
      throw new ConfigError(`unknown credential selector: ${name}`);
    }
    const target = result.credentials.find((item) => item.selector === entry.selector);
    const warnings =
      target?.active === true
        ? [
            ...clearSessionState(options(deps)).warnings,
            ...clearRelayScopedSecrets(options(deps)).warnings,
          ]
        : [];
    const removed = removeStoredCredential(name, options(deps));
    writeWarnings(deps, [...migrationWarnings, ...warnings, ...removed.warnings]);
    writeLine(deps.stdout, `removed relay credential: ${name}`);
    return 0;
  } catch (error) {
    return relayError(deps, error);
  }
}

export interface ImportRelayOptions {
  readonly use?: string;
  readonly refresh?: boolean;
  /** Optional provider metadata for imported lines; defaults to none. */
  readonly provider?: "tokiapi" | "none";
}

export async function runRelayImport(
  file: string,
  importOptions: ImportRelayOptions,
  deps: RelayCommandDeps,
): Promise<number> {
  try {
    const platform = deps.platform ?? process.platform;
    const source = readPrivateTextFile(file, CREDENTIALS_MAX_BYTES, platform);
    if (source === null) throw new ConfigError(`credential file not found: ${file}`);
    const migrationWarnings = migrateForWrite(deps);
    const previous = activeIdentity(deps);
    const provider = importOptions.provider;
    let tokiapiOrigin: string | null = null;
    if (provider === "tokiapi") {
      try {
        tokiapiOrigin = normalizeProviderOrigin(
          deps.env?.TOKIMEKI_TOKIAPI_URL ?? DEFAULT_TOKIAPI_ORIGIN,
        );
      } catch (error) {
        throw new ConfigError(
          `TOKIMEKI_TOKIAPI_URL is invalid: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
    }
    const imported = importStoredCredentials(source.text, {
      ...options(deps),
      ...(provider === undefined ? {} : { shareProvider: provider }),
      ...(tokiapiOrigin === null ? {} : { tokiapiOrigin }),
      ...(importOptions.use === undefined ? {} : { useSelector: importOptions.use }),
    });
    writeWarnings(deps, [...migrationWarnings, ...imported.warnings]);
    if (importOptions.use !== undefined) {
      const target = findCredential(
        readCredentialStore(options(deps)).document.entries,
        importOptions.use,
      );
      if (target !== undefined) {
        writeWarnings(deps, invalidateAgainst(deps, previous, target));
      }
    }
    writeLine(
      deps.stdout,
      `imported relay credentials: ${imported.added} added, ${imported.updated} updated`,
    );
    if (importOptions.refresh === true) {
      return await runRelayRefresh(importOptions.use, deps);
    }
    return 0;
  } catch (error) {
    return relayError(deps, error);
  }
}

function toIso(expiresAt: number | null): string | undefined {
  if (expiresAt === null) return undefined;
  const milliseconds = expiresAt < 1_000_000_000_000 ? expiresAt * 1000 : expiresAt;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export async function runRelayRefresh(
  name: string | undefined,
  deps: RelayCommandDeps,
): Promise<number> {
  try {
    const migrationWarnings = migrateForWrite(deps);
    writeWarnings(deps, migrationWarnings);
    const credentials = readCredentialStore(options(deps));
    const target =
      name === undefined ? undefined : findCredential(credentials.document.entries, name);
    const selected =
      name === undefined ? credentials.document.entries : target === undefined ? [] : [target];
    if (selected.length === 0) {
      throw new ConfigError(
        name === undefined ? "no credentials to refresh" : `unknown credential selector: ${name}`,
      );
    }
    let failures = 0;
    const fetchImpl = deps.fetchImpl ?? fetch;
    for (const entry of selected) {
      const probe = await probeHostToken(entry.relayUrl, entry.token, fetchImpl);
      if (!probe.ok) {
        failures += 1;
        writeLine(deps.stderr, `[tokimeki] warn: ${entry.selector}: ${probe.message}`);
        continue;
      }
      if (probe.namespace !== null && probe.namespace !== entry.namespace) {
        failures += 1;
        writeLine(
          deps.stderr,
          `[tokimeki] warn: ${entry.selector}: relay namespace ${probe.namespace} does not match ${entry.namespace}`,
        );
        continue;
      }
      const expiresAt = toIso(probe.expiresAt);
      const updated = updateStoredCredentialMetadata(
        entry.selector,
        {
          credentialKind: probe.authMode === "jwt" ? "host-jwt" : "namespace-token",
          ...(expiresAt === undefined ? {} : { expiresAt }),
          lastUsedAt: new Date((deps.now ?? Date.now)()).toISOString(),
        },
        options(deps),
      );
      writeWarnings(deps, updated.warnings);
      writeLine(
        deps.stdout,
        `refreshed ${entry.selector}: auth=${probe.authMode}` +
          (expiresAt === undefined ? "" : ` expires=${expiresAt}`),
      );
    }
    return failures === 0 ? 0 : 1;
  } catch (error) {
    return relayError(deps, error);
  }
}

export function runRelayPurge(confirmed: boolean, deps: RelayCommandDeps): number {
  try {
    if (!confirmed) {
      writeLine(
        deps.stderr,
        "[tokimeki] error: relay purge removes saved host credentials; rerun with --yes",
      );
      return 2;
    }
    // Purge the authoritative credential store first so a corrupt config.json
    // cannot block removal of the actual host secrets.
    const warnings = [
      ...purgeStoredCredentials(options(deps)).warnings,
      ...clearSessionState(options(deps)).warnings,
      ...clearRelayScopedSecrets(options(deps)).warnings,
      ...clearLegacyHostIdentity(options(deps)).warnings,
    ];
    writeWarnings(deps, warnings);
    writeLine(deps.stdout, "purged saved relay credentials and active index");
    return 0;
  } catch (error) {
    return relayError(deps, error);
  }
}

function relayError(deps: RelayCommandDeps, error: unknown): number {
  const message = error instanceof Error ? error.message : "relay command failed";
  writeLine(deps.stderr, `[tokimeki] error: ${message}`);
  return error instanceof ConfigError ? 2 : 1;
}

/** Re-export for CLI wiring/tests. */
export type { CredentialEntry };
