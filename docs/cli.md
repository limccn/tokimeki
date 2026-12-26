# tokimeki CLI

The `tokimeki` command hosts a TUI/PTY program on one machine and lets another
machine attach to the same live session.

## Install

Requirements: Node.js >= 22.12 and npm >= 11.

```bash
npm install -g @limccn/tokimeki
tokimeki --version
tokimeki --help
```

Windows uses ConPTY; macOS/Linux use the native PTY. The CLI terminal data path
uses `node-pty` and `node-datachannel` native modules.

## Commands

| Command | Description |
|---|---|
| `tokimeki claude [args...]` | Host the `claude` CLI in a PTY |
| `tokimeki pi [args...]` | Host the `pi` CLI in a PTY |
| `tokimeki codex\|gemini\|cursor\|aider\|opencode\|goose\|amp\|kimi\|qoder\|codebuddy\|zcode\|omp [args...]` | Host a catalog ACP command (v1.4; allow-listed by default); `cursor-agent`, `qodercn`, `qoderclicn`, and `cbc` are aliases |
| `tokimeki run -- <cmd...>` | Host any command in a PTY (`--` protects flags) |
| `tokimeki host [command] [args...]` | Host by first argument; no args = claude, unknown/`--` = run |
| `tokimeki login` | Authenticate a host token and save one `~/.tokimeki/credentials` line |
| `tokimeki relay <subcommand>` | Manage saved relays: `list`, `current`, `use`, `refresh`, `remove`, `import`, `purge` |
| `tokimeki attach [share-url]` | Attach to a hosted session (shared control) |
| `tokimeki attach --listen` | Attach as a read-only snapshot-only listener (v1.1) |
| `tokimeki doctor` | Check config, PTY support, and relay reachability |
| `tokimeki acp list [--detect]` | List the ACP catalog; `--detect` scans PATH read-only |
| `tokimeki history [list\|remove <session>\|clear\|purge --yes]` | Inspect, clear, or drop expired history entries and saved session tokens |
| `tokimeki config purge --yes` | Purge config.json, credentials, relay metadata, and saved session state |

Global flags must appear before the command:

```bash
tokimeki --interactive claude     # force interactive onboarding (TTY required)
tokimeki --daemon attach          # force daemon/harness mode (no prompts)
tokimeki --config tokimeki-config.json claude
tokimeki --passcode <value> attach
tokimeki --allow-spawn claude     # opt-in remote child shell spawning (host only, >= 0.1.14)
```

`--passcode` applies to host and attach and must precede the command. The
passcode flag is visible in shell history, `ps`, and CI logs; prefer
`TOKIMEKI_PASSCODE` and never print the value.

`claude`/`pi` arguments are passed through. `tokimeki claude --help` runs the
local `claude --help` without requiring relay configuration. Flags after a
hosted `claude`/`pi`/`host <cmd>` command belong to that TUI;
`tokimeki --config f claude` reads the file, while
`tokimeki claude --config f` passes it through.

## Zero-config host, login, and host dispatch (0.1.12)

- Interactive `tokimeki claude` / `tokimeki host` with no host credential and
  the default hosted relay offers an anonymous TokiAPI session (default Yes)
  and calls `anon-host`. The share URL/QR is shown after onboarding, before the
  viewport. Decline prints `tokimeki login`/env/self-host guidance instead. A
  custom relay without a credential stops with self-host guidance.
- Daemon mode never offers anonymous hosting, never prompts, and never creates
  a TokiAPI invite; incomplete config exits 2 with a hint to set
  `TOKIMEKI_TOKEN`/`TOKIMEKI_MASTER_TOKEN` or run `tokimeki login`
  interactively.
- `tokimeki login` accepts `TOKIMEKI_TOKEN` (Host JWT or namespace token) from
  the explicit process environment or a hidden prompt, validates it with
  `/auth/whoami`, writes one line to `~/.tokimeki/credentials`, and sets it
  active in `~/.tokimeki/relay.json`. It rejects `TOKIMEKI_MASTER_TOKEN` and
  never writes a session token or parses JWT expiry. A token already saved in
  config.json is not reused silently; run login to re-authenticate.
- `tokimeki host` dispatch: no args = claude; `claude`/`pi`/built-in ACP/
  `TOKIMEKI_WINDOW_TUI` entries host directly; ACP aliases (`cursor-agent`,
  `qodercn`, `qoderclicn`, `cbc`) dispatch like their catalog command;
  `run -- <cmd>` and unknown/`--` use run semantics. Leading flags after
  `host` are a usage error; put global flags first
  (`tokimeki --daemon host claude`).
- `tokimeki --help` is the agent/harness contract: stdout vs stderr, daemon
  events (`tokimeki-event: ` JSON v1), exit codes 0/1/2, config precedence, and
  examples. `tokimeki host --help`, `attach --help`, `login --help`, and
  `relay --help` cover the per-command forms.

### Share output and passcode

- Interactive TTY hosts share by default; there is no QR switch. When a
  TokiAPI share artifact exists, the CLI prints the web URL, attach page URL,
  and a compact Unicode QR to **stderr**, then waits for Enter before the
  alternate-screen viewport.
- Non-TTY/daemon hosts print no share URL or QR and do not create a TokiAPI
  invite. stdout, daemon events, and files never receive share artifacts.
- `shareProvider=tokiapi` credentials call `POST /api/tokimeki/host/invite`;
  anonymous onboarding gets the artifact from `anon-host`. This requires a Host
  JWT; static/self-hosted tokens (`shareProvider=none`) make no TokiAPI call
  and print the relay onboarding-site URL instead.
- The QR/share URL is a capability secret; do not paste it into chat/logs. The
  passcode is never embedded; share it separately.
- Host and attach accept `--passcode <value>`/`TOKIMEKI_PASSCODE`; attach's
  explicit value suppresses the invite passcode prompt. Wrong passcodes and
  opaque tokens can lock out; do not retry in a loop.

## Modes and onboarding (v1.4, CLI >= 0.1.5)

- **interactive** (TTY default): doctor-first startup; missing relay/token
  configuration opens the host or attach wizard. `--interactive` forces it and
  exits 2 without a TTY.
- **daemon** (non-TTY default): no prompts, no stdin interaction. `--daemon` or
  `TOKIMEKI_MODE=daemon` forces it.
- Daemon events go to **stderr** as one-line JSON prefixed `tokimeki-event: `
  (`ready`/`status`/`error`/`report`, schema v1). stdout stays terminal bytes,
  or the doctor report. Do not merge stdout/stderr when parsing events. Events
  are not suppressed by `TOKIMEKI_LOG_LEVEL=silent` or the local viewport.
- Exit codes: `0` success, `1` runtime/connection, `2` configuration.
- `tokimeki acp list` shows the 14 catalog applications in stable order and
  prints the default `TOKIMEKI_WINDOW_TUI` dispatch names, including aliases
  (`cursor=cursor-agent; qoder=qoderclicn,qodercn; codebuddy=cbc`) in the
  non-detect output.
  `tokimeki acp list --detect` reports only “a same-named executable exists in
  PATH”; it never executes detected binaries, never edits `TOKIMEKI_WINDOW_TUI`,
  and never auto-hosts.

## Onboarding shortcuts (v1.4, CLI >= 0.1.5)

- `tokimeki --config <tokimeki-config.json> claude` hosts directly from a
  TokiAPI-downloaded version 1 envelope. `TOKIMEKI_CONFIG_FILE` is the equivalent
  env input for harnesses; `--config` wins with a warning. The file must be a
  regular, non-symlink file, ≤64 KiB, and 0600 on POSIX when it contains
  secrets. `--config` is host-only (claude/pi/run/ACP).
- `tokimeki attach https://tokiapi.app/#t-<code>` exchanges the invite through
  `POST /api/tokimeki/attach/cli` and attaches. `TOKIMEKI_ATTACH_URL` is the
  equivalent env input; the value `-` reads one line from stdin. The share URL
  is a capability secret; prefer env/stdin over argv.
- `TOKIMEKI_CONFIG_FILE` and `TOKIMEKI_ATTACH_URL` are removed from the hosted
  PTY environment along with the token/passcode/tunnel secrets.

## Host a session

There are two host credentials:

- `TOKIMEKI_TOKEN` — the normal credential: a TokiAPI **Host JWT** or a static
  **namespace token**. The CLI treats it as an opaque string (no parsing, no
  expiry checks) and always sends it on `X-Tokimeki-Token`. Requires
  `TOKIMEKI_NAMESPACE`.
- `TOKIMEKI_MASTER_TOKEN` — the **single-owner fallback credential**: one
  person exclusively owning a relay needs only this token. A relay with at
  least one valid `TOKIMEKI_NAMESPACE_TOKENS` entry rejects it (and root `*`
  takeover stops working), so prefer `TOKIMEKI_TOKEN` whenever the relay is
  shared.

```bash
export TOKIMEKI_RELAY_URL=wss://relay.example.com
export TOKIMEKI_MASTER_TOKEN=<relay-master-token>

tokimeki claude
# or: tokimeki pi
# or: tokimeki run -- htop
```

Shared relays use `TOKIMEKI_TOKEN` (namespace token or TokiAPI Host JWT) with a
required namespace. A host may only create sessions named `<namespace>.<slug>`;
the relay derives the namespace from the verified credential and rejects any
other prefix:

```bash
export TOKIMEKI_RELAY_URL=wss://relay.example.com
export TOKIMEKI_TOKEN=<team-a-host-token>   # namespace token or Host JWT
export TOKIMEKI_NAMESPACE=team-a

tokimeki claude
# session defaults to team-a.<hostname>-<cwd>; set TOKIMEKI_SESSION to override
```

`TOKIMEKI_NAMESPACE` and `TOKIMEKI_TOKEN` are a pair: both must be set
together, the CLI exits 2 if one is missing, and every generated command or
example names both. `TOKIMEKI_TOKEN` takes precedence over
`TOKIMEKI_MASTER_TOKEN` when both are set (with a warning); the token is never
written to disk, argv, URLs, or logs, and it is removed from the hosted PTY
environment like the other secrets. `TOKIMEKI_NAMESPACE_TOKEN` is **retired**:
a non-empty value exits 2 with a hint to rename it to `TOKIMEKI_TOKEN`.

The CLI can read `~/.tokimeki/config.json`
(`%USERPROFILE%\.tokimeki\config.json` on Windows): a flat JSON object of
`TOKIMEKI_*` keys with string/number/boolean values. Precedence is explicit
environment variables > `--config`/`TOKIMEKI_CONFIG_FILE` > `TOKIMEKI_CONFIG`
> config.json > defaults. Host credentials are selected per source layer, so a
stale credential in the file cannot shadow an explicit environment credential.

Since v1.4 (CLI >= 0.1.5) the onboarding wizard may **write** this file only
after the user explicitly confirms “save”: only
`TOKIMEKI_RELAY_URL`, `TOKIMEKI_NAMESPACE`, `TOKIMEKI_TOKEN`,
`TOKIMEKI_SESSION`, and `TOKIMEKI_SESSION_TOKEN` are written, with 0600
(POSIX), atomic replacement, no-follow, and a 0700 directory. It never writes
master/passcode/tunnel/TURN/JWT secrets, invite URLs, or `TOKIMEKI_MODE`; a
JWT-shaped session token is rejected. An existing file with insecure
permissions or invalid JSON is refused (never auto-chmodded). A separate
`~/.tokimeki/history.json` (0600, ≤20 entries) stores relay/session and, when
the user saves it, an opaque OSS session token; host tokens, passcodes, invite
URLs, and hosted Session JWTs are never written. Optional `expiresAt`,
`credentialKind`, and `savedAt` may sit beside those keys. Old files without
them still load. When `expiresAt` is in the past, startup ignores the saved
host/session token and prints a warning instead of reconnecting with it.
`tokimeki history` lists non-secret metadata, `history remove <session>`
deletes one entry, and `history clear` empties the file. `history purge --yes`
drops expired entries and strips saved session tokens from the rest.
`config purge --yes` removes saved credentials and lifecycle fields, and keeps
the relay URL, namespace, and session id. Neither command runs without
`--yes`. Delete either file to fall back to env/defaults.

On startup the host prints a banner:

```text
[tokimeki] session: <hostname>-<cwd-or-session>
[tokimeki] relay: wss://relay.example.com
[tokimeki] viewers: 0
[tokimeki] window: 120x40
[tokimeki] viewer config (secret, copy as one line): {"version":1,"relayUrl":"wss://relay.example.com","session":"...","sessionToken":"...","window":{"cols":120,"rows":40}}
[tokimeki] hint: press F12 to show this again
```

The viewer config line is the complete JSON envelope a viewer needs. Treat it
as a secret. The host owns the PTY; closing the host or pressing Ctrl-C in the
hosted program ends the session.

### Viewer config and the F12 connection menu

`TOKIMEKI_CONFIG` accepts a JSON object (no YAML). Fields map to the usual
`TOKIMEKI_*` variables; explicit environment variables win, and empty
environment placeholders do not erase config values.

```powershell
$env:TOKIMEKI_CONFIG='{"version":1,"relayUrl":"wss://relay.example.com","session":"demo","sessionToken":"...","window":{"cols":120,"rows":40}}'
tokimeki attach
```

In the host's full-screen viewport, press **F12** to open the connection menu
(v1.4; the old invite-only overlay is gone). The menu shows relay/namespace/
session, the viewer session token masked by default, viewer/listener counts,
transport/relay state, and the window size. Items, in displayed order:

1. Refresh status
2. Show/hide the session token
3. Copy the exact viewer config JSON (OSC 52)
4. Copy the anonymous-host invite URL (only when the host was started from the
   TokiAPI anonymous path; memory-only, never saved; omitted otherwise, which
   shifts later numbers by one)
5. Debug log (debug mode with a non-zero log ring only)
6. Resize the hosted window (host only; enters an arrow-key/preset editor,
   Enter applies through the normal resize pipeline)

The debug log opens as a paged view **inside the same banner**, not as a
full-screen log view. Press `d` (or select the item) to open it, PgUp/PgDn to
move one page, and Esc to return to the menu; F12/Ctrl-] closes the whole
banner from either page. Offset zero is the newest page; older pages keep their
distance from the newest line while new logs arrive, and each log line is
truncated to the banner width without wrapping. The page exists only when
`TOKIMEKI_LOG_LEVEL=debug` and `TOKIMEKI_LOG_VIEW_ROWS > 0`; otherwise the item
is absent and `d` does nothing in the menu.

When the host has a TokiAPI share artifact (`shareProvider=tokiapi` and an
invite was created), the main menu also shows the real share URL and a
`Show share QR / URL` item. Press `q` to open the in-banner share page: it
shows the web URL, the attach page URL when present, and the same terminal QR
as the startup banner. Press `q` or Esc to return to the connection menu;
F12/Ctrl-] closes the whole banner. The QR is never wrapped: on a terminal too
narrow or too short it is replaced by a `terminal too narrow/short for QR`
hint with the URLs. `shareProvider=none` or a failed invite keeps the old menu
without share lines or the `q` shortcut. The share page is local-only; the URL
is a capability secret and is never logged, written, or sent to the relay. If a
passcode is required, the footer says it must be shared separately and never
shows the value.

**F11 is not a local shortcut.** With the banner closed, F11 bytes are
forwarded to the hosted program like any other input. With the menu, log page,
share page, or size page open, F11 is consumed and does not switch pages or
reach the PTY.

Viewers/listeners get status, show/hide token, copy viewer config,
reconnect/resync, disconnect (local only), and the same debug log page in debug
mode. Listeners remain read-only and send no input/ACK/resize. Host credentials
(`TOKIMEKI_TOKEN`/master) are never shown. Press `s` to toggle reveal, `c` to
copy, digits to select, Esc to close; menu bytes never reach the hosted PTY.

- `TOKIMEKI_INVITE_KEY` selects the menu key: `f12` (default), `ctrl-]`, or
  `off`.
- The menu requires the full-screen viewport. Legacy `TOKIMEKI_WINDOW=off` and
  headless hosts only have the startup banner.
- `TOKIMEKI_CONFIG` and its mapped token fields are removed from the hosted PTY
  environment; the config is never written to disk or uploaded to the relay.

If the banner has scrolled away and the menu is disabled, there is no
protocol-only way to recover the token: it exists only in the host process and
terminal output. Set `TOKIMEKI_SESSION_TOKEN` explicitly if you need a stable,
externally supplied credential.

### Fixed TUI window

For commands listed in `TOKIMEKI_WINDOW_TUI` (default: the 14 ACP applications
plus aliases,
`claude,pi,codex,gemini,cursor,cursor-agent,aider,opencode,goose,amp,kimi,qoder,qoderclicn,qodercn,codebuddy,cbc,zcode,omp`),
the host creates one
session-level logical grid (`TOKIMEKI_WINDOW_SIZE`, default `120x40`). Viewer
`resize` messages and local terminal resizes no longer change the hosted PTY;
the TUI is not laid out again when someone attaches. The F12 host menu can
resize the window for the session (fixed windows update the session-level grid
live; `latest`/`min` follow their normal policy).

The local terminal is split into:

```text
TUI viewport        (letterboxed when larger, cursor-following crop when smaller)
status bar          (always the bottom row; no token)
```

The main screen never reserves a corner or side log area, and there is no
L-shaped layout or 120/118-column hysteresis: the TUI always fills the
rectangle above the status bar. Debug logs are available on demand through the
F12 banner's paged log page (see above). `TOKIMEKI_LOG_VIEW_ROWS` sets the
log-ring/page capacity (default 200, max 2000, `0` disables the log page);
`TOKIMEKI_LOG_PANEL_ROWS` is deprecated and only acts as a fallback capacity
when the new key is unset.

`TOKIMEKI_WINDOW=off` restores the legacy raw/resize behavior. A headless host
(stdout not a TTY) still keeps the PTY fixed; it just does not draw a local
viewport.

#### Live fixed-grid resize (v1.8; legacy-client eviction in the F12 update)

The F12 menu's “Resize hosted window” editor works for fixed TUI windows. The
editor starts from the current grid and supports:

- left/right ±1 column, up/down ±1 row, PgUp/PgDn ±10 rows;
- presets `a` = 80x24, `b` = 120x40, `c` = 160x48, `m` = 60x48 (phone
  portrait), and `l` = 120x18 (phone landscape). A preset only writes the
  numbers; the arrow keys still adjust them afterwards;
- Enter applies. On a fixed host the size page stays open and reports the
  outcome, for example `applied 120x40 · 2 live · 1 reconnecting`,
  `applied 120x40 · already current`, or `pending 120x40 · ...` while a
  snapshot pass is still in flight. Esc never applies. On `latest`/`min`/
  `pinned` hosts Enter closes the menu first and applies through the normal
  resize pipeline without an in-page result.

A fixed resize fails only when the fixed window is not active, the relay is
not ready yet, or the relay's `welcome` does not advertise `display.resize`;
the size page keeps that reason and the PTY is left unchanged. Connected
clients no longer block the resize:

- Clients that advertised `display.resize = 1` receive `display-size`, rebuild
  their local grid in place, ignore incremental output until the host's
  recovery snapshot arrives, and stay connected. `TOKIMEKI_WINDOW=off`
  viewers also advertise it while rendering no fixed viewport, so they ignore
  the message instead of being treated as old clients.
- Viewers/listeners that did not advertise it (an old CLI, or a web viewer
  that has not opted in) are retired by the relay with
  `error{code:"slow_consumer"}` and close code `4000` reason `display_size`,
  after the relay stored the new grid and forwarded `display-size` to
  supporting clients. They re-attach and read the new grid from
  `welcome.clients[].capabilities.display.fixed`. An old CLI treats 4000 as
  fatal (exit 1) and must be upgraded/restarted; the TokiAPI web viewer
  reconnects per its contract.
- The host, observers, and agents are never retired, and no `host-exited` is
  sent.
- Eviction happens only when the announced grid actually changes. A host
  reconnect that resends the same size (repair) retires nobody; a restarted
  host with a new fixed size does retire undeclared clients, because the relay
  compares against the last grid persisted in session metadata rather than the
  restarted host's `hello` copy.
- On apply, the host updates the PTY, sends `display-size`, and schedules a
  fresh snapshot for every viewer and listener. If a snapshot pass is already
  in flight, the new size is deferred until it completes so an old-grid
  snapshot cannot arrive after `display-size`.
- Relay and CLI are upgraded together, relay first. An old relay still
  forwards `display-size` but does not retire undeclared clients, so those can
  remain on the old grid; the CLI does not restore the per-client gate.

Focused live e2e (host + two viewers + listener, legacy viewer/listener
eviction, late-join and reconnect, same-size and new-size host restart):
`npm run e2e:display-resize` with `TOKIMEKI_RELAY_URL` and a host credential,
after `npm run build`.

### Other TUI commands

`TOKIMEKI_WINDOW_TUI` is also the dynamic subcommand allow-list:

```bash
export TOKIMEKI_WINDOW_TUI=claude,pi,htop
tokimeki htop
# equivalent: tokimeki run -- htop
```

Matching is by executable basename (case-insensitive; Windows `.exe/.cmd`
suffixes are ignored). Unknown commands that are not listed are rejected with a
usage error, so a typo never spawns anything implicitly. `claude`, `pi`, `run`,
`attach`, `doctor`, and `help` always keep their built-in meaning, even if they
appear in the list. `--help`/`-h`/`--version` for a listed command runs locally
without relay configuration.

Useful host variables:

| Variable | Default | Meaning |
|---|---|---|
| `TOKIMEKI_RELAY_URL` | — (required) | `wss://` relay endpoint |
| `TOKIMEKI_TOKEN` | — | Opaque host credential: TokiAPI Host JWT or static namespace token; requires `TOKIMEKI_NAMESPACE`; takes precedence over `TOKIMEKI_MASTER_TOKEN` |
| `TOKIMEKI_NAMESPACE` | — | Namespace name (`^[a-z0-9][a-z0-9_-]{0,31}$`), required with `TOKIMEKI_TOKEN` |
| `TOKIMEKI_MASTER_TOKEN` | — | Single-owner fallback credential (one person owning a relay); rejected once the relay has valid namespace tokens |
| `TOKIMEKI_SESSION` | `<namespace>.<hostname>-<cwd>` or sanitized hostname+cwd | Session name (ASCII/`._-`, <=64 chars); token mode auto-prefixes `<namespace>.` |
| `TOKIMEKI_SESSION_TOKEN` | generated | Per-session viewer token; generated value is printed once. Viewers may also receive a TokiAPI Session JWT (opaque to the CLI) |
| `TOKIMEKI_PASSCODE` | — | Optional per-session passcode for host and attach (6..128 visible ASCII chars; letters/digits/`. _ ~ @ # * + = : -`). Host sends only a PBKDF2 verifier; viewers send `X-Tokimeki-Passcode`. Prefer this over `--passcode`. Not the TokiAPI session token (6–8 digits) |
| `TOKIMEKI_CREDENTIAL` | — | Select a stored credential by alias, or by namespace when no alias exists (`~/.tokimeki/credentials`) |
| `TOKIMEKI_P2P` | `auto` | `off` forces the Worker relay |
| `TOKIMEKI_ICE_TRANSPORT_POLICY` | `all` | `relay` restricts ICE to TURN (test/forced TURN) |
| `TOKIMEKI_RESIZE_POLICY` | `latest` | `latest`, `min`, or `pinned`; ignored when the fixed TUI window is active |
| `TOKIMEKI_PTY_SIZE` | — | `<cols>x<rows>`; overrides `TOKIMEKI_WINDOW_SIZE` when set |
| `TOKIMEKI_WINDOW` | `tui` | `tui`: use `TOKIMEKI_WINDOW_TUI`; `on`: every host command; `off`: legacy raw/resize behavior |
| `TOKIMEKI_WINDOW_TUI` | 14 ACP applications + aliases | Comma-separated command basenames that use the fixed TUI window and dynamic dispatch (`claude,pi,codex,gemini,cursor,cursor-agent,aider,opencode,goose,amp,kimi,qoder,qoderclicn,qodercn,codebuddy,cbc,zcode,omp` by default); an explicit list replaces the default |
| `TOKIMEKI_WINDOW_SIZE` | `120x40` | Fixed logical TUI window; viewers cannot change it; the F12 host menu can resize it for the session |
| `TOKIMEKI_LOG_VIEW_ROWS` | `200` | Debug log-ring capacity for the F12 banner log page (max 2000; `0` disables the page) |
| `TOKIMEKI_LOG_PANEL_ROWS` | — | **Deprecated.** Parsed only as a fallback capacity when `TOKIMEKI_LOG_VIEW_ROWS` is unset; no longer affects layout (v1.4) |
| `TOKIMEKI_INVITE_KEY` | `f12` | Local connection-menu key: `f12`, `ctrl-]`, or `off`; F11 is ordinary input |
| `TOKIMEKI_MODE` | — | `interactive` or `daemon`; top-level `--interactive`/`--daemon` override it; non-TTY defaults to daemon |
| `TOKIMEKI_CONFIG_FILE` | — | Envelope file layer for host commands (same as `--config`); host-only |
| `TOKIMEKI_ATTACH_URL` | — | Share URL input for `tokimeki attach`; `-` reads one line from stdin |
| `TOKIMEKI_TOKIAPI_URL` | `https://tokiapi.app` | TokiAPI provider base override for local/test harnesses; https or loopback http only |
| `TOKIMEKI_TOKIAPI_ORIGIN` | — | Explicit TokiAPI origin (`https://tokiapi.app`, `https://stg.tokiapi.app`, or same-host/sibling origin bound to `TOKIMEKI_RELAY_URL`) enabling `shareProvider=tokiapi` for env/config hosts without stored `relay.json` metadata (required for remote `spawn-shell` invites when not using `tokimeki login`) |
| `TOKIMEKI_ALLOW_SPAWN` | `0` (off) | Opt-in remote child-shell spawning (`spawn-shell` v1.2, CLI >= 0.1.14). Same as top-level `--allow-spawn` |
| `TOKIMEKI_MAX_SPAWN_CHILDREN` | `4` | Maximum concurrent spawned child shells per root host (`1..8`) |
| `TOKIMEKI_CONFIG` | — | Optional JSON config envelope; maps fields to `TOKIMEKI_*` variables; explicit env > `--config` file > this string > `~/.tokimeki/config.json`; JSON only |
| `TOKIMEKI_TERM` | `xterm-256color` | PTY TERM |
| `TOKIMEKI_COLORTERM` | `truecolor` | PTY COLORTERM |
| `TOKIMEKI_HEARTBEAT_SECONDS` | `25` | WebSocket heartbeat; `0` disables |
| `TOKIMEKI_SCROLLBACK_LINES` | `1000` | Headless screen scrollback |
| `TOKIMEKI_SNAPSHOT_MAX_BYTES` | `262144` | Snapshot size budget |
| `TOKIMEKI_LISTENER_SNAPSHOT_MS` | `1000` | Read-only listener snapshot interval (250–60000 ms) |
| `TOKIMEKI_P2P_DRAIN_BYTES_PER_SEC` | — (off) | v1.7 slow-P2P fallback: when a ready P2P/TUN link buffers at least 64 KiB, return only that viewer to the relay if its 3 s drain rate stays below this many bytes/s; unset/`0` disables |
| `TOKIMEKI_SEND_PACE_BYTES_PER_SEC` | — (off) | v1.7 host send pacing: snapshots and OUTPUT frames above 1024 bytes share this byte rate; smaller OUTPUT is queued first; unset/`0` keeps today's immediate writes |
| `TOKIMEKI_TUNNEL` | `off` | `auto` runs the P2P-only AEAD/ARQ tunnel |
| `TOKIMEKI_TUNNEL_FEC` | `off` | `xor` emits AEAD parity for single-loss recovery |
| `TOKIMEKI_TUNNEL_SECRET` | — | Optional >=16-byte shared secret for relay-blind tunnel keys |
| `TOKIMEKI_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` |

### Remote child shell spawning (v1.2, CLI >= 0.1.14, opt-in)

Remote viewers (such as the TokiAPI `/tokimeki` multi-session workspace) can
request a new shell session from an already-connected root host when the host
explicitly opts in:

```bash
export TOKIMEKI_ALLOW_SPAWN=1
export TOKIMEKI_TOKIAPI_ORIGIN=https://tokiapi.app
# or pass the global flag: tokimeki --allow-spawn claude
tokimeki claude
```

- **Default off:** without `--allow-spawn` / `TOKIMEKI_ALLOW_SPAWN=1`, the host
  does not advertise `capabilities.spawn` and answers any `spawn-shell` with
  `spawn_disabled`.
- **Allowlisted shells & working directory:** requests are restricted to the
  allowlisted shell kinds (`default`, `bash`, `zsh`, `sh`, `fish`, `pwsh`,
  `powershell`, `cmd`) actually available on the host OS, and `cwd` is limited
  to `inherit` (parent host cwd) or `home`.
- **Bounded & non-nested:** at most `TOKIMEKI_MAX_SPAWN_CHILDREN` (default `4`,
  `1..8`) active children may run simultaneously. Each child runs as a headless
  `HostSession` with `allowSpawn: false` (nested spawning from child shells is
  forbidden) and shuts down cleanly when the parent host exits.
- **Passcode & invite security:** children automatically inherit the parent's
  `TOKIMEKI_PASSCODE` (if set). The host calls `POST /api/tokimeki/host/invite`
  on its bound `tokiapiOrigin` (`tokiapi.app` and `stg.tokiapi.app` are both
  trusted for `relay.tokiapi.app`) and sends the invite back to the requesting
  viewer via unicast `spawn-shell-result`; the relay overwrites `from`,
  throttles requests to 1 per 2 s per viewer, and never broadcasts child
  invites.

## Attach from another machine

```bash
export TOKIMEKI_RELAY_URL=wss://relay.example.com
export TOKIMEKI_SESSION=<host-session-name>
export TOKIMEKI_SESSION_TOKEN=<session-token>

tokimeki attach
```

Attach needs `TOKIMEKI_SESSION` and `TOKIMEKI_SESSION_TOKEN`; it does **not**
need the relay master token. The viewer enters the alternate screen, applies
the current snapshot, and forwards keyboard input.

Interactive first-time attach (v1.4, CLI >= 0.1.5) runs doctor first, then the
attach wizard: paste a TokiAPI invite URL/code, paste a version 1 viewer config
JSON, restore a saved history entry, or enter relay/session/token manually.
The connection test reuses the real attach connection; a pre-ready failure
returns to the wizard without leaving raw mode/alternate screen behind. Hosted
Session JWTs and invite codes stay in memory and are never written to
config/history.

Share URL form:

```bash
tokimeki attach "https://tokiapi.app/#t-<code>"
# equivalent: TOKIMEKI_ATTACH_URL='https://...#t-<code>' tokimeki attach
# stdin (no shell history): echo '<url>' | tokimeki attach -
```

The URL origin is the TokiAPI provider; the returned `tokimekiRelayUrl` must be
wss and bound to that origin, otherwise the CLI refuses the exchange. 410
(invalid/expired), 429 (Retry-After), 503 (not configured), and a required
passcode are reported without automatic retry storms. `mode=listener` attaches
as a listener automatically; a viewer invite combined with `--listen` exits 2.

`TOKIMEKI_SESSION_TOKEN` may be either the host's opaque session token or a
TokiAPI **Session JWT** issued by an invite (`POST /api/tokimeki/attach/cli`).
The CLI treats both as opaque values; the relay verifies the JWT and skips the
opaque hash comparison. If the host set `TOKIMEKI_PASSCODE`, viewers must also
set it (sent as `X-Tokimeki-Passcode`) or pass `--passcode <value>` before
`attach`; the explicit value also suppresses the invite passcode prompt. Wrong
passcodes lock the failing IP for 60 seconds after five failures, with a
per-session 50-failures/60-seconds backstop for distributed sources.

- **Config envelope:** the host's `viewer config` JSON can be passed as
  `TOKIMEKI_CONFIG` instead of setting `TOKIMEKI_RELAY_URL`,
  `TOKIMEKI_SESSION`, and `TOKIMEKI_SESSION_TOKEN` separately.
- **Disconnect/reconnect:** the host PTY stays alive; a reconnecting viewer
  requests a fresh snapshot. The reconnect backoff is 1 s..30 s with jitter.
  A relay that rejects the WebSocket upgrade with HTTP 429 is retried at most
  six times consecutively; the sixth consecutive 429 is fatal (`session_full`,
  exit 1) with a “session may be full or rate-limited, retry later” message.
  A successful upgrade or any non-429 response resets the count, so `503`
  (for example `jwks_unavailable`) keeps the previous unlimited retry policy.
- **Multiple viewers:** all viewers share control. With a fixed TUI window,
  attaching or resizing a viewer never changes the host PTY; each viewer only
  changes its own local viewport.
- **Fixed window discovery:** the viewer reads the host's
  `capabilities.display.fixed` from `welcome.clients`. If present, it renders
  the fixed grid through a local mirror with a bottom status bar. Old hosts or
  old relays without that metadata fall back to legacy raw rendering and the
  existing resize policy. Debug logs appear on demand in the F12 banner's log
  page; the main screen has no corner log area.
- **Live fixed-grid updates (v1.8):** the viewer advertises
  `display.resize = 1` (listeners too). When the host sends `display-size`, it
  rebuilds its mirror/viewport at the new grid, ignores incremental output
  until the host's recovery snapshot arrives (relay ACKs continue), and
  requests a resync if no snapshot arrives within about a second. Listeners
  apply the next periodic snapshot and never send input/resize/ACK/resync.
  `TOKIMEKI_WINDOW=off` viewers still advertise `display.resize = 1` with
  empty `modes` and ignore `display-size`, so a fixed-grid host resize does not
  retire them.
- **Small terminals:** the viewport letterboxes the grid when the local
  terminal is larger, and crops with cursor-following when it is smaller.
  Mouse clicks are mapped from local coordinates into the logical grid.
- **Exit:** Ctrl-C is forwarded to the hosted program; quitting the viewer
  restores the local terminal.
- **P2P:** with `TOKIMEKI_P2P=auto` the viewer may switch to a WebRTC
  DataChannel. Large P2P switch/resync snapshots use the DataChannel when both
  peers advertise `transports.fragmentation`; otherwise they stay on the relay
  `SNAPSHOT_TO` path.
- **ICE refresh/retry:** clients refresh ICE credentials before `iceExpiresAt`.
  If a not-yet-ready P2P attempt fails (~12 s), the host refreshes to the next
  usable TURN provider once and renegotiates; a second failure stays on relay.
- **LAN hint:** when both selected ICE candidates are loopback/private/link-local,
  P2P debug logs include `lan=yes` (otherwise `lan=no`). The hint is diagnostic
  only and does not change candidate selection or relay fallback.
- **Adjacent-network optimization:** mDNS and peer fan-out are not implemented;
  peer fan-out remains a design-only, default-off future item.
- **TURN:** set `TOKIMEKI_ICE_TRANSPORT_POLICY=relay` to require TURN; with no
  usable TURN the attempt times out and falls back to the relay. The CLI only
  uses TURN over UDP (libjuice).

### Read-only listener (v1.1)

```bash
export TOKIMEKI_RELAY_URL=wss://relay.example.com
export TOKIMEKI_SESSION=<host-session-name>
export TOKIMEKI_SESSION_TOKEN=<session-token>

tokimeki attach --listen
```

`--listen` connects with the `listener` role instead of `viewer`:

- The host sends one full ANSI snapshot immediately and then every
  `TOKIMEKI_LISTENER_SNAPSHOT_MS` (default 1000 ms; 250–60000 ms).
- Local keyboard input is ignored. Ctrl-C stops only the local listener and is
  never written to the hosted PTY.
- The listener never sends input, resize, ACK, resync, or P2P signaling. It
  does not affect viewer flow control or PTY sizing and never attempts P2P.
- It receives only relay `SNAPSHOT_TO` (plus presence/host-exited); there is no
  incremental output in this version.
- If the relay predates v1.1 listener support, the CLI prints an actionable
  `not_implemented` error and exits non-zero instead of falling back to a
  shared-control viewer.
- Relay operators can cap concurrent listeners with
  `TOKIMEKI_MAX_LISTENERS` (default 8; listeners also count toward
  `TOKIMEKI_MAX_CLIENTS_PER_SESSION`).
- Mixed versions: a v1.1 relay with a pre-v1.1 host still delivers snapshots
  (the old host treats the listener as a viewer), but the old host may attempt
  P2P signaling that the relay rejects. Upgrade the host to v1.1 for clean
  listener handling.

## Doctor

```bash
TOKIMEKI_RELAY_URL=wss://relay.example.com \
TOKIMEKI_TOKEN=<host-token-or-jwt> \
TOKIMEKI_NAMESPACE=team-a \
  tokimeki doctor
```

`doctor` checks PTY spawn support, relay `/healthz`, config-file state, and
host authentication configuration. It recognizes `TOKIMEKI_TOKEN`
(preferred) and `TOKIMEKI_MASTER_TOKEN` (single-owner fallback) plus
`TOKIMEKI_NAMESPACE`, and warns about missing or conflicting values without
printing tokens. It probes the authenticated `/auth/whoami` endpoint with the
effective credential on `X-Tokimeki-Token` and echoes only the response's
`authMode` (`jwt`/`namespace`/`master`) and safe fields (namespace, token_use,
scopes, expiry, TURN provider); a mismatch between the whoami namespace and
`TOKIMEKI_NAMESPACE` produces a warning. Older relays without whoami, or a
relay where the credential is rejected (for example the fallback token after
namespace tokens were enabled), produce a warning with migration hints — not a
failure. Structural problems (invalid config JSON, bad permissions, the
retired `TOKIMEKI_NAMESPACE_TOKEN` key) still exit 2 before doctor runs.

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | Success |
| `1` | Runtime/connection failure, a failed `doctor` check, or CLI usage error |
| `2` | Invalid `TOKIMEKI_*` configuration at host/attach startup |

## P2P / TURN / relay selection

1. `TOKIMEKI_P2P=off` — Worker relay only.
2. `auto` — attempt WebRTC per viewer; if a not-yet-ready attempt fails within
   ~12 s, refresh to the next usable TURN provider once and retry, then resume
   relay output and request a fresh snapshot.
3. `TOKIMEKI_ICE_TRANSPORT_POLICY=relay` — force TURN candidates for testing;
   no usable TURN means timeout + relay fallback.
4. Relay fallback is always available; control/signaling always use the relay.

### Slow-P2P fallback and send pacing (v1.7, default off)

Two host-side switches control what happens after a DataChannel completes ICE
but the path is slow. Both are disabled unless their environment variable is
set to a positive integer; invalid values log a warning and disable the option
without aborting the host.

- **Slow-P2P fallback (`TOKIMEKI_P2P_DRAIN_BYTES_PER_SEC`).** Once a viewer's
  P2P link is `ready` and relay output for it is suppressed, the host samples
  its send buffer every 250 ms. The buffer is `bufferedAmount` for the reliable
  DataChannel or `pendingBytes` for the TUN profile. Below 64 KiB the link is
  treated as idle and stays on P2P. At 64 KiB or more the host opens a 3 s
  window and computes `drained = startBuffered + bytesWritten - endBuffered`.
  If the resulting rate is below the configured value, only that viewer gets
  the existing `transport failed` message and a fresh relay snapshot; the P2P
  pause reason is released. A slow but idle P2P link is not returned.
- **Send pacing (`TOKIMEKI_SEND_PACE_BYTES_PER_SEC`).** The host charges every
  encoded snapshot and every OUTPUT frame above 1024 payload bytes against a
  process-wide token bucket holding one second of the configured rate. OUTPUT
  payloads of 1024 bytes or less go to a priority queue; large OUTPUT keeps
  sequence order, so only snapshots can be passed by the priority queue. A
  viewer that already applied newer OUTPUT treats such a snapshot as stale and
  requests a resync if it needs the boundary; the host's normal snapshot path
  recovers it. A snapshot starts within 8 s even at a lower configured rate,
  staying under the existing 10 s fragment reassembly limit. The pacer queue pauses the shared
  PTY above 1 MiB and resumes at 256 KiB, in addition to the existing
  relay/P2P/TUN watermarks. When pacing is off, frames are written immediately
  as before.

Falling back returns terminal bytes to the Worker relay, which can still see
them by design; neither switch changes the wire format or adds error codes.

## TUN profile (v1.1, opt-in)

`TOKIMEKI_TUNNEL=auto` adds an application-layer tunnel for terminal bytes on
top of an unreliable/unordered WebRTC DataChannel:

- The host creates the unordered DataChannel only after the viewer advertises
  the exact `tunnel` capability (`version:1`, `arq:"selective-repeat"`,
  `crypto:"aes-256-gcm"`, matching `keyMode`, `maxFrameSize:16339`).
- Records use AES-256-GCM with HKDF direction keys, selective-repeat ARQ
  (window 64), and a bounded retransmission budget. Control messages,
  snapshots, resize, signaling, and relay ACK flow-control stay on their
  existing v1 paths.
- `TOKIMEKI_TUNNEL=off` (default) keeps the v1 reliable DataChannel behavior.
  A tunnel mismatch or failure falls back to the relay and requests a fresh
  snapshot; the PTY/TUI session is not terminated.
- `keyMode` is `session-token` by default. The relay has seen the session
  token and can derive those keys, so this mode is transport hardening only,
  **not** end-to-end encryption. Setting `TOKIMEKI_TUNNEL_SECRET` switches to
  `shared-secret`; the relay cannot derive those keys, so only that mode may
  be described as relay-blind.
- `TOKIMEKI_TUNNEL_SECRET` must be shared out of band between host and viewer.
  It is scrubbed from the hosted PTY environment and redacted from logs. A
  missing secret on one end prevents negotiation (keyMode mismatch) and the
  session stays on the relay. If the values differ while both ends use
  `shared-secret`, the tunnel is negotiated but AEAD authentication fails;
  after the failure threshold it falls back to the relay and requests a fresh
  snapshot.
- `TOKIMEKI_TUNNEL_FEC=xor` (default `off`) emits one AEAD parity record per
  full group of eight data records. The receiver can rebuild exactly one lost
  record; lost parity or multiple losses stay on ARQ. Both peers advertise
  `fec: ["none", "xor"]`; the host offers `xor` only when the peer advertises
  it, otherwise the link keeps the plain F1 dialect. Incoming parity is always
  understood, even when the local sender policy is `off`. FEC does not change
  the ARQ/relay fallback guarantees.
- The relay never forwards `TUNNEL` frames; it still returns
  `not_implemented`. TUN is P2P-only in this release.

Logs redact known tokens. When a fixed viewport owns the screen,
`TOKIMEKI_LOG_LEVEL=debug` keeps logs in a bounded ring that the F12 banner
renders as a paged log page (`TOKIMEKI_LOG_VIEW_ROWS`, default 200; `0`
disables the page). Non-debug logs are buffered and written back to stderr
after the viewport exits. Control characters are stripped at the render
boundary. Legacy/non-TTY sessions keep the existing stderr behavior.

## Troubleshooting

| Symptom | Check |
|---|---|
| `401 unauthorized` | Host credential matches the relay (master or namespace token), the session prefix is `<namespace>.<slug>` in namespace mode, and host/session tokens differ. For viewers this can also mean the session does not exist, the token is wrong, or this IP is temporarily locked after repeated failures |
| `host_offline` | Host is connected to the same relay/session and still running |
| `session_full` | Increase the relay's `TOKIMEKI_MAX_CLIENTS_PER_SESSION`, or wait: six consecutive HTTP 429 upgrade rejections are retried and then reported as fatal |
| Viewer shows only part of the TUI | Local terminal is smaller than `TOKIMEKI_WINDOW_SIZE`; enlarge it or set a smaller fixed size at host start. The status bar shows `view:WxH@x,y` and the camera follows the TUI cursor |
| F12 does not open the connection menu | The menu needs the full-screen host viewport (`TOKIMEKI_WINDOW=off` and headless hosts do not have it). Try `TOKIMEKI_INVITE_KEY=ctrl-]` if the terminal intercepts F12 |
| No “Debug log” item / `d` does nothing | Set `TOKIMEKI_LOG_LEVEL=debug` and `TOKIMEKI_LOG_VIEW_ROWS>0`; both are required for the banner log page |
| `TOKIMEKI_CONFIG` is ignored | It must be valid JSON; precedence is explicit env > `--config` file > `TOKIMEKI_CONFIG` > config.json |
| `--config` says “host commands only” | `--config`/`TOKIMEKI_CONFIG_FILE` are host-only; use `tokimeki attach <share-url>` or the attach wizard |
| `--config sets TOKIMEKI_RELAY_URL without a host credential` | A partial config file would send another layer's token to the file's relay; put the token in the same file or set relay+credential in explicit env |
| attach share URL returns 401/410/429/503 | Session JWT expired/invalid (410), rate limited (429, back off), provider disabled (503); exchange again rather than looping |
| Fixed window never activates | Relay must echo `capabilities` in `welcome.clients`; upgrade/redeploy the relay. Old relays fall back to legacy rendering |
| Fixed window resize shows “relay does not support display-size” | Upgrade/redeploy the relay first; the CLI never falls back to the old per-client gate. The PTY is left unchanged |
| A viewer/listener closes with 4000 `slow_consumer` after a fixed resize | It did not advertise `display.resize = 1` (old CLI or a web viewer that has not opted in). Old CLIs exit 1 and must be upgraded/restarted; the web viewer re-attaches on the new welcome grid |
| A host restart with a new fixed size closes old clients | Expected: the relay compares the repair size against the last announced grid. Same-size reconnects evict nobody |
| `tokimeki htop` says unknown command | Add `htop` to `TOKIMEKI_WINDOW_TUI` or use `tokimeki run -- htop` |
| P2P never opens | Corporate UDP firewall; try TURN or `TOKIMEKI_P2P=off` |
| Tunnel never activates | Both ends need `TOKIMEKI_TUNNEL=auto`, P2P enabled, and the same key mode (`TOKIMEKI_TUNNEL_SECRET` present on both or absent on both) |
| Tunnel falls back to relay | Check debug logs for `tunnel unavailable`; a wrong shared secret, high loss, or oversized frames cause fallback |
| TURN attempt takes ~12 s | Expected when TURN is unreachable; relay takes over |
| Garbled screen after reconnect | Enable `debug` logs and file an issue with the terminal/OS details |
| Local terminal not restored | Run `reset`; report the terminal emulator and OS |
| `spawn-shell` returns `spawn_disabled` / `provider_unavailable` / `quota_exceeded` | Upgrade CLI & relay to `0.1.14+`, start the root host with `--allow-spawn` (or `TOKIMEKI_ALLOW_SPAWN=1`) and a bound `TOKIMEKI_TOKIAPI_ORIGIN` (or `tokimeki login`), or close an existing child shell to free a slot (max `TOKIMEKI_MAX_SPAWN_CHILDREN`, default 4) |

Full relay/TURN deployment: [deploy-cloudflare.md](deploy-cloudflare.md).
All environment variables: [`.env.example`](../.env.example).

## Security

- Host credentials (`TOKIMEKI_TOKEN`, `TOKIMEKI_MASTER_TOKEN`) authenticate
  **hosts**; never give them to viewers. `TOKIMEKI_MASTER_TOKEN` is the
  single-owner fallback credential and stops working once the relay enables
  namespace tokens.
- Session tokens are per session; share them over a trusted channel.
- Tokens are sent in headers, not URLs; the CLI never sends `Authorization`
  (that carrier belongs to web/proxy Host JWT attach).
- A leaked `TOKIMEKI_TOKEN` is valid until expiry: Host JWTs live up to 30
  days with no revocation, and a static namespace token is a shared namespace
  credential — rotate the value in TokiAPI (or in `TOKIMEKI_NAMESPACE_TOKENS`)
  and restart hosts after a leak.
- The relay can see terminal bytes while carrying them. P2P/TURN change the
  transport path; this is not end-to-end encryption. The threat model and
  the TCP/TLS 443 research notes are in
  [censorship-resistance.md](censorship-resistance.md).
