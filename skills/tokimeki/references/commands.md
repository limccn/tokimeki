# tokimeki commands and environment

## Commands (tokimeki >= 0.1.5 unless noted)

```bash
tokimeki claude [args...]
tokimeki pi [args...]
tokimeki host [command] [args...] # no args = claude; unknown/-- = run
tokimeki codex|gemini|cursor|cursor-agent|aider|opencode|goose|amp [args...]
tokimeki kimi|qoder|codebuddy|zcode|omp [args...]   # newer CLI
tokimeki qodercn|qoderclicn|cbc [args...]            # catalog aliases (newer CLI)
tokimeki run -- <command> [args...]
tokimeki login                    # save one credentials line and activate it
tokimeki relay list|current|use|refresh|remove|import|purge  # >= 0.1.12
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
tokimeki --passcode <value> attach
tokimeki --allow-spawn claude     # opt-in remote child shell spawning (>= 0.1.14, default off)
```

`--interactive`/`--daemon`/`--config`/`--passcode` after
`claude`/`pi`/`host <cmd>` belong to the hosted TUI and are passed through
unchanged. `--passcode` is host+attach. `--qr`/`--show-qr` were removed in
0.1.12; interactive TTY hosts share by default.

`tokimeki login` accepts `TOKIMEKI_TOKEN` only from the explicit process
environment or a hidden prompt; it rejects `TOKIMEKI_MASTER_TOKEN`. On
tokimeki >= 0.1.12 it writes one line to `~/.tokimeki/credentials` and marks it
active in `~/.tokimeki/relay.json`. On 0.1.11 and older it wrote
relay/token/namespace to `config.json`.

## Share output / passcode security (>= 0.1.12)

- Interactive TTY hosts print the share web URL, attach page URL, and terminal
  QR to stderr by default, then wait for Enter. There is no QR switch.
- Daemon/non-TTY hosts print no share URL or QR and create no TokiAPI invite.
  stdout, daemon events, and files never receive share artifacts.
- Static/self-hosted credentials print the relay onboarding-site URL; only
  `shareProvider=tokiapi` calls the TokiAPI share API.
- The QR/share URL is a capability secret; share it only with the intended
  viewer. The passcode is never embedded; share it separately.
- On tokimeki >= 0.1.13, an interactive host with a TokiAPI
  share artifact can press F12 and then `q` to reopen the share URL/QR page
  inside the banner; `q`/Esc returns to the menu. Without an artifact the `q`
  page does not exist. 0.1.12 and earlier have no F12 QR page.
- `--passcode <value>` puts the passcode in argv (shell history, `ps`, CI
  logs). Use it only when explicitly chosen; prefer `TOKIMEKI_PASSCODE`.
- Tokimeki 0.1.11 used opt-in `--qr`/`--show-qr` (or `TOKIMEKI_QR=1`);
  0.1.10 and older have no share switch. Do not mix the contracts.

Daemon mode writes one-line JSON events to **stderr** with the prefix
`tokimeki-event: ` (ready/status/error/report); stdout stays terminal bytes or
the doctor report. Do not merge stdout and stderr when parsing events.

## Environment

Runtime configuration is environment-driven. Precedence:

```text
explicit TOKIMEKI_* env
  > --config <file> / TOKIMEKI_CONFIG_FILE (host-only)
  > TOKIMEKI_CONFIG (JSON envelope)
  > ~/.tokimeki/credentials (selected by TOKIMEKI_CREDENTIAL or relay.json.active)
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
| `TOKIMEKI_SESSION_TOKEN` | Viewer credential; host-generated if unset (daemon does not print a generated one) |
| `TOKIMEKI_PASSCODE` | Optional session passcode (host + attach; preferred over `--passcode`) |
| `TOKIMEKI_CREDENTIAL` | Select a stored credential by alias, or by namespace when no alias exists (0.1.12+) |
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
| `TOKIMEKI_ALLOW_SPAWN`, `TOKIMEKI_MAX_SPAWN_CHILDREN` | Opt-in remote child shell spawning (`1`/1..8, 0.1.14+; default off) |
| `TOKIMEKI_TOKIAPI_ORIGIN` | Bind TokiAPI origin to `TOKIMEKI_RELAY_URL` for child invite issuance (0.1.14+) |

Never put tokens in argv or URLs. `tokimeki --config` and
`TOKIMEKI_CONFIG_FILE` take a file path, not a secret; the file itself must be
0600 on POSIX. The only argv-secret exception is the user-chosen
`--passcode <value>` convenience flag; prefer `TOKIMEKI_PASSCODE`.

## Files (tokimeki >= 0.1.12)

- `~/.tokimeki/credentials` — one tab-separated line per relay:
  `namespace<TAB>token<TAB>relayUrl[<TAB>alias]`; 0600, atomic write. The
  selector is the alias if present, otherwise the namespace. Never print it.
- `~/.tokimeki/relay.json` — non-secret index: `version: 1`, `active`, and
  per-relay metadata (`relayUrl`, `namespace`, optional `alias`,
  `credentialKind`, `shareProvider`, `tokiapiOrigin`, `expiresAt`, `savedAt`,
  `lastUsedAt`); 0600 for consistency. Expiry is display-only; the relay
  remains the authority.
- `~/.tokimeki/config.json` — optional wizard-written relay/session/preferences;
  host credentials are no longer stored here after migration. Legacy
  `TOKIMEKI_RELAY_URL`/`TOKIMEKI_TOKEN`/`TOKIMEKI_NAMESPACE` keys remain
  read-compatible and are removed on the first 0.1.12 write.
- `~/.tokimeki/history.json` — up to 20 saved connections (relay/session, and
  an opaque OSS session token when the user saves it); 0600. Host tokens,
  passcodes, invite URLs, and hosted Session JWTs are never written.
- `--config tokimeki-config.json` — TokiAPI-downloaded v1 envelope; read only,
  never rewritten. Version 2 files are rejected before 1.0.

`tokimeki login` writes one credential line and activates it. `tokimeki
config purge --yes` purges config.json, credentials, relay metadata, and saved
session state; it is destructive. `tokimeki history purge --yes` removes
expired entries and strips saved session tokens and their lifecycle fields.
Both require `--yes` (otherwise exit 2). Delete the files to return to
environment/default configuration.
