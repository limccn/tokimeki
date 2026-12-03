/**
 * Apply the stored host credential layer on top of `resolveConfigEnv`.
 *
 * Stored credentials are above legacy config.json keys but below explicit
 * env / --config / TOKIMEKI_CONFIG credentials.
 */

import { ConfigError, normalizeRelayBaseUrl } from "../config.js";
import type { ConfigLayerSource, ResolvedConfigEnv } from "../config-file.js";
import type { PersistOptions } from "../persist.js";
import { findCredential } from "./credentials.js";
import { type RelayStateEntry, reconcileRelayState } from "./relay-state.js";
import { readCredentialStore, readRelayStateStore } from "./store.js";

export interface StoredHostCredential {
  readonly selector: string;
  readonly namespace: string;
  readonly relayUrl: string;
  readonly metadata?: RelayStateEntry;
}

export interface AppliedHostCredential {
  readonly env: NodeJS.ProcessEnv;
  readonly credential: StoredHostCredential | null;
  readonly warnings: readonly string[];
}

const HIGHER_LAYERS: readonly ConfigLayerSource[] = ["environment", "config-file", "envelope"];

/**
 * Select a credential from `~/.tokimeki/credentials` / `relay.json`.
 * Explicit env / --config / TOKIMEKI_CONFIG credentials win and skip the
 * store entirely.
 */
export function applyStoredHostCredential(
  resolved: ResolvedConfigEnv,
  processEnv: NodeJS.ProcessEnv,
  options: PersistOptions & { readonly enabled?: boolean } = {},
): AppliedHostCredential {
  const warnings = [...resolved.warnings];
  if (options.enabled === false || HIGHER_LAYERS.includes(resolved.hostCredentialSource)) {
    return { env: resolved.env, credential: null, warnings };
  }

  const credentials = readCredentialStore(options);
  warnings.push(...credentials.warnings);
  const relayState = readRelayStateStore(options);
  warnings.push(...relayState.warnings);

  const entries = credentials.document.entries;
  const selectorRaw = processEnv.TOKIMEKI_CREDENTIAL;
  const selector =
    typeof selectorRaw === "string" && selectorRaw.trim().length > 0 ? selectorRaw.trim() : null;
  if (entries.length === 0) {
    if (selector !== null) {
      throw new ConfigError(
        `TOKIMEKI_CREDENTIAL "${selector}" does not match any selector in ${credentials.path}`,
      );
    }
    if (relayState.exists && !relayState.corrupt) {
      warnings.push(
        `${relayState.path} is ignored because ${credentials.path} is missing or empty`,
      );
    }
    const env = { ...resolved.env };
    delete env.TOKIMEKI_CREDENTIAL;
    return { env, credential: null, warnings };
  }

  const state = reconcileRelayState(relayState.state, entries);

  let entry = selector === null ? undefined : findCredential(entries, selector);
  if (selector !== null && entry === undefined) {
    throw new ConfigError(
      `TOKIMEKI_CREDENTIAL "${selector}" does not match any selector in ${credentials.path}`,
    );
  }
  if (entry === undefined && state.active !== undefined) {
    entry = findCredential(entries, state.active);
    if (entry === undefined) {
      throw new ConfigError(
        `${relayState.path} active "${state.active}" does not match any credential in ${credentials.path}; run: tokimeki relay use <name>`,
      );
    }
  }
  if (entry === undefined) {
    const only = entries[0];
    if (entries.length === 1 && only !== undefined) {
      entry = only;
    } else {
      throw new ConfigError(
        `multiple credentials in ${credentials.path}; set TOKIMEKI_CREDENTIAL or run: tokimeki relay use <name> (${entries
          .map((item) => item.selector)
          .join(", ")})`,
      );
    }
  }

  if (entry === undefined) {
    throw new ConfigError(`no usable credential found in ${credentials.path}`);
  }

  let relayHint: string | null = null;
  if (
    typeof resolved.env.TOKIMEKI_RELAY_URL === "string" &&
    resolved.env.TOKIMEKI_RELAY_URL.length > 0
  ) {
    try {
      relayHint = normalizeRelayBaseUrl(resolved.env.TOKIMEKI_RELAY_URL);
    } catch {
      relayHint = resolved.env.TOKIMEKI_RELAY_URL;
    }
  }
  if (
    relayHint !== null &&
    HIGHER_LAYERS.includes(resolved.relaySource) &&
    relayHint !== entry.relayUrl
  ) {
    throw new ConfigError(
      `stored credential relay ${entry.relayUrl} does not match effective relay ${relayHint}; update the credential or the relay setting`,
    );
  }
  const relayOverridden =
    relayHint !== null && resolved.relaySource === "config-json" && relayHint !== entry.relayUrl;
  if (relayOverridden) {
    warnings.push(
      `stored credential relay ${entry.relayUrl} overrides config.json relay ${relayHint}`,
    );
  }
  const configNamespace =
    typeof resolved.env.TOKIMEKI_NAMESPACE === "string" &&
    resolved.env.TOKIMEKI_NAMESPACE.length > 0
      ? resolved.env.TOKIMEKI_NAMESPACE
      : null;
  const namespaceOverridden =
    !relayOverridden &&
    resolved.relaySource === "config-json" &&
    configNamespace !== null &&
    configNamespace !== entry.namespace;

  const env: NodeJS.ProcessEnv = {
    ...resolved.env,
    TOKIMEKI_RELAY_URL: entry.relayUrl,
    TOKIMEKI_TOKEN: entry.token,
    TOKIMEKI_NAMESPACE: entry.namespace,
  };
  if (relayOverridden || namespaceOverridden) {
    // Session tokens, passcodes, and attach URLs belong to the config.json
    // relay/namespace. Never carry them to the stored credential. Explicit
    // process-env values are the highest layer and are restored below.
    const scopedKeys = [
      "TOKIMEKI_SESSION",
      "TOKIMEKI_SESSION_TOKEN",
      "TOKIMEKI_PASSCODE",
      "TOKIMEKI_ATTACH_URL",
      "TOKIMEKI_TUNNEL_SECRET",
    ] as const;
    const explicit = scopedKeys
      .map((key) => [key, processEnv[key]] as const)
      .filter(([, value]) => value !== undefined && value.length > 0);
    for (const key of scopedKeys) delete env[key];
    for (const [key, value] of explicit) env[key] = value;
    warnings.push(
      relayOverridden
        ? "config.json session/passcode/attach fields were cleared because the stored credential uses a different relay"
        : "config.json session/passcode/attach fields were cleared because the stored credential uses a different namespace",
    );
  }
  delete env.TOKIMEKI_MASTER_TOKEN;
  delete env.TOKIMEKI_CREDENTIAL;

  return {
    env,
    credential: {
      selector: entry.selector,
      namespace: entry.namespace,
      relayUrl: entry.relayUrl,
      ...(state.entries[entry.selector] === undefined
        ? {}
        : { metadata: state.entries[entry.selector] }),
    },
    warnings,
  };
}
