/**
 * Optional lifecycle metadata for ~/.tokimeki/config.json and history.json.
 *
 * Fields are additive. Old files omit them and keep working. This module never
 * reads a JWT, never stores a second copy of a secret, and never logs values.
 */

export const CREDENTIAL_KINDS = [
  "host-jwt",
  "namespace-token",
  "static-namespace",
  "opaque-session",
] as const;

export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export interface StoredLifecycle {
  readonly expiresAt?: string;
  readonly credentialKind?: CredentialKind;
  readonly savedAt?: string;
}

const LIFECYCLE_KEYS = ["expiresAt", "credentialKind", "savedAt"] as const;

/** Credentials removed by `config purge` and ignored once `expiresAt` has passed. */
export const PURGEABLE_CONFIG_KEYS = [
  "TOKIMEKI_TOKEN",
  "TOKIMEKI_MASTER_TOKEN",
  "TOKIMEKI_NAMESPACE_TOKEN",
  "TOKIMEKI_NAMESPACE_TOKENS",
  "TOKIMEKI_SESSION_TOKEN",
  "TOKIMEKI_PASSCODE",
  "TOKIMEKI_TUNNEL_SECRET",
  "TOKIMEKI_COTURN_SECRET",
  "TOKIMEKI_TURN_API_TOKEN",
  "TOKIMEKI_TURN_CREDENTIAL",
  "TOKIMEKI_CONFIG",
  "TOKIMEKI_ATTACH_URL",
] as const;

export function isCredentialKind(value: string): value is CredentialKind {
  return (CREDENTIAL_KINDS as readonly string[]).includes(value);
}

/** Accept epoch seconds or epoch milliseconds. */
export function epochToIso(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const milliseconds = value < 1_000_000_000_000 ? value * 1000 : value;
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export function parseIsoMillis(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function readStoredLifecycle(record: Record<string, unknown>): StoredLifecycle {
  const expiresAt = typeof record.expiresAt === "string" ? record.expiresAt : undefined;
  const savedAt = typeof record.savedAt === "string" ? record.savedAt : undefined;
  const kindRaw = record.credentialKind;
  const credentialKind =
    typeof kindRaw === "string" && isCredentialKind(kindRaw) ? kindRaw : undefined;
  return {
    ...(expiresAt !== undefined && parseIsoMillis(expiresAt) !== null ? { expiresAt } : {}),
    ...(credentialKind === undefined ? {} : { credentialKind }),
    ...(savedAt !== undefined && parseIsoMillis(savedAt) !== null ? { savedAt } : {}),
  };
}

export function isExpired(expiresAt: string | undefined, now = Date.now()): boolean {
  if (expiresAt === undefined) return false;
  const millis = parseIsoMillis(expiresAt);
  return millis !== null && now >= millis;
}

/**
 * Which saved env keys must not be loaded after expiry.
 *
 * A missing kind with an expiry fails closed and drops both host and session
 * tokens. Relay URL, namespace, and session id stay so the user can see where
 * the file pointed.
 */
export function expiredCredentialKeys(
  lifecycle: StoredLifecycle,
  now = Date.now(),
): readonly string[] {
  if (!isExpired(lifecycle.expiresAt, now)) return [];
  if (lifecycle.credentialKind === "opaque-session") return ["TOKIMEKI_SESSION_TOKEN"];
  if (
    lifecycle.credentialKind === "namespace-token" ||
    lifecycle.credentialKind === "static-namespace" ||
    lifecycle.credentialKind === "host-jwt"
  ) {
    return ["TOKIMEKI_TOKEN", "TOKIMEKI_SESSION_TOKEN"];
  }
  return ["TOKIMEKI_TOKEN", "TOKIMEKI_SESSION_TOKEN"];
}

export function applyLifecycle(
  target: Record<string, unknown>,
  lifecycle: StoredLifecycle | undefined,
): void {
  for (const key of LIFECYCLE_KEYS) delete target[key];
  if (lifecycle === undefined) return;
  if (lifecycle.expiresAt !== undefined) target.expiresAt = lifecycle.expiresAt;
  if (lifecycle.credentialKind !== undefined) target.credentialKind = lifecycle.credentialKind;
  if (lifecycle.savedAt !== undefined) target.savedAt = lifecycle.savedAt;
}

export function buildLifecycle(input: {
  readonly expiresAt?: number | null;
  readonly credentialKind?: CredentialKind;
  readonly savedAt?: number;
  readonly now?: number;
}): StoredLifecycle | undefined {
  const expiresAt =
    input.expiresAt === undefined || input.expiresAt === null
      ? undefined
      : (epochToIso(input.expiresAt) ?? undefined);
  const savedAt =
    input.savedAt === undefined
      ? input.credentialKind === undefined && expiresAt === undefined
        ? undefined
        : (epochToIso(input.now ?? Date.now()) ?? undefined)
      : (epochToIso(input.savedAt) ?? undefined);
  if (expiresAt === undefined && input.credentialKind === undefined && savedAt === undefined) {
    return undefined;
  }
  return {
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(input.credentialKind === undefined ? {} : { credentialKind: input.credentialKind }),
    ...(savedAt === undefined ? {} : { savedAt }),
  };
}
