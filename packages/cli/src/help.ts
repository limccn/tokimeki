/** Stable help sections for agents, harnesses, and humans. */

export const GLOBAL_FLAGS_HELP = [
  "Global options (before the command):",
  "  --interactive           force interactive onboarding (TTY required)",
  "  --daemon                force daemon/harness mode (no prompts)",
  "  --config <file>         host-only TokiAPI tokimeki-config.json envelope",
  "  --passcode <value>      session passcode for host and attach (visible in",
  "                          argv; prefer TOKIMEKI_PASSCODE)",
  "  --allow-spawn           host-only: allow authenticated viewers to spawn",
  "                          isolated child shells (default off)",
].join("\n");

export const AGENT_HARNESS_HELP = [
  "Agent/harness contract:",
  "  stdout: terminal bytes for host/attach; the doctor report for doctor.",
  "  stderr: logs and daemon events. Daemon events are one-line JSON prefixed",
  '          "tokimeki-event: " (schema v:1).',
  "  Daemon mode never prompts; incomplete configuration exits 2.",
  "  Exit codes: 0 success, 1 runtime/connection, 2 configuration/usage.",
  "  Global flags must precede the command; flags after it belong to the TUI.",
  "  tokimeki attach <share-url> is the no-config viewer path.",
  "  Interactive TTY hosts print the share URL and QR on stderr by default;",
  "  daemon/non-TTY hosts print neither and create no TokiAPI invite.",
  "  --passcode is the only argv secret exception; use TOKIMEKI_PASSCODE for",
  "  automation and CI.",
].join("\n");

export const KEY_INPUTS_HELP = [
  "Key environment/config inputs:",
  "  TOKIMEKI_RELAY_URL, TOKIMEKI_TOKEN, TOKIMEKI_NAMESPACE,",
  "  TOKIMEKI_SESSION, TOKIMEKI_SESSION_TOKEN, TOKIMEKI_PASSCODE,",
  "  TOKIMEKI_MODE, TOKIMEKI_CONFIG, TOKIMEKI_CONFIG_FILE,",
  "  TOKIMEKI_CREDENTIAL, TOKIMEKI_ATTACH_URL.",
  "  Precedence: explicit env > --config/TOKIMEKI_CONFIG_FILE (host-only)",
  "               > TOKIMEKI_CONFIG > ~/.tokimeki/credentials > config.json",
  "               > defaults",
  "  tokimeki login writes ~/.tokimeki/credentials and makes it active;",
  "  tokimeki relay list|current|use|refresh|remove|import|purge manages stored relays.",
].join("\n");

export const EXAMPLES_HELP = [
  "Examples:",
  "  tokimeki claude                     anonymous-first host (no env needed)",
  "  tokimeki host                       same as: tokimeki claude",
  "  tokimeki login                      save a host token",
  "  tokimeki host claude                interactive host; share output is default",
  "  tokimeki --passcode <value> attach  passcode without a prompt",
  '  tokimeki attach "https://...#t-..." # TokiAPI invite',
  "  tokimeki attach --listen            read-only viewer",
  "  tokimeki --daemon claude            harness mode",
  "  tokimeki host -- bash               explicit run separator",
].join("\n");

export const ATTACH_HELP = [
  "Attach inputs:",
  "  tokimeki attach <share-url>         TokiAPI invite (#t-<code>)",
  "  TOKIMEKI_ATTACH_URL=-              read one share URL from stdin",
  "  TOKIMEKI_SESSION + TOKIMEKI_SESSION_TOKEN (+ TOKIMEKI_RELAY_URL)",
  "  --listen                           read-only snapshot-only listener",
  "  --passcode <value>                 global flag; must precede attach",
  "  TOKIMEKI_PASSCODE                  preferred non-argv passcode source",
].join("\n");

export const LOGIN_HELP = [
  "Login inputs:",
  "  TOKIMEKI_TOKEN                     Host JWT or static namespace token",
  "  Relay: TOKIMEKI_RELAY_URL or an interactive prompt.",
  "  Token: explicit process TOKIMEKI_TOKEN or a hidden prompt (no token flag).",
  "  A config.json token is never reused silently; run login to re-authenticate.",
  "  TOKIMEKI_MASTER_TOKEN is rejected and stays in the environment.",
  "  Writes one credentials line (namespace, token, relay URL) and sets it active;",
  "  relay metadata (kind/provider/expiry) goes to ~/.tokimeki/relay.json.",
].join("\n");
