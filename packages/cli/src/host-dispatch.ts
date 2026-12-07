/**
 * `tokimeki host` dispatch table.
 *
 * The dispatcher is pure so the command aliases stay testable without a PTY:
 * no credentials, no relay, no prompts. `hostAction` owns everything after the
 * dispatch decision.
 */

import { ACP_DISPATCH_NAMES } from "./acp/catalog.js";
import { commandBasename } from "./window-policy.js";

export type HostDispatch =
  | { readonly kind: "help" }
  | {
      readonly kind: "claude" | "pi";
      readonly command: string;
      readonly args: readonly string[];
    }
  | { readonly kind: "custom"; readonly command: string; readonly args: readonly string[] }
  | { readonly kind: "run"; readonly command: string; readonly args: readonly string[] }
  | { readonly kind: "usage"; readonly message: string };

const ACP_COMMAND_SET: ReadonlySet<string> = new Set(ACP_DISPATCH_NAMES);

const GLOBAL_FLAG_HINT =
  'global flags must precede "host" (for example: tokimeki --config <file> host claude; tokimeki --daemon host claude)';

export function resolveHostDispatch(
  args: readonly string[],
  windowTuiCommands: ReadonlySet<string>,
): HostDispatch {
  if (args.length === 0) {
    return { kind: "claude", command: "claude", args: [] };
  }
  const first = args[0] ?? "";
  if (first === "--help" || first === "-h") {
    return { kind: "help" };
  }
  if (first === "--") {
    const command = args[1];
    if (command === undefined || command.length === 0) {
      return {
        kind: "usage",
        message: "host -- requires a command (for example: tokimeki host -- bash)",
      };
    }
    return { kind: "run", command, args: args.slice(2) };
  }
  if (first.startsWith("-")) {
    return {
      kind: "usage",
      message: `unexpected option after "host": ${first}; ${GLOBAL_FLAG_HINT}`,
    };
  }
  if (first === "claude" || first === "pi") {
    return { kind: first, command: first, args: args.slice(1) };
  }
  if (first === "run") {
    const rest = args.slice(1);
    const command = rest[0] === "--" ? rest[1] : rest[0];
    if (command === undefined || command.length === 0) {
      return { kind: "usage", message: "host run requires a command after --" };
    }
    const offset = rest[0] === "--" ? 2 : 1;
    return { kind: "run", command, args: rest.slice(offset) };
  }
  const base = commandBasename(first);
  if (ACP_COMMAND_SET.has(base) || windowTuiCommands.has(base)) {
    return { kind: "custom", command: first, args: args.slice(1) };
  }
  return { kind: "run", command: first, args: args.slice(1) };
}

export function formatHostHelp(): string {
  return [
    "Usage: tokimeki host [command] [args...]",
    "",
    "Host a TUI program. The first argument selects the command:",
    "  tokimeki host                 same as: tokimeki claude",
    "  tokimeki host claude [args]   host Claude Code",
    "  tokimeki host pi [args]       host pi",
    "  tokimeki host codex [args]    host a built-in ACP command",
    "  tokimeki host kimi [args]     host Kimi Code",
    "  tokimeki host qoder [args]    host Qoder CLI (aliases: qodercn, qoderclicn)",
    "  tokimeki host codebuddy [args]  host CodeBuddy Code (alias: cbc)",
    "  tokimeki host zcode [args]    host ZCode",
    "  tokimeki host omp [args]      host Oh My Pi",
    "  tokimeki host htop [args]     host any command (run semantics)",
    "  tokimeki host -- bash         explicit run separator",
    "",
    "Global flags (--daemon, --interactive, --config, --passcode) must precede",
    "the command: tokimeki --daemon host claude.",
    'Flags after "host" are rejected; use "--" to pass a leading flag to a command.',
  ].join("\n");
}
