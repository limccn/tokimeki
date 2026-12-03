/**
 * `tokimeki login`: authenticate a host token and persist it to
 * ~/.tokimeki/config.json.
 *
 * The token is accepted only from the explicit process environment or a hidden
 * prompt; a token already saved in config.json is never reused silently.
 * Master/single-owner tokens are rejected and stay in the environment.
 */

import {
  buildHostAuthHeaders,
  ConfigError,
  HOST_NAMESPACE_PATTERN,
  isNamespaceScopedSession,
  MAX_HOST_TOKEN_LENGTH,
  normalizeRelayBaseUrl,
  relayWhoamiUrl,
} from "../config.js";
import { migrateLegacyHostIdentity, upsertStoredCredential } from "../config-v1/operations.js";
import type { CredentialKind } from "../credential-lifecycle.js";
import { readJsonObjectCapped } from "../http-body.js";
import type { PromptIO } from "../onboarding/prompt.js";
import { DEFAULT_TOKIAPI_ORIGIN, normalizeProviderOrigin } from "../onboarding/tokiapi.js";
import {
  clearLegacyHostIdentity,
  clearRelayScopedSecrets,
  clearSessionState,
  readUserConfigRaw,
} from "../persist.js";

export const LOGIN_TIMEOUT_MS = 10_000;

export class LoginError extends Error {
  override readonly name = "LoginError";
  readonly kind: "invalid" | "unavailable" | "network";

  constructor(kind: "invalid" | "unavailable" | "network", message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface LoginDeps {
  /** Resolved env layer (explicit env + TOKIMEKI_CONFIG + config.json). */
  readonly env: NodeJS.ProcessEnv;
  /** Explicit process environment; the only non-interactive token source. */
  readonly explicitEnv: NodeJS.ProcessEnv;
  readonly interactive: boolean;
  readonly prompt?: PromptIO;
  readonly print?: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

export interface LoginResult {
  readonly path: string;
  readonly authMode: "jwt" | "namespace";
  readonly namespace: string | null;
  readonly credentialKind: CredentialKind;
  readonly shareProvider: "tokiapi" | "none";
  readonly warnings: readonly string[];
}

function shareProviderFor(
  relayUrl: string,
  env: NodeJS.ProcessEnv,
  authMode: "jwt" | "namespace",
): { shareProvider: "tokiapi" | "none"; tokiapiOrigin: string | null } {
  // A static namespace token on a relay.* hostname is not a TokiAPI Host JWT;
  // sending it to the Host-JWT-only share API would just fail.
  if (authMode !== "jwt") return { shareProvider: "none", tokiapiOrigin: null };
  const raw = env.TOKIMEKI_TOKIAPI_URL ?? DEFAULT_TOKIAPI_ORIGIN;
  let origin: string;
  try {
    origin = normalizeProviderOrigin(raw);
  } catch {
    origin = DEFAULT_TOKIAPI_ORIGIN;
  }
  try {
    const provider = new URL(origin);
    const relay = new URL(relayUrl);
    const providerHost = provider.hostname.toLowerCase();
    const relayHost = relay.hostname.toLowerCase();
    if (relayHost === providerHost || relayHost === `relay.${providerHost}`) {
      return { shareProvider: "tokiapi", tokiapiOrigin: origin };
    }
  } catch {
    // fall through to none
  }
  return { shareProvider: "none", tokiapiOrigin: null };
}

function identityChange(
  previous: Record<string, unknown> | null,
  namespace: string,
  relayUrl: string,
): "relay" | "session" | "none" {
  if (previous === null) return "none";
  const previousRelayRaw =
    typeof previous.TOKIMEKI_RELAY_URL === "string" ? previous.TOKIMEKI_RELAY_URL : null;
  let previousRelay: string | null = null;
  if (previousRelayRaw !== null) {
    try {
      previousRelay = normalizeRelayBaseUrl(previousRelayRaw);
    } catch {
      previousRelay = previousRelayRaw;
    }
  }
  if (previousRelay !== null && previousRelay !== relayUrl) return "relay";
  const previousNamespace =
    typeof previous.TOKIMEKI_NAMESPACE === "string" ? previous.TOKIMEKI_NAMESPACE : null;
  if (previousNamespace !== null && previousNamespace !== namespace) return "session";
  if (
    typeof previous.TOKIMEKI_SESSION === "string" &&
    !isNamespaceScopedSession(previous.TOKIMEKI_SESSION, namespace)
  ) {
    return "session";
  }
  return "none";
}

export type ProbeResult =
  | {
      readonly ok: true;
      readonly authMode: "jwt" | "namespace";
      readonly namespace: string | null;
      readonly expiresAt: number | null;
    }
  | {
      readonly ok: false;
      readonly kind: "invalid" | "unavailable" | "network";
      readonly message: string;
    };

function validateTokenValue(name: string, token: string): string {
  if (token.length === 0 || token.length > MAX_HOST_TOKEN_LENGTH) {
    throw new ConfigError(`${name} must be 1..${MAX_HOST_TOKEN_LENGTH} characters`);
  }
  if (/\s/.test(token)) {
    throw new ConfigError(`${name} must not contain whitespace`);
  }
  return token;
}

function validateNamespace(value: string): string {
  if (!HOST_NAMESPACE_PATTERN.test(value)) {
    throw new ConfigError("namespace must match ^[a-z0-9][a-z0-9_-]{0,31}$");
  }
  return value;
}

export async function probeHostToken(
  relayUrl: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<ProbeResult> {
  let response: Response;
  try {
    response = await fetchImpl(relayWhoamiUrl(relayUrl), {
      headers: buildHostAuthHeaders(token),
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(LOGIN_TIMEOUT_MS),
    });
  } catch {
    return {
      ok: false,
      kind: "network",
      message: "relay whoami is unreachable; check the relay URL and network",
    };
  }
  if (response.status === 401 || response.status === 404) {
    return {
      ok: false,
      kind: "invalid",
      message: `relay whoami returned HTTP ${response.status}; the token is invalid for this relay or auth mode`,
    };
  }
  if (response.status === 503) {
    return {
      ok: false,
      kind: "unavailable",
      message: "relay whoami returned HTTP 503 (JWKS unavailable); retry later",
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      kind: "network",
      message: `relay whoami returned HTTP ${response.status}`,
    };
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = await readJsonObjectCapped(response);
  } catch {
    body = null;
  }
  const authMode = body?.authMode;
  if (authMode === "master") {
    return {
      ok: false,
      kind: "invalid",
      message:
        "login requires TOKIMEKI_TOKEN; TOKIMEKI_MASTER_TOKEN is a single-owner fallback and stays in env",
    };
  }
  if (authMode !== "jwt" && authMode !== "namespace") {
    return {
      ok: false,
      kind: "invalid",
      message: "relay whoami did not report a supported host auth mode",
    };
  }
  const namespace =
    typeof body?.namespace === "string" && HOST_NAMESPACE_PATTERN.test(body.namespace)
      ? body.namespace
      : null;
  const expiresAt =
    typeof body?.expiresAt === "number" && Number.isSafeInteger(body.expiresAt)
      ? body.expiresAt
      : null;
  return { ok: true, authMode, namespace, expiresAt };
}

function requirePrompt(deps: LoginDeps): PromptIO {
  if (deps.prompt === undefined) {
    throw new ConfigError("interactive login requires a terminal prompt");
  }
  return deps.prompt;
}

async function askHiddenToken(deps: LoginDeps): Promise<string> {
  const prompt = requirePrompt(deps);
  for (;;) {
    const value = await prompt.secret({ message: "Host token (hidden): " });
    try {
      return validateTokenValue("TOKIMEKI_TOKEN", value);
    } catch (error) {
      prompt.print(error instanceof Error ? error.message : "invalid token");
    }
  }
}

async function askRelayUrl(deps: LoginDeps, initial: string): Promise<string> {
  const prompt = requirePrompt(deps);
  for (;;) {
    const raw = await prompt.text({ message: "Relay URL", defaultValue: initial });
    try {
      return normalizeRelayBaseUrl(raw);
    } catch (error) {
      prompt.print(error instanceof Error ? error.message : "relay URL is invalid");
    }
  }
}

async function askNamespace(deps: LoginDeps): Promise<string> {
  const prompt = requirePrompt(deps);
  for (;;) {
    const raw = await prompt.text({ message: "Namespace" });
    try {
      return validateNamespace(raw);
    } catch (error) {
      prompt.print(error instanceof Error ? error.message : "namespace is invalid");
    }
  }
}

export async function runLogin(deps: LoginDeps): Promise<LoginResult> {
  const say = deps.print ?? ((line: string): void => void line);
  const fetchImpl = deps.fetchImpl ?? fetch;

  let relayUrl: string;
  const envRelay = deps.env.TOKIMEKI_RELAY_URL;
  if (envRelay !== undefined && envRelay.length > 0) {
    relayUrl = normalizeRelayBaseUrl(envRelay);
  } else if (deps.interactive) {
    relayUrl = await askRelayUrl(deps, "wss://relay.tokiapi.app");
  } else {
    throw new ConfigError("TOKIMEKI_RELAY_URL is required for non-interactive login");
  }

  const envNamespaceRaw = deps.env.TOKIMEKI_NAMESPACE;
  const envNamespace =
    envNamespaceRaw !== undefined && envNamespaceRaw.length > 0
      ? validateNamespace(envNamespaceRaw)
      : null;
  const explicitNamespaceRaw = deps.explicitEnv.TOKIMEKI_NAMESPACE;
  const explicitNamespace =
    explicitNamespaceRaw !== undefined && explicitNamespaceRaw.length > 0
      ? validateNamespace(explicitNamespaceRaw)
      : null;

  let token: string | null = null;
  const explicitToken = deps.explicitEnv.TOKIMEKI_TOKEN;
  if (explicitToken !== undefined && explicitToken.length > 0) {
    token = validateTokenValue("TOKIMEKI_TOKEN", explicitToken);
  } else if (
    deps.explicitEnv.TOKIMEKI_MASTER_TOKEN !== undefined &&
    deps.explicitEnv.TOKIMEKI_MASTER_TOKEN.length > 0
  ) {
    throw new ConfigError(
      "login requires TOKIMEKI_TOKEN; TOKIMEKI_MASTER_TOKEN is a single-owner fallback and stays in env",
    );
  } else if (deps.interactive) {
    token = await askHiddenToken(deps);
  } else {
    throw new ConfigError(
      "TOKIMEKI_TOKEN is required for non-interactive login; provide it through the environment",
    );
  }

  for (;;) {
    const probe = await probeHostToken(relayUrl, token, fetchImpl);
    if (probe.ok) {
      if (
        probe.namespace !== null &&
        explicitNamespace !== null &&
        probe.namespace !== explicitNamespace
      ) {
        throw new ConfigError(
          `relay whoami namespace ${probe.namespace} does not match TOKIMEKI_NAMESPACE ${explicitNamespace}`,
        );
      }
      const namespace =
        probe.namespace ??
        explicitNamespace ??
        envNamespace ??
        (deps.interactive
          ? await askNamespace(deps)
          : (() => {
              throw new ConfigError(
                "TOKIMEKI_NAMESPACE is required when the relay does not report a namespace",
              );
            })());
      const credentialKind: CredentialKind =
        probe.authMode === "jwt" ? "host-jwt" : "namespace-token";
      const share = shareProviderFor(relayUrl, deps.env, probe.authMode);
      const previous = readUserConfigRaw({
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        ...(deps.platform === undefined ? {} : { platform: deps.platform }),
      });
      const persistOptions = {
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        ...(deps.platform === undefined ? {} : { platform: deps.platform }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
      };
      // Preserve an existing legacy config.json identity before replacing the
      // flat host keys. This is the first explicit write in the new format.
      const migrated = migrateLegacyHostIdentity(persistOptions);
      const result = upsertStoredCredential(
        {
          relayUrl,
          namespace,
          token,
          credentialKind,
          shareProvider: share.shareProvider,
          ...(share.tokiapiOrigin === null ? {} : { tokiapiOrigin: share.tokiapiOrigin }),
          ...(probe.expiresAt === null ? {} : { expiresAt: probe.expiresAt }),
        },
        persistOptions,
      );
      const clearLegacy = clearLegacyHostIdentity(persistOptions);
      const sessionWarnings: string[] = [];
      const change = identityChange(previous, namespace, relayUrl);
      if (change === "relay") {
        sessionWarnings.push(...clearRelayScopedSecrets(persistOptions).warnings);
      } else if (change === "session") {
        sessionWarnings.push(...clearSessionState(persistOptions).warnings);
      }
      const warnings = [
        ...(migrated?.warnings ?? []),
        ...result.warnings,
        ...clearLegacy.warnings,
        ...sessionWarnings,
      ];
      const summary = `auth=${probe.authMode}, namespace=${namespace}`;
      say(`[ok] authenticated (${summary})`);
      for (const warning of warnings) say(`[warn] ${warning}`);
      say(`[ok] saved ${result.credentialPath}`);
      return {
        path: result.credentialPath,
        authMode: probe.authMode,
        namespace,
        credentialKind,
        shareProvider: share.shareProvider,
        warnings,
      };
    }

    say(`[warn] ${probe.message}`);
    if (!deps.interactive) {
      throw new LoginError(probe.kind, probe.message);
    }
    const prompt = requirePrompt(deps);
    if (probe.kind === "invalid") {
      const retry = await prompt.confirm({
        message: "Retry with a different host token?",
        defaultYes: false,
      });
      if (!retry) throw new LoginError(probe.kind, probe.message);
      token = await askHiddenToken(deps);
      continue;
    }
    const retry = await prompt.confirm({
      message: "Retry the relay check?",
      defaultYes: true,
    });
    if (!retry) throw new LoginError(probe.kind, probe.message);
  }
}
