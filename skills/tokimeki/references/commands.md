# tokimeki commands and environment

## Commands (tokimeki >= 0.1.5 unless noted)

```bash
tokimeki claude [args...]
tokimeki pi [args...]
tokimeki host [command] [args...] # no args = claude; unknown/-- = run
tokimeki codex|gemini|cursor|aider|opencode|goose|amp [args...]
tokimeki run -- <command> [args...]
tokimeki login                    # save a host token to config.json
tokimeki attach [share-url] [--listen]
tokimeki doctor
tokimeki acp list [--detect]
tokimeki history [list|remove <session>|clear|purge --yes]
tokimeki config purge --yes
```

Global flags must appear before the command:

```bash
tokimeki --interactive claude     # force interactive onboarding (TTY)
tokimeki --daemon attach          # force daemon/harness mode
tokimeki --config tokimeki-config.json claude
tokimeki --qr host claude         # share QR + stderr share URL line
tokimeki --show-qr claude         # alias
tokimeki --passcode <value> attach
```

`--interactive`/`--daemon`/`--config`/`--qr`/`--show-qr`/`--passcode` after
`claude`/`pi`/`host <cmd>` belong to the hosted TUI and are passed through
unchanged. `--qr`/`--show-qr` are host-only; `--passcode` is host+attach.

`tokimeki login` accepts `TOKIMEKI_TOKEN` only from the explicit process
environment or a hidden prompt; it rejects `TOKIMEKI_MASTER_TOKEN` and writes
relay/token/namespace (plus `credentialKind`) to `config.json`.

## Share QR / passcode security

- `--qr`/`--show-qr` is opt-in; the QR is stderr-only, waits for Enter, and
  contains a capability secret. QR pixels require an interactive TTY.
- With an invite URL, `[tokimeki] share URL: <url>` is also printed to stderr
  (even non-TTY) for interactive PTY harnesses. No stdout/event/file channel.
- The passcode is never embedded in the QR/viewer config; share it separately.
- `--passcode <value>` puts the passcode in argv (shell history, `ps`, CI
  logs). Use it only when explicitly chosen; prefer `TOKIMEKI_PASSCODE`.

Daemon mode writes one-line JSON events to **stderr** with the prefix
`tokimeki-event: ` (ready/status/error/report); stdout stays terminal bytes or
the doctor report. Do not merge stdout and stderr when parsing events.

## Environment

Runtime configuration is environment-driven. Precedence:

```text
explicit TOKIMEKI_* env
  > --config <file> / TOKIMEKI_CONFIG_FILE
  > TOKIMEKI_CONFIG (JSON envelope)
  > ~/.tokimeki/config.json
  > defaults
```

| Variable | Purpose |
|---|---|
| `TOKIMEKI_RELAY_URL` | Relay base URL (`wss://`; `ws://` loopback only) |
| `TOKIMEKI_TOKEN` | Host credential: Host JWT or static namespace token (recommended) |
| `TOKIMEKI_NAMESPACE` | Namespace for `TOKIMEKI_TOKEN`; sessions must be `<namespace>.<slug>` |
| `TOKIMEKI_MASTER_TOKEN` | Deprecated single-owner fallback alias |
| `TOKIMEKI_SESSION` | Session name (`<namespace>.<slug>` for namespace hosts) |
| `TOKIMEKI_SESSION_TOKEN` | Viewer credential; host-generated if unset |
| `TOKIMEKI_PASSCODE` | Optional session passcode (host + attach; preferred over `--passcode`) |
| `TOKIMEKI_QR` | `1`/`true` enables the opt-in startup share QR (host only; `--qr`/`--show-qr` map here) |
| `TOKIMEKI_MODE` | `interactive` or `daemon` (flags override) |
| `TOKIMEKI_CONFIG_FILE` | Envelope file for host commands (same as `--config`) |
| `TOKIMEKI_ATTACH_URL` | Share URL for `tokimeki attach`; `-` reads stdin |
| `TOKIMEKI_WINDOW`, `TOKIMEKI_WINDOW_SIZE`, `TOKIMEKI_WINDOW_TUI` | Fixed TUI window / allow-list |
| `TOKIMEKI_LOG_LEVEL` | debug/info/warn/error/silent |
| `TOKIMEKI_INVITE_KEY` | `f12`, `ctrl-]`, or `off` (local connection menu) |
| `TOKIMEKI_RESIZE_POLICY` | `latest`, `min`, `pinned` |
| `TOKIMEKI_LOG_VIEW_ROWS` | Debug log-ring/page capacity (default 200, max 2000, `0` disables; requires `TOKIMEKI_LOG_LEVEL=debug`) |
| `TOKIMEKI_P2P_DRAIN_BYTES_PER_SEC` | Opt-in slow-P2P fallback (0.1.8+; unset/`0` off) |
| `TOKIMEKI_SEND_PACE_BYTES_PER_SEC` | Opt-in host send pacing (0.1.8+; unset/`0` off) |
| `TOKIMEKI_TUNNEL`, `TOKIMEKI_TUNNEL_FEC`, `TOKIMEKI_TUNNEL_SECRET` | Opt-in P2P TUN profile |

Never put tokens in argv or URLs. `tokimeki --config` and
`TOKIMEKI_CONFIG_FILE` take a file path, not a secret; the file itself must be
0600 on POSIX. The only argv-secret exception is the user-chosen
`--passcode <value>` convenience flag; prefer `TOKIMEKI_PASSCODE`.

## Files

- `~/.tokimeki/config.json` — optional, wizard-written subset of
  `TOKIMEKI_*` keys; 0600, atomic write. Tokimeki >= 0.1.11 may add
  `expiresAt`/`credentialKind`/`savedAt`; expired credentials are ignored.
- `~/.tokimeki/history.json` — up to 20 saved connections (relay/session, and
  an opaque OSS session token when the user saves it); 0600. Host tokens,
  passcodes, invite URLs, and hosted Session JWTs are never written.
- `--config tokimeki-config.json` — TokiAPI-downloaded v1/v2 envelope; read
  only, never rewritten.

`tokimeki login` writes relay/token/namespace (plus `credentialKind`) through
the safe writer; the writer's whitelist also permits session/sessionToken, but
login never writes them. It never writes the passcode or QR switch.
`tokimeki config purge --yes` removes saved credentials/lifecycle fields but
keeps relay, namespace, and session. `tokimeki history purge --yes` removes
expired entries and strips saved session tokens and their lifecycle fields.
Both require `--yes` (otherwise exit 2). Delete either file to return to
environment/default configuration.
