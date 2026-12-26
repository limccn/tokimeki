/**
 * High-level config-v1 mutations. All cross-file writes take the config-v1
 * lock; credentials are authoritative and relay.json is rebuilt/reconciled.
 */

import { ConfigError, normalizeRelayBaseUrl } from "../config.js";
import { epochToIso, isExpired, readStoredLifecycle } from "../credential-lifecycle.js";
import type { PersistOptions, WriteResult } from "../persist.js";
import { clearLegacyHostIdentity, readUserConfigRaw } from "../persist.js";
import {
  type CredentialEntry,
  findCredential,
  findCredentialByRelayNamespace,
  parseCredentialsDocument,
  removeCredential,
  upsertCredential,
} from "./credentials.js";
import {
  emptyRelayState,
  type HostCredentialKind,
  type RelayState,
  type RelayStateEntry,
  reconcileRelayState,
  type ShareProvider,
} from "./relay-state.js";
import {
  readCredentialStore,
  readRelayStateStore,
  withConfigV1Lock,
  writeCredentialStore,
  writeRelayStateStore,
} from "./store.js";

export interface StoredCredentialInput {
  readonly namespace: string;
  readonly token: string;
  readonly relayUrl: string;
  readonly alias?: string | null;
  readonly credentialKind?: HostCredentialKind;
  readonly shareProvider?: ShareProvider;
  readonly tokiapiOrigin?: string | null;
  readonly expiresAt?: string | number | null;
  readonly savedAt?: string | number | null;
  /** Default true; false keeps the current active selector. */
  readonly active?: boolean;
}

export interface StoredCredentialWriteResult extends WriteResult {
  readonly credentialPath: string;
  readonly relayStatePath: string;
  readonly entry: CredentialEntry;
  readonly metadata: RelayStateEntry;
}

function toIso(value: string | number | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return epochToIso(value) ?? undefined;
  return Number.isNaN(Date.parse(value)) ? undefined : new Date(value).toISOString();
}

function nowIso(options: PersistOptions): string {
  return new Date((options.now ?? Date.now)()).toISOString();
}

function metadataFor(
  entry: CredentialEntry,
  input: {
    credentialKind?: HostCredentialKind;
    shareProvider?: ShareProvider;
    tokiapiOrigin?: string | null;
    expiresAt?: string | number | null;
    savedAt?: string | number | null;
  },
  now: string,
): RelayStateEntry {
  return {
    namespace: entry.namespace,
    relayUrl: entry.relayUrl,
    ...(entry.alias === null ? {} : { alias: entry.alias }),
    ...(input.credentialKind === undefined ? {} : { credentialKind: input.credentialKind }),
    ...(input.shareProvider === undefined ? {} : { shareProvider: input.shareProvider }),
    ...(input.tokiapiOrigin === undefined || input.tokiapiOrigin === null
      ? {}
      : { tokiapiOrigin: input.tokiapiOrigin }),
    ...(toIso(input.expiresAt) === undefined ? {} : { expiresAt: toIso(input.expiresAt) }),
    savedAt: toIso(input.savedAt) ?? now,
    lastUsedAt: now,
  };
}

export function upsertStoredCredential(
  input: StoredCredentialInput,
  options: PersistOptions = {},
): StoredCredentialWriteResult {
  return withConfigV1Lock(options, () => {
    const credentials = readCredentialStore(options);
    const relayState = readRelayStateStore(options);
    const document = upsertCredential(credentials.document, input);
    const entry = findCredentialByRelayNamespace(
      document.entries,
      normalizeRelayBaseUrl(input.relayUrl.trim()),
      input.namespace.trim(),
    );
    if (entry === undefined) throw new ConfigError("credential was not written");
    const now = nowIso(options);
    let state = reconcileRelayState(relayState.state, document.entries);
    const previous = state.entries[entry.selector];
    const metadata = metadataFor(
      entry,
      {
        credentialKind: input.credentialKind ?? previous?.credentialKind,
        shareProvider: input.shareProvider ?? previous?.shareProvider,
        tokiapiOrigin:
          input.tokiapiOrigin === undefined ? previous?.tokiapiOrigin : input.tokiapiOrigin,
        expiresAt: input.expiresAt === undefined ? previous?.expiresAt : input.expiresAt,
        savedAt: input.savedAt ?? previous?.savedAt,
      },
      now,
    );
    state = {
      ...state,
      ...(input.active === false
        ? state.active === undefined
          ? {}
          : { active: state.active }
        : { active: entry.selector }),
      entries: { ...state.entries, [entry.selector]: metadata },
    };
    const credentialWrite = writeCredentialStore(document, options);
    const relayWrite = writeRelayStateStore(state, options);
    return {
      path: credentialWrite.path,
      credentialPath: credentialWrite.path,
      relayStatePath: relayWrite.path,
      entry,
      metadata,
      warnings: [
        ...credentials.warnings,
        ...relayState.warnings,
        ...credentialWrite.warnings,
        ...relayWrite.warnings,
      ],
    };
  });
}

export interface ImportResult extends WriteResult {
  readonly credentialPath: string;
  readonly relayStatePath: string;
  readonly added: number;
  readonly updated: number;
}

export function importStoredCredentials(
  text: string,
  options: PersistOptions & {
    readonly useSelector?: string;
    readonly shareProvider?: ShareProvider;
    readonly tokiapiOrigin?: string | null;
  } = {},
): ImportResult {
  const imported = parseCredentialsDocument(text, "import");
  return withConfigV1Lock(options, () => {
    const credentials = readCredentialStore(options);
    const relayState = readRelayStateStore(options);
    let document = credentials.document;
    let added = 0;
    let updated = 0;
    const now = nowIso(options);
    const previous = new Set(
      document.entries.map((entry) => `${entry.relayUrl}\u0000${entry.namespace}`),
    );
    for (const entry of imported.entries) {
      const existed = previous.has(`${entry.relayUrl}\u0000${entry.namespace}`);
      document = upsertCredential(document, {
        namespace: entry.namespace,
        token: entry.token,
        relayUrl: entry.relayUrl,
        ...(entry.alias === null ? {} : { alias: entry.alias }),
      });
      if (existed) updated += 1;
      else added += 1;
    }
    let state = reconcileRelayState(relayState.state, document.entries);
    for (const importedEntry of imported.entries) {
      const entry = findCredentialByRelayNamespace(
        document.entries,
        importedEntry.relayUrl,
        importedEntry.namespace,
      );
      if (entry === undefined) throw new ConfigError("imported credential was not written");
      const prior = state.entries[entry.selector];
      const metadata = metadataFor(
        entry,
        {
          credentialKind: prior?.credentialKind,
          shareProvider: options.shareProvider ?? prior?.shareProvider,
          tokiapiOrigin:
            options.tokiapiOrigin === undefined ? prior?.tokiapiOrigin : options.tokiapiOrigin,
          expiresAt: prior?.expiresAt,
          savedAt: now,
        },
        now,
      );
      state = { ...state, entries: { ...state.entries, [entry.selector]: metadata } };
    }
    if (options.useSelector !== undefined) {
      const target = findCredential(document.entries, options.useSelector);
      if (target === undefined) {
        throw new ConfigError(`unknown credential selector: ${options.useSelector}`);
      }
      state = { ...state, active: target.selector };
    }
    const credentialWrite = writeCredentialStore(document, options);
    const relayWrite = writeRelayStateStore(state, options);
    return {
      path: credentialWrite.path,
      credentialPath: credentialWrite.path,
      relayStatePath: relayWrite.path,
      added,
      updated,
      warnings: [
        ...credentials.warnings,
        ...relayState.warnings,
        ...credentialWrite.warnings,
        ...relayWrite.warnings,
      ],
    };
  });
}

export function updateStoredCredentialMetadata(
  selector: string,
  metadata: Partial<RelayStateEntry>,
  options: PersistOptions = {},
): { path: string; warnings: readonly string[] } {
  return withConfigV1Lock(options, () => {
    const credentials = readCredentialStore(options);
    const relayState = readRelayStateStore(options);
    const entry = findCredential(credentials.document.entries, selector);
    if (entry === undefined) {
      throw new ConfigError(`unknown credential selector: ${selector}`);
    }
    const state = reconcileRelayState(relayState.state, credentials.document.entries);
    const current = state.entries[entry.selector] ?? {
      namespace: entry.namespace,
      relayUrl: entry.relayUrl,
      ...(entry.alias === null ? {} : { alias: entry.alias }),
    };
    const credentialKind = metadata.credentialKind ?? current.credentialKind;
    const shareProvider = metadata.shareProvider ?? current.shareProvider;
    const tokiapiOrigin = metadata.tokiapiOrigin ?? current.tokiapiOrigin;
    const expiresAt = metadata.expiresAt ?? current.expiresAt;
    const savedAt = metadata.savedAt ?? current.savedAt;
    const lastUsedAt = metadata.lastUsedAt ?? current.lastUsedAt;
    const next: RelayStateEntry = {
      namespace: entry.namespace,
      relayUrl: entry.relayUrl,
      ...(entry.alias === null ? {} : { alias: entry.alias }),
      ...(credentialKind === undefined ? {} : { credentialKind }),
      ...(shareProvider === undefined ? {} : { shareProvider }),
      ...(tokiapiOrigin === undefined ? {} : { tokiapiOrigin }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(savedAt === undefined ? {} : { savedAt }),
      ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    };
    const written = writeRelayStateStore(
      { ...state, entries: { ...state.entries, [entry.selector]: next } },
      options,
    );
    return {
      path: written.path,
      warnings: [...credentials.warnings, ...relayState.warnings, ...written.warnings],
    };
  });
}

export function setActiveStoredCredential(
  selector: string,
  options: PersistOptions = {},
): { path: string; warnings: readonly string[] } {
  return withConfigV1Lock(options, () => {
    const credentials = readCredentialStore(options);
    const relayState = readRelayStateStore(options);
    const entry = findCredential(credentials.document.entries, selector);
    if (entry === undefined) {
      throw new ConfigError(`unknown credential selector: ${selector}`);
    }
    const state = reconcileRelayState(relayState.state, credentials.document.entries);
    const lastUsedAt = new Date(options.now?.() ?? Date.now()).toISOString();
    const existingMeta = state.entries[entry.selector];
    const written = writeRelayStateStore(
      {
        ...state,
        active: entry.selector,
        entries: {
          ...state.entries,
          [entry.selector]: {
            namespace: entry.namespace,
            relayUrl: entry.relayUrl,
            ...(existingMeta ?? {}),
            lastUsedAt,
          },
        },
      },
      options,
    );
    return {
      path: written.path,
      warnings: [...credentials.warnings, ...relayState.warnings, ...written.warnings],
    };
  });
}

export function removeStoredCredential(
  selector: string,
  options: PersistOptions = {},
): WriteResult {
  return withConfigV1Lock(options, () => {
    const credentials = readCredentialStore(options);
    const relayState = readRelayStateStore(options);
    const entry = findCredential(credentials.document.entries, selector);
    if (entry === undefined) {
      throw new ConfigError(`unknown credential selector: ${selector}`);
    }
    const document = removeCredential(credentials.document, entry.selector);
    let state = reconcileRelayState(relayState.state, document.entries);
    if (state.active === entry.selector) {
      const { active: _active, ...withoutActive } = state;
      state = withoutActive as RelayState;
    }
    const credentialWrite = writeCredentialStore(document, options);
    const relayWrite = writeRelayStateStore(state, options);
    return {
      path: credentialWrite.path,
      warnings: [
        ...credentials.warnings,
        ...relayState.warnings,
        ...credentialWrite.warnings,
        ...relayWrite.warnings,
      ],
    };
  });
}

export function purgeStoredCredentials(options: PersistOptions = {}): WriteResult {
  return withConfigV1Lock(options, () => {
    // Deliberately do not parse the existing file: purge must recover from a
    // malformed credentials file, which would otherwise block every command.
    const document = parseCredentialsDocument("", "credentials");
    const credentialWrite = writeCredentialStore(document, options);
    const relayWrite = writeRelayStateStore(emptyRelayState(), options);
    return {
      path: credentialWrite.path,
      warnings: [...credentialWrite.warnings, ...relayWrite.warnings],
    };
  });
}

export interface ListedCredential {
  readonly selector: string;
  readonly namespace: string;
  readonly relayUrl: string;
  readonly alias: string | null;
  readonly metadata?: RelayStateEntry;
  readonly active: boolean;
}

export function listStoredCredentials(options: PersistOptions = {}): {
  readonly path: string;
  readonly relayStatePath: string;
  readonly credentials: readonly ListedCredential[];
  readonly warnings: readonly string[];
} {
  const credentials = readCredentialStore(options);
  const relayState = readRelayStateStore(options);
  const state = reconcileRelayState(relayState.state, credentials.document.entries);
  return {
    path: credentials.path,
    relayStatePath: relayState.path,
    credentials: credentials.document.entries.map((entry) => ({
      selector: entry.selector,
      namespace: entry.namespace,
      relayUrl: entry.relayUrl,
      alias: entry.alias,
      ...(state.entries[entry.selector] === undefined
        ? {}
        : { metadata: state.entries[entry.selector] }),
      active: state.active === entry.selector,
    })),
    warnings: [...credentials.warnings, ...relayState.warnings],
  };
}

/**
 * Migrate the legacy flat three keys into a credential file. Called only from
 * explicit write paths, never from read-only resolution.
 */
export function migrateLegacyHostIdentity(options: PersistOptions = {}): WriteResult | null {
  const raw = readUserConfigRaw(options);
  if (raw === null) return null;
  const relayUrl = raw.TOKIMEKI_RELAY_URL;
  const token = raw.TOKIMEKI_TOKEN;
  const namespace = raw.TOKIMEKI_NAMESPACE;
  if (
    typeof relayUrl !== "string" ||
    relayUrl.length === 0 ||
    typeof token !== "string" ||
    token.length === 0 ||
    typeof namespace !== "string" ||
    namespace.length === 0
  ) {
    return null;
  }
  const lifecycle = readStoredLifecycle(raw);
  if (isExpired(lifecycle.expiresAt, (options.now ?? Date.now)())) {
    // Read paths already ignore the expired token. Migrating it would revive
    // it as an active credential after the legacy keys are removed.
    return null;
  }
  const written = upsertStoredCredential(
    {
      relayUrl,
      token,
      namespace,
      shareProvider: "none",
      ...(lifecycle.expiresAt === undefined ? {} : { expiresAt: lifecycle.expiresAt }),
      ...(lifecycle.credentialKind === "host-jwt" ||
      lifecycle.credentialKind === "namespace-token" ||
      lifecycle.credentialKind === "static-namespace"
        ? { credentialKind: lifecycle.credentialKind }
        : {}),
      ...(lifecycle.savedAt === undefined ? {} : { savedAt: lifecycle.savedAt }),
    },
    options,
  );
  clearLegacyHostIdentity(options);
  return written;
}
