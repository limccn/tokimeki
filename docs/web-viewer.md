# Web viewer contract (v1.2-C + workspace & spawn-shell)

TokiAPI owns the browser workspace (`/tokimeki`) and standalone viewer
(`/#t-<code>`, xterm.js, WS proxy); tokimeki owns the relay side and publishes
the wire contract + test vectors here. No `web-client` package exists.

## 1. Flow

```text
Browser  --POST /api/tokimeki/attach {code}-->  TokiAPI
         <-- 200 { session, mode, passcodeRequired, expiresAt }
         <-- Set-Cookie: tokimeki_attach=<ticket>; HttpOnly; 60s; Path=/api/tokimeki/ws
Browser  --GET /api/tokimeki/ws (cookie + Origin)--> TokiAPI proxy
         TokiAPI signs a Web Session JWT (300s, scope "attach web" | "listen web")
         --wss://relay/ws/<session>  X-Tokimeki-Session: <JWT>-->
Relay    verifies the Session JWT (token_use=session, session claim == path,
         namespace prefix, attach/listen scope) and skips the opaque hash check.
```

The browser never sees a Host JWT or a Session JWT. Every reconnect must first
`POST /api/tokimeki/attach` again: tickets are single-use and the cookie
expires after 60 s. A 410 means the link is invalid/expired/revoked; stop
reconnecting.

The ticket cookie is origin-wide (`Path=/api/tokimeki/ws`). Inside the
`/tokimeki` multi-session workspace, TokiAPI serializes concurrent
`POST /api/tokimeki/attach` → WebSocket handshakes through a FIFO attach lock
so up to 4 concurrent panes (including mixed personal + Anonymous sessions)
never clobber each other's pending ticket. Opening two separate standalone
`/#t-<code>` tabs simultaneously can still race on the origin-wide cookie;
standalone viewers provide an **Open in Workspace** button that hands off via
fragment-only `/tokimeki#import=<code>` (keeping invite codes out of URL
queries and server logs).

## 2. Proxy frame policy

- **Binary terminal frames**: pass through unchanged (INPUT/OUTPUT/SNAPSHOT_TO
  etc.). Do not parse or log payloads.
- **Text control frames**: parse JSON; for `welcome` remove `iceServers`,
  `iceProvider`, and `iceExpiresAt`; drop `ice` messages. The browser is
  relay-only and must never receive TURN credentials.
- Strip all client `x-tokimeki-*` headers, then set only the trusted
  `X-Tokimeki-Session` (and `X-Tokimeki-Listener: 1` for listeners). Never
  inject `X-Tokimeki-Token`/`Authorization` (host credentials).
- Origin must exactly equal the proxy request origin. Map upstream 401→401,
  503→503, other→502.

## 3. Passcode (v1.2-D)

If the invite has `passcodeRequired`, the browser sends
`{"v":1,"type":"passcode","value":"..."}` as its **first** WS text message.
The proxy consumes that frame (never forwards it), opens the upstream
connection with `X-Tokimeki-Passcode`, then forwards subsequent frames. A
missing/incorrect passcode yields `passcode_required`/`passcode_invalid`/
`passcode_locked` and a 4001 close.

## 4. Viewer state machine

1. `onopen` → send `passcode` (if required), then `hello`:
   `{v:1,type:"hello",role:"viewer"|"listener",session,clientId,protocolVersion:1,
   client:{name:"tokiapi-web",version:"1",kind:"web"},
   capabilities:{display:{modes:["viewport"]},transports:{modes:["relay"]}}}`.
   Listeners add `{listener:{modes:["snapshot-only"]}}` and omit `cols/rows`.
2. `welcome` → show host state.
3. Binary `OUTPUT` → write only `seq > lastSeq`; ACK every 100 ms / 64 KiB
   with `{v:1,type:"ack",seq:String(seq)}`.
4. Binary `SNAPSHOT_TO` → only when `targetId === clientId` and `seq >=
   lastSeq`; reset the terminal, write, then ACK.
5. `host-exited` / `error{code:"host_exited"}` → show exit state, stop
   reconnecting. `slow_consumer` (including a 4000 `display_size` grid-change
   eviction) → re-attach and reconnect.
6. Input: `term.onData` → binary `INPUT` frame. Listeners never send input,
   resize, or ACK.
7. Resize: FitAddon + ResizeObserver, 250 ms debounce → `resize` control
   message.
8. Reconnect: exponential backoff 1/2/4…15 s, max 5; **re-attach before every
   new WebSocket**; attach 410 → invalid-link.

## 5. Fixed-grid live resize compatibility (v1.8)

Tokimeki 0.1.9 adds an additive host-only `display-size` control message and a
`display.resize` capability. The relay only forwards `display-size` to
viewers/listeners that advertised `capabilities.display.resize = 1`, and it
stores the new size in the host's `welcome.clients[]` entry so late joiners read
the current grid.

- The host no longer blocks its F12 live resize while an undeclared client is
  connected. A web viewer/listener that does **not** advertise
  `display.resize` is treated as a legacy client: after the relay stores the
  new grid and forwards `display-size` to supporting clients, it sends
  `error{code:"slow_consumer"}` and closes the connection with code `4000`
  (reason `display_size`). The page must re-attach, then render the grid from
  the new `welcome.clients[].capabilities.display.fixed`.
- `slow_consumer` (4000) is already the reconnect close code in §4.5, so no new
  close code is involved. Every reconnect must `POST /api/tokimeki/attach`
  again for a fresh ticket before opening the WebSocket. Reset the “max 5
  reconnects” counter after a successful `welcome`, otherwise consecutive host
  resizes can exhaust it; `4004 host_exited` and attach 410 still stop
  reconnecting. Web listeners receive the same 4000 and follow the same
  re-attach path instead of staying on the old grid.
- Eviction is tied to an actual grid change: a host reconnect that resends the
  same size retires nobody, while a restarted host with a new fixed size does
  retire undeclared clients. The host/observer/agent roles are never closed.
- The proxy already passes unknown text control frames through unchanged, so
  `display-size` reaches the browser once the browser opts in; the proxy must
  not strip or rewrite it.
- **TokiAPI support (shipped 2026-11-30, prod `bef84690`)**: TokiAPI web
  viewers and listeners now advertise
  `display: { modes: ["viewport"], resize: 1 }` in `hello`, handle
  `display-size` live by resizing the xterm.js/FitAddon logical grid and
  gating incremental `OUTPUT` until the matching `SNAPSHOT_TO` (with viewer
  resync fallback), and reconnect on `4000` when needed. Listeners remain
  read-only and wait for periodic snapshots.

No relay or tokimeki CLI change is needed for a future TokiAPI opt-in.

## 6. Remote shell spawn (`spawn-shell` v1.2, Tokimeki 0.1.14+)

When a root host starts with `--allow-spawn` / `TOKIMEKI_ALLOW_SPAWN=1` and a
bound `tokiapiOrigin`, the relay echoes its `capabilities.spawn` object
(`{ version: 1, enabled: true, maxChildren, shells, cwdModes }`) inside
`welcome.clients[]` and `presence.clients[]`.

- The proxy passes `spawn-shell` and `spawn-shell-result` control frames
  through unchanged (never broadcasting them).
- The browser viewer sends `{ v: 1, type: "spawn-shell", requestId, shell, cwd, label? }`.
  The relay overwrites `from` with the viewer's `clientId`, throttles to 1 per
  2 s per viewer, and forwards to the host.
- The host spawns a headless child `HostSession` (inheriting any parent
  passcode, with `allowSpawn: false`), creates a TokiAPI invite via
  `POST /api/tokimeki/host/invite`, and replies with unicast
  `spawn-shell-result` (`{ ok: true, session, code, webUrl, mode, passcodeRequired, expiresAt }`).
- In `/tokimeki`, the workspace mounts the child card under the same parent
  workspace, auto-expands the split layout if needed, copies the parent's
  tab-scoped `sessionStorage` passcode when `passcodeRequired: true`, and
  connects through the serialized attach lock.

## 7. Cross-repo e2e

`scripts/e2e/v1.2-cross-repo.mjs` (tokimeki) drives the whole chain against
local servers:

```bash
# TokiAPI (repo root, after build + local migrations)
npx wrangler dev --port 5173 \
  --var TOKIMEKI_JWT_PRIVATE_JWK:<es256-private-jwk-json> \
  --var TOKIMEKI_RELAY_URL:ws://localhost:8788

# relay
cd packages/relay
npx wrangler dev --port 8788 \
  --var TOKIMEKI_JWT_JWKS_URL:http://localhost:5173/api/tokimeki/jwks.json \
  --var TOKIMEKI_JWT_ISSUER:http://localhost:5173 \
  --var TOKIMEKI_JWT_ALLOW_HTTP:1

# tokimeki repo
npm run build
TOKIAPI_BASE_URL=http://localhost:5173 \
TOKIMEKI_RELAY_URL=ws://localhost:8788 \
node scripts/e2e/v1.2-cross-repo.mjs
```

The harness asserts: anonymous host JWT admission, CLI viewer via a Session
JWT from `attach/cli`, web viewer through the proxy, no TURN fields in
`welcome`, and INPUT from the web viewer reaching the host and both viewers.

### Passcode e2e

`scripts/e2e/v1.2-passcode-e2e.mjs` covers v1.2-D end-to-end. It inserts a
`passcodeRequired` invite directly into the local TokiAPI D1 (no login
needed), mints a Host JWT with the same local signing key, and requires
`TOKIMEKI_JWT_PRIVATE_JWK` plus the two servers above:

```bash
TOKIMEKI_JWT_PRIVATE_JWK="$(cat /tmp/tokiapi-e2e-jwk.json)" \
TOKIAPI_BASE_URL=http://localhost:5173 \
TOKIMEKI_RELAY_URL=ws://localhost:8788 \
TOKIAPI_REPO=/path/to/cf-ai-gateway \
node scripts/e2e/v1.2-passcode-e2e.mjs
```

It asserts: host verifier accepted, CLI viewer with the correct passcode
attaches, CLI viewer without a passcode is rejected (`passcode_required`),
web viewer sends the passcode first and renders output, and a wrong passcode
is rejected (`passcode_invalid`). The proxy must keep queueing viewer frames
between the passcode frame and the upstream handshake — `hello` is commonly
sent immediately after the passcode and must not be dropped.
