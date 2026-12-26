# tokimeki — technical guide for AI assistants

> This file holds the implementation-level context that is intentionally kept
> out of the user-facing README. Product usage lives in `README.md` /
> `docs/cli.md`; wire contracts live in `docs/protocol.md`.

## What this is

tokimeki shares a live PTY/TUI session (Claude Code, pi, or any terminal
program) between machines. A host owns the PTY; viewers attach from another
machine. Data can travel over:

1. WebRTC DataChannel P2P (direct candidates, then TURN),
2. coturn TURN (`p2p-turn`),
3. Cloudflare Realtime TURN (`p2p-turn`),
4. the Cloudflare Worker/WebSocket relay (always available fallback).

The relay also carries control/signaling, auth, snapshots, ACKs and flow
control. It is self-hostable on Cloudflare Workers + Durable Objects.

## Release identity (0.1.16)

- CLI package: `@limccn/tokimeki` (bin `tokimeki`), version `0.1.16`.
- Protocol package: `@limccn/tokimeki-protocol`, version `0.1.16`; the CLI
  depends on it. Publish protocol **before** the CLI.
- Relay package `@limccn/tokimeki-relay` is private; deploy with Wrangler, not npm.
- License: Apache-2.0 (`LICENSE`, `NOTICE`).
- `npm run release:bump -- <version>` updates the root/workspace versions,
  exact protocol dependencies, and `package-lock.json`; `npm run
  release:check -- <version>` verifies them.
- Merging a PR into `main` with an untagged `package.json` version (or pushing
  a `v<version>` tag) triggers `.github/workflows/release.yml`, which verifies
  first, then publishes protocol before CLI to npmjs (`NPM_TOKEN`) and GitHub
  Packages (`GITHUB_TOKEN`), and finally creates the `v<version>` tag and
  GitHub Release.
- Release steps are documented in `docs/release.md`; do not run
  `npm publish`, create tags, or deploy production without explicit user
  authorization.

## Repository map

```text
packages/protocol/   wire contract: constants, zod control messages, frames, u64, goldens
packages/relay/      Worker + SessionDO: auth, routing, flow control, TURN issuance, storage
packages/cli/        CLI: cli/config, onboarding wizards, host PTY, attach viewer, transport, terminal mirror
packages/onboarding-site/  static no-JWT multi-namespace onboarding page (Workers Static Assets)
skills/tokimeki/     prompt-only universal agent skill + references (v1.5)
scripts/e2e/         live e2e / cross-machine helpers
scripts/perf/        local + cross-NAT performance harnesses (results gitignored)
scripts/release/     version bump/check helper used by the release workflow
docs/                protocol, deployment, CLI, Cloudflare deploy, release, roadmap
assets/              README icon
.trellis/            local Trellis tasks/specs (gitignored)
```

## Relay / SessionDO notes

- `packages/relay/src/index.ts`: public `/healthz` returns only
  `{ok, service, protocolVersion}`; authenticated `GET /auth/whoami`
  accepts the host credential in `x-tokimeki-token` (plus, outside disabled
  JWT mode, `Authorization: Bearer`) and returns `authMode` of
  `jwt`/`namespace`/`master` (with JWT claims / namespace / TURN status) with
  no-store and no secrets; `/ws/<session>` requires a non-empty
  `x-tokimeki-session`; `x-tokimeki-token` upgrades the role to host;
  constant-time comparisons; a host credential equal to the session token is
  rejected; token/master/listener/namespace headers (and, outside disabled
  JWT mode, `authorization`) are removed before forwarding.
- Host auth dispatch by value shape in `x-tokimeki-token`: single-owner
  fallback token `TOKIMEKI_MASTER_TOKEN` first (only while no valid namespace
  tokens exist; disabled — like root `*` takeover — once
  `TOKIMEKI_NAMESPACE_TOKENS` has a valid entry), then JWT-shaped values
  (`jwt-auth.ts`: strict ES256 offline verification, per-isolate JWKS cache
  with 30 s refresh gating, `503 jwks_unavailable`, fail-closed on invalid
  config), then static namespace tokens from `TOKIMEKI_NAMESPACE_TOKENS`
  (JSON `{ "<namespace>": "<token>" }`; `namespace-tokens.ts` validates and
  matches in constant time without early exit). Namespace and JWT hosts may
  only use `<namespace>.<slug>` sessions (dot route); the Worker derives the
  namespace from the verified credential only and injects
  `x-tokimeki-namespace` (`*` for the fallback root). Invalid/duplicate/short/
  oversized maps fail closed; unset keeps the fallback-only behavior.
  `TOKIMEKI_JWT_ALLOW_HTTP=1` is a **test-only** loopback escape hatch for
  `http://localhost` JWKS URLs (cross-repo e2e); never set it in production.
- Session JWT (v1.2-A): when JWT mode is not disabled, a three-segment
  `x-tokimeki-session` is verified by `verifySessionJwt` (`token_use=session`,
  space-separated `attach`/`listen` scope, no `host`, `session` claim equals
  the path, namespace prefix). The Worker injects
  `x-tokimeki-session-claim`/`-scope`; `session-do.ts` re-checks
  session/namespace/scope and skips `host_token_hash`, but only for
  namespace-scoped rows (legacy `namespace_id=NULL` rejects Session JWTs).
  A Session JWT is never a host credential. With JWT disabled the value stays
  an opaque token.
- Session passcode (v1.2-D): host `hello.passcode` carries a PBKDF2-SHA256
  verifier (`{v:1,kdf,salt,iterations,hash}`); `session_passcode` stores it on
  the first host hello. Viewers/listeners submit `x-tokimeki-passcode`.
  Error codes
  `passcode_required`/`passcode_invalid`/`passcode_locked`/`passcode_mismatch`;
  `welcome.capabilities.sessionSecurity.passcode=1` advertises support and the
  CLI fails closed if a verifier was sent without it.
- v1.7 rate limiting/lockout: the Worker `GET /ws/*` path calls the optional
  `TOKIMEKI_WS_IP_LIMIT` `[[ratelimits]]` binding with `{key:
  cf-connecting-ip}` after host/JWT/role checks and before the DO; over-limit
  is 429 + `Retry-After: 60`; missing IP/binding/exception fails open with
  `ws_rate_limit_*` logs; `x-tokimeki-client-ip` is stripped/re-injected and
  the DO stores only `sha256(ip)`. Opaque viewer/listener token failures are
  counted per IP+session in `session_auth_failures` (10/60s -> 60s lock;
  success clears); nonexistent session, wrong token and lock return the same
  `unauthorized` message/4001 (no existence oracle; no schema for nonexistent
  sessions). Passcode uses a per-IP 5/60s -> 60s primary lock plus a
  per-session 50/60s -> 60s backstop (both `passcode_locked`).
- `session-do.ts`: one DO per session (`idFromName(sessionId)`); roles
  host/viewer/observer/agent/listener; viewer `INPUT`/`RESYNC_REQ` to host; host
  `OUTPUT` broadcast; `SNAPSHOT_TO` targeted; `signal` only host↔viewer;
  reserved `TUNNEL` returns `not_implemented`; lazy schema only on
  authenticated host hello.
- `session_meta.namespace_id` is additive (idempotent `ALTER TABLE ... ADD
  COLUMN` in `ensureRelaySchema`, plus a legacy SELECT fallback). Hosts write
  it on create (root derives it from a dotted session id), namespace hosts
  must match it, and `NULL` legacy rows stay root/master-only. viewers and
  listeners get a defensive session-prefix check. `welcome` has no namespace
  field (the session id carries it).
- Listeners are read-only snapshot-only clients: `X-Tokimeki-Listener: 1` at
  the Worker selects the role (master token still wins as host), they are
  capped by `TOKIMEKI_MAX_LISTENERS` (default 8) on top of `maxClients`, receive
  relay `SNAPSHOT_TO` only, and are excluded from `OUTPUT`, ACK/unacked bytes,
  pause/resume, slow-consumer, resize, and P2P. INPUT/resize/resync/ack/signal/
  transport/ice-refresh from a listener returns `invalid_role`. Listeners never
  receive TURN credentials: their `welcome` is STUN-only (`iceProvider:"stun"`,
  `iceExpiresAt: null`).
- Flow control: ACK-driven `unackedBytes` high water 1 MiB, low water 256 KiB,
  hard limit 8 MiB, ACK ring 256; `pause`/`resume` control messages; slow
  consumers close with code 4000. Listeners never enter this accounting.
  Resize is throttled (250 ms trailing) and resync is throttled (500 ms).
- Session limits: `TOKIMEKI_SESSION_MAX_TTL_SECONDS` (default 86400, `0` off)
  is an absolute lifetime from creation that a host reconnect cannot extend;
  `TOKIMEKI_SESSION_IDLE_TTL_SECONDS`, `TOKIMEKI_SESSION_MAX_BYTES`, and
  `TOKIMEKI_SESSION_MAX_MESSAGES_PER_SECOND` default 0 (off). TTL expiry closes
  with `host_exited`/4004, quota breaches with `session_full`/4002 — no new
  error codes, and the shared PTY is never paused. Byte accounting covers
  relay-delivered `OUTPUT`/`SNAPSHOT_TO`/`INPUT` frames only (once per frame)
  and is approximate (1 MiB flush window); P2P/TUN bytes are not counted.
- Snapshots: host sends `SNAPSHOT_TO` at `seq=N`, then resumes `>N`; viewers
  clear and apply the snapshot; P2P switch snapshots also use relay
  `SNAPSHOT_TO` in v1.
- SQLite schema in `storage.ts`; migrations in the Wrangler config
  (`new_sqlite_classes`). TURN cache is provider-keyed with expiry.
- Static assets (v1.4): both Wrangler configs declare
  `assets.directory` pointing at `packages/onboarding-site/dist` with
  `not_found_handling: "none"`. Existing assets are served first; unmatched
  paths (`/ws/*`, `/healthz`, `/auth/*`) reach the Worker. `npm run build:site`
  must run before deploy/dry-run and in CI. No SPA fallback or `_redirects`.
- TURN: `TOKIMEKI_TURN_PROVIDER=auto|coturn|cloudflare|none`; coturn REST
  (HMAC) preferred, then static TURN, then Cloudflare Realtime TURN, then
  STUN-only. The CLI (libjuice) uses TURN UDP; include a
  `turn:...?transport=udp` URL. Credential TTL defaults to 900s (15 min);
  `TOKIMEKI_COTURN_TTL_SECONDS` / `TOKIMEKI_TURN_TTL_SECONDS` override it and
  Cloudflare still clamps to 172800s.

## CLI notes

- `cli.ts` wires `claude`, `pi`, `run -- <cmd>`, `host` (first-argument
  dispatcher: no args = claude, unknown/`--` = run), the 14-application ACP
  allow-list plus aliases (`acp list [--detect]`; `cursor-agent`,
  `qodercn`/`qoderclicn`, and `cbc` dispatch too), `login` (host token only; whoami +
  credentials/relay.json), `relay list|current|use|refresh|remove|import|purge`,
  `attach` (`--listen`; optional share URL/`TOKIMEKI_ATTACH_URL`), `doctor`,
  and `history`/`config purge`; top-level
  `--interactive`/`--daemon`/`--config`/`--passcode` flags are consumed before
  the command. Runtime config comes from env (`.env.example` is the reference)
  merged with `--config`/`TOKIMEKI_CONFIG_FILE` > `TOKIMEKI_CONFIG` >
  `~/.tokimeki/credentials` (selected by `TOKIMEKI_CREDENTIAL`/`relay.json`) >
  `config.json` > defaults (`config-file.ts`, `config-v1/`; host credentials
  are selected per source layer).
- Anonymous-first host: interactive `tokimeki claude`/`host` with no credential
  and the default hosted relay confirms a default-yes anonymous TokiAPI session
  and calls `anon-host`. Daemon mode never offers it. `--passcode <value>`
  (host+attach) is an explicit argv exception; prefer `TOKIMEKI_PASSCODE`.
  Interactive TTY hosts share by default: after onboarding, `share-output.ts`
  prints the share web URL, attach page URL, and terminal QR on stderr, then
  waits for Enter. TokiAPI-backed credentials call
  `POST /api/tokimeki/host/invite` in `cli.ts`; static/self-hosted credentials
  print the relay onboarding-site URL. There is no `--qr`/`--show-qr` or
  `TOKIMEKI_QR`. Daemon/non-TTY creates no invite and prints no share
  artifacts; no stdout/event/file share channel. `login` never writes a
  session token. Daemon mode emits `tokimeki-event: ` JSON on stderr
  (ready/status/error/report); stdout stays terminal bytes or the doctor
  report. See `cli-mode.ts`, `events.ts`, `doctor-gate.ts`, `share-output.ts`,
  and `onboarding/`. Host auth accepts `TOKIMEKI_TOKEN` (opaque Host JWT
  or namespace token; requires `TOKIMEKI_NAMESPACE`, auto-prefixes
  `<namespace>.` sessions and rejects an explicit `TOKIMEKI_SESSION` without
  it) or `TOKIMEKI_MASTER_TOKEN` (single-owner fallback). `TOKIMEKI_TOKEN`
  wins with a warning when both are set; the retired
  `TOKIMEKI_NAMESPACE_TOKEN` is a hard ConfigError (exit 2). The CLI always
  sends `X-Tokimeki-Token` (never `Authorization`) via
  `buildHostAuthHeaders`.
- Config v1 (`config-v1/`): `credentials` is one tab-separated
  `namespace<TAB>token<TAB>relayUrl[<TAB>alias]` line per relay (0600,
  authoritative); `relay.json` holds `version: 1`, `active`, and non-secret
  metadata only. Missing/corrupt relay.json is recoverable; malformed
  credentials and unmatched active/selectors are hard errors. Legacy
  config.json host keys migrate on the first mutating write. Portable
  envelopes are version 1 only; `v`/`version: 2` are rejected.
- `host/`: node-pty, Windows ConPTY, headless xterm mirror, mode tracker,
  resize policy (`latest|min|pinned`), snapshot/flow-control, P2P setup, the
  F12 connection menu, and a separate periodic listener snapshot timer
  (`TOKIMEKI_LISTENER_SNAPSHOT_MS`, default 1000 ms) that never pauses the PTY.
- `terminal/viewport/`: rectangular fixed-grid viewport above the status bar
  (no corner/L-shaped log area), F12 connection menu, in-banner paged debug log
  page (`d`, PgUp/PgDn), in-banner share QR/URL page (`q`, only when a TokiAPI
  `ShareArtifact` exists; host-session builds it via
  `host/share-output.ts#formatSharePageLines`), and the F12 key router
  (`menu.ts`, `log-ring.ts`). F11 is ordinary input while the banner is closed
  and is consumed while the menu/log/share/size page is open.
  `TOKIMEKI_LOG_VIEW_ROWS` replaces the deprecated `TOKIMEKI_LOG_PANEL_ROWS`
  as the ring/page capacity.
- Persistence exception: `persist.ts` may write config/history only on an
  explicit wizard/menu save; `config-v1/store.ts` may write credentials/
  relay.json only from `login`, `relay`, or an explicit wizard save. Writer
  whitelist, 0600/atomic/no-follow, per-file locks, a cross-file config-v1
  lock, JWT session-token rejection, and partial `--config` relay/credential
  binding are enforced there. Read paths never create files; config-file
  reading stays read-only.
- `attach/`: raw terminal, alternate screen, snapshot apply, seq reducer,
  reconnect/resync, terminal restore; listener mode sends no input/resize/ACK/
  resync/P2P and Ctrl-C exits only the local listener. `TOKIMEKI_SESSION_TOKEN`
  may be an opaque token or a TokiAPI Session JWT (opaque to the CLI);
  `TOKIMEKI_PASSCODE` adds `X-Tokimeki-Passcode` and is scrubbed from the PTY
  environment/logs.
- `transport/`: relay client, P2P peer (node-datachannel), fragmentation,
  ICE config/refresh, P2P retry policy, route selector, ICE/TURN config, signal
  limits. v1.7: six consecutive HTTP 429 upgrade rejections are fatal
  (`session_full`, exit 1); successful upgrades/non-429 responses reset the
  count and 503 keeps retrying.
- `transport/tunnel/`: v1.1 F1/F1.1 TUN profile — HKDF direction keys +
  AES-256-GCM records (`crypto.ts`), selective-repeat ARQ (`arq.ts`), XOR
  parity (`fec.ts`), capability/offer negotiation (`capability.ts`), and the
  P2P endpoint (`tunnel-transport.ts`). It is opt-in (`TOKIMEKI_TUNNEL=auto`),
  P2P-only, and falls back to the relay; the relay still rejects `TUNNEL` with
  `not_implemented`. `TOKIMEKI_TUNNEL_FEC=xor` advertises and negotiates
  `fec:["none","xor"]` for single-loss parity; default `off` keeps F1 behavior.
- Exit codes: `0` success, `1` runtime/connection (including a failed
  `doctor` check and Commander usage errors), `2` invalid `TOKIMEKI_*`
  configuration at host/attach startup.
- Persistence (0.1.13): host identity lives in `~/.tokimeki/credentials`;
  `~/.tokimeki/relay.json` holds only `version: 1`, `active`, and non-secret
  metadata; `config.json` keeps relay/session/preferences; `history.json`
  holds ≤20 connections without host tokens or hosted Session JWTs. All are
  0600/atomic/no-follow with per-file locks, and reads never create files.
  `--config` envelopes are read-only and host-only; a file that sets relayUrl
  without a same-layer credential is rejected.
- Logs go to stderr and are redacted; stdout carries terminal bytes only.

## Development

```bash
npm install
npm run build
npm run typecheck
npm run lint
npm test              # protocol + cli
npm run test:relay    # Worker/DO vitest-pool-workers
npm run test:all
npm run dev:relay     # local relay, packages/relay/wrangler.jsonc
```

Live e2e: `scripts/e2e/live-e2e.mjs` (needs a running relay + tokens from
env); self-contained v1.4 onboarding e2e:
`npm run e2e:v1.4` (builds CLI+site, starts `wrangler dev` and a mock TokiAPI). Performance: `scripts/perf/README.md`; cross-NAT harnesses under
`scripts/perf/remote/`.

## Deployment configs

- `wrangler.jsonc` (repo root): open-source Deploy Button / workers.dev
  contract (`main: packages/relay/src/index.ts`, DO binding, `v1` migration,
  safe default vars).
- `packages/relay/wrangler.jsonc`: production/test config (custom domain
  `relay.tokiapi.app`, production coturn URLs/Key ID).
- `npm run deploy` uses the root config; `npm run deploy:prod` uses the relay
  config. Keep shared fields in sync.
- Worker secrets: `TOKIMEKI_MASTER_TOKEN` (single-owner fallback; disabled once
  namespace tokens are active), optional `TOKIMEKI_NAMESPACE_TOKENS` (static
  namespace host tokens, JSON object), optional `TOKIMEKI_JWT_JWKS_URL` /
  `TOKIMEKI_JWT_ISSUER` (TokiAPI Host JWT verification; unset = JWT disabled),
  `TOKIMEKI_COTURN_SECRET`, `TOKIMEKI_TURN_API_TOKEN`,
  `TOKIMEKI_TURN_CREDENTIAL`. `.dev.vars.example` is the Deploy Button
  template; never commit real values.

## Security rules

- Never log tokens, auth headers, `Authorization` values, JWKS content, TURN
  credentials, signal payloads, or terminal content.
- Tokens travel in headers/stdin/0600 env files, never in argv, query strings,
  README examples, or committed files. The single documented exception is the
  user-selected `--passcode <value>` CLI convenience flag (passcodes only, not
  tokens); it is argv-visible, redacted from logs/events, never persisted, and
  docs/help recommend `TOKIMEKI_PASSCODE`.
- Default TTY share output (web URL, attach page URL, terminal QR) intentionally
  displays a capability secret on stderr; it never writes stdout, daemon
  events, or files. It requires an interactive TTY; daemon/non-TTY creates no
  TokiAPI invite and prints nothing. `shareProvider=none` never contacts
  TokiAPI. Never put an invite code in a server path, query, log, or event.
- The relay can see terminal bytes by design; P2P/TURN change the transport,
  not the trust model. Do not describe the relay as end-to-end encrypted.
  TUN's default `session-token` keyMode is derivable by the relay; only
  `TOKIMEKI_TUNNEL_SECRET` (`shared-secret`) may be called relay-blind.
- `TOKIMEKI_TUNNEL_SECRET` is scrubbed from the hosted PTY environment and
  redacted from logs; never log tunnel keys, nonces, ciphertext, or plaintext.
- Production deploy/provider/secret changes need explicit user approval.
- Scan changes for master/session/TURN secrets before committing.

## Known limitations (0.1.16)

- The config-v1/`relay`/default-share surface is unit-tested, and the TokiAPI
  Host JWT share API (`POST /api/tokimeki/host/invite`) and attach-page QR were
  deployed and verified with `0.1.12` (2026-12-03).
  Interactive QR output requires a real TTY. Daemon/non-TTY hosts create no
  invite and do not print a generated session token; provide
  `TOKIMEKI_SESSION_TOKEN` explicitly for headless attach. `tmux attach` is a
  local-pane view only, not a remote viewer; tmux is not assumed on Windows.
  `--passcode` is argv-visible by design; docs recommend `TOKIMEKI_PASSCODE`.
- TokiAPI credential-line display/copy/download and the config-file mode are
  both available. The credential line contains a Host JWT; treat the downloaded
  `.txt` like the JSON config file.
- 0.1.13 ACP expansion and F12 share page: the 14-application catalog, aliases,
  fixed-window dispatch, share-page layout, narrow/short degradation, and
  no-artifact menu regression are unit-tested. A real-TTY QR scan and
  individual Kimi/Qoder/CodeBuddy/ZCode/omp TUI interactions remain manual
  acceptance, not exhaustive vendor validation.

- Strict NAT↔NAT (including P2P attempts and relay fallback) and real Claude/pi
  TUI interaction were manually confirmed at the e2e layer on 2026-11-16; this
  is not long-run/production, direct-path success-rate, or exhaustive
  interaction acceptance. Production edge hibernation/TTL long-run remains
  environment-dependent.
- v1.1 F0 adds capability-gated `FRAGMENT 0x08` DataChannel fragmentation,
  P2P direct snapshots, automatic ICE refresh, and one provider retry. v1.1 F2
  adds the read-only snapshot-only `listener` role. v1.1 F1 adds the opt-in
  P2P-only TUN profile (AEAD + selective-repeat ARQ); F1.1 adds opt-in XOR
  parity (`TOKIMEKI_TUNNEL_FEC=xor`, capability `fec:["none","xor"]`) for
  exactly-one-record recovery, with multi-loss/lost-parity still on ARQ. Local
  tunnel e2e passes for session-token and shared-secret key modes; cross-machine
  tunnel e2e, forced loss/reorder injection (including FEC recovery), and
  secret-mismatch fallback remain to be run. The host/attach tunnel switch has
  no pure unit test (live e2e covers it). There is still no listener
  incremental/safe-boundary output.
- Cross-NAT WAN flow-control pause/resume was not observed in the 2026-11-14
  tests (delivery worked); link-quality work beyond the F1/F1.1 tunnel
  (fragmentation-independent ARQ tuning, Reed-Solomon/multi-loss FEC) is future.
  A v2.0 lossy-network A/B validation (SCTP reliable vs TUN SR-ARQ/FEC) is
  planned; see `docs/roadmap.md` and `docs/tunnel-reliability.md`.
- v1.5 (0.1.6): the skill lives in `skills/tokimeki/` (prompt-only, no
  hooks/scripts/MCP/postinstall) and is installed from git with
  `npx skills add limccn/tokimeki --skill tokimeki` (project scope; `-g`
  global); there is no registry short name. `docs/agent-install.md` carries
  the install prompt. The dsh plugin is a separate repository/bundle; dsh has
  no official marketplace, and `marketplace.json` is not dsh metadata.
  skills.sh indexing is a best-effort follow-up. The 0.1.6 CLI code is
  unchanged from 0.1.5.
- v1.4 (0.1.5) local verification: 601 unit tests (5 skipped), relay suites
  (155+15+23+8+12), `npm run build:site`, both Wrangler dry-runs, basic and
  `E2E_WINDOW=1` live e2e against `wrangler dev`, and the self-contained
  `scripts/e2e/v1.4-onboarding-e2e.mjs` (v2 config-file host, daemon events,
  passcode enforcement, share-URL attach, static assets, no persistence).
  Fixed-window live resize shipped in v1.8/0.1.9 with the additive
  `display-size`/`display.resize` contract; the F12 update added relay-side
  eviction (4000 `display_size`) for undeclared clients instead of blocking the
  resize. Non-fixed `latest`/`min`/`pinned` hosts support the resize editor
  too. The TokiAPI
  anonymous path was not re-run against production in this round (the user
  confirmed functional coverage on 2026-11-23); the local e2e uses a mock
  provider.
- v1.2 Session JWT (A) and optional passcode (D) are covered by relay
  unit/Worker tests. A local cross-repo e2e (TokiAPI invite → Host JWT CLI host
  → Session JWT CLI viewer → TokiAPI WS proxy web viewer with TURN stripped)
  passes against local `wrangler dev` servers; a second passcode-specific e2e
  (`scripts/e2e/v1.2-passcode-e2e.mjs`) covers host verifier, CLI viewer
  passcode success/failure, and the Web proxy first-frame passcode gate.
  Session JWTs have no revocation
  list (short TTL); passcode lockout is per IP (5/60s → 60s lock) with a
  per-session high-threshold backstop (50/60s → 60s lock, 0.1.8+). The web
  viewer itself lives in the
  TokiAPI repo; tokimeki provides `docs/web-viewer.md` and the e2e harness.

## Documentation

- User docs: `README.md`, `docs/cli.md`, `docs/deploy-cloudflare.md`,
  `docs/onboarding-site.md`, `docs/agent-install.md`.
- Config v1 contract (files, precedence, missing-file matrix, relay commands,
  envelopes, share artifacts): `docs/config-v1.md`.
- Wire protocol: `docs/protocol.md`.
- TUN reliability trade-off (SR-ARQ vs SCTP; v2.0 A/B plan):
  `docs/tunnel-reliability.md`.
- Transport threat model and TCP/TLS 443 research (P0/P1 only; P2 postponed):
  `docs/censorship-resistance.md`.
- Production deployment: `docs/deployment.md`.
- Agent skill: `skills/tokimeki/SKILL.md`; independent dsh plugin:
  `https://github.com/limccn/tokimeki-dsh` (`@limccn/tokimeki-dsh`).
- Release: `docs/release.md`.
- Performance: `docs/perf/`.
- Coding conventions: `.trellis/spec/` (local-only).
- Trellis workflow: `AGENTS.md` / `.trellis/workflow.md`.
