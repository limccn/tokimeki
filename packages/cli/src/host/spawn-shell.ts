/**
 * Pure security/policy helpers for remote child shell spawning (`spawn-shell`).
 *
 * Viewers can only pick from a fixed allowlist of shells and working-directory
 * policies; arbitrary executables, arguments, or paths never cross the wire.
 */

import {
  isValidSessionId,
  MAX_SESSION_ID_LENGTH,
  type SpawnCwdMode,
  type SpawnShellKind,
} from "@limccn/tokimeki-protocol";

export interface ResolvedSpawnShell {
  readonly command: string;
  readonly args: readonly string[];
}

const SAFE_POSIX_SHELL_PATH = /^\/[A-Za-z0-9._/-]+$/;
const SAFE_WINDOWS_SHELL_PATH = /^[A-Za-z]:\\[A-Za-z0-9 ._()\\/-]+\.(exe|EXE)$/;
const INVITE_CODE_HASH = /^#t-([A-Za-z0-9_-]{8,64})$/;

/** Shells advertised by a host on the given OS platform. */
export function advertisedSpawnShells(platform: NodeJS.Platform): readonly SpawnShellKind[] {
  if (platform === "win32") {
    return ["default", "pwsh", "powershell", "cmd", "bash"];
  }
  return ["default", "zsh", "bash", "sh", "fish", "pwsh"];
}

/**
 * Resolve an allowlisted `shell` kind into a concrete executable + args.
 *
 * Returns `null` when the requested shell is not permitted on this platform.
 */
export function resolveSpawnShellCommand(
  shell: SpawnShellKind,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ResolvedSpawnShell | null {
  if (platform === "win32") {
    switch (shell) {
      case "default": {
        const comspec = env.ComSpec ?? env.COMSPEC;
        if (comspec !== undefined && SAFE_WINDOWS_SHELL_PATH.test(comspec)) {
          return { command: comspec, args: [] };
        }
        return { command: "powershell.exe", args: ["-NoLogo"] };
      }
      case "pwsh":
        return { command: "pwsh.exe", args: ["-NoLogo"] };
      case "powershell":
        return { command: "powershell.exe", args: ["-NoLogo"] };
      case "cmd": {
        const comspec = env.ComSpec ?? env.COMSPEC;
        return {
          command:
            comspec !== undefined && SAFE_WINDOWS_SHELL_PATH.test(comspec) ? comspec : "cmd.exe",
          args: [],
        };
      }
      case "bash":
        return { command: "bash.exe", args: [] };
      default:
        return null;
    }
  }

  switch (shell) {
    case "default": {
      const loginShell = env.SHELL;
      if (loginShell !== undefined && SAFE_POSIX_SHELL_PATH.test(loginShell)) {
        return { command: loginShell, args: [] };
      }
      return { command: "/bin/sh", args: [] };
    }
    case "bash":
      return { command: "bash", args: [] };
    case "zsh":
      return { command: "zsh", args: [] };
    case "sh":
      return { command: "/bin/sh", args: [] };
    case "fish":
      return { command: "fish", args: [] };
    case "pwsh":
      return { command: "pwsh", args: ["-NoLogo"] };
    default:
      return null;
  }
}

/** Resolve an allowlisted `cwd` policy without accepting arbitrary paths. */
export function resolveSpawnCwd(mode: SpawnCwdMode, parentCwd: string, homeDir: string): string {
  if (mode === "home" && homeDir.length > 0) {
    return homeDir;
  }
  return parentCwd;
}

/**
 * Derive a valid, namespace-preserving child session ID bounded to 64 chars.
 *
 * Keeps `<namespace>.` intact when the parent uses a scoped namespace token so
 * the relay authorizes the child under the exact same host credential.
 */
export function buildChildSessionId(
  parentSession: string,
  namespace: string | null,
  sequence: number,
  randomSuffix: string,
): string {
  const safeSuffix = randomSuffix.replace(/[^A-Za-z0-9]/g, "").slice(0, 6) || "0000";
  const tail = `-sh-${Math.max(1, Math.trunc(sequence))}-${safeSuffix}`;
  const prefix = namespace === null ? "" : `${namespace}.`;
  const rawSlug =
    namespace !== null && parentSession.startsWith(prefix)
      ? parentSession.slice(prefix.length)
      : parentSession;
  const cleanedSlug = rawSlug
    .replace(/-sh-\d+(?:-[A-Za-z0-9]+)?$/, "")
    .replace(/[^A-Za-z0-9._-]/g, "");
  const maxSlugLength = Math.max(1, MAX_SESSION_ID_LENGTH - prefix.length - tail.length);
  const trimmedSlug = (cleanedSlug.length > 0 ? cleanedSlug : "shell")
    .slice(0, maxSlugLength)
    .replace(/[._-]+$/, "");
  const finalSlug = trimmedSlug.length > 0 ? trimmedSlug : "s";
  const candidate = `${prefix}${finalSlug}${tail}`;
  if (isValidSessionId(candidate)) {
    return candidate;
  }
  const fallback = `${prefix}sh-${Math.max(1, Math.trunc(sequence))}-${safeSuffix}`.slice(
    0,
    MAX_SESSION_ID_LENGTH,
  );
  return fallback;
}

/** Extract the `#t-<code>` invite code from a TokiAPI share `webUrl`. */
export function extractInviteCodeFromUrl(webUrl: string): string | null {
  try {
    const parsed = new URL(webUrl);
    const match = INVITE_CODE_HASH.exec(parsed.hash);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
