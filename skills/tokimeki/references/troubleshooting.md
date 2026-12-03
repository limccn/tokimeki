# tokimeki troubleshooting

| Symptom / error | Meaning | Action |
|---|---|---|
| `tokimeki login` says it requires `TOKIMEKI_TOKEN` | `TOKIMEKI_MASTER_TOKEN` is single-owner only | Put a Host JWT or namespace token in `TOKIMEKI_TOKEN` (or the hidden prompt); keep master in env |
| `tokimeki login` 401/404 | Token invalid for the relay/auth mode | Re-issue the host token; do not paste it into chat |
| `tokimeki login` 503 `jwks_unavailable` | Relay cannot fetch JWKS | Retry later |
| Interactive host with no credential offers an anonymous session | Anonymous-first zero-config path | Accept (default Yes) or decline and use `tokimeki login`/env |
| Anonymous host 429 / disabled | TokiAPI rate limit or `tokimekiEnabled=false` | Back off; self-host or use `tokimeki login`; do not loop |
| Daemon host exits 2 with no credential | Daemon forbids anonymous hosting and prompts | Set `TOKIMEKI_TOKEN` + `TOKIMEKI_NAMESPACE` (or master), or run `tokimeki login` interactively |
| Interactive host prints no share URL/QR | Daemon mode, stderr not a TTY, or no share artifact | Run interactively with a TTY; static/self-hosted credentials have no TokiAPI QR; daemon/non-TTY never shares |
| Host waits at “press Enter to start” | Default share Enter gate (0.1.12+) | Press Enter to enter the viewport; Ctrl-C/EOF aborts startup |
| `--qr` is reported as an unknown option | The flag was removed in 0.1.12 | Run the host interactively; sharing is the TTY default. On 0.1.11 the flag still exists; 0.1.10 and older do not have it |
| `relay.json` active selector missing/unmatched | Stored index points at a removed/renamed credential | Run `tokimeki relay current`/`relay use <name>` or `tokimeki login`; do not hand-edit |
| `credentials` parse error with line numbers | Duplicate alias/selector or malformed columns | Fix/remove the reported line or re-import; the CLI never picks one silently |
| `tmux attach` shows a local pane but no remote viewer | tmux is local only, not a tokimeki transport | Run `tokimeki attach` on the remote machine; tmux only keeps the host PTY alive |
| `--passcode` visible in shell history/`ps` | Explicit argv exception | Prefer `TOKIMEKI_PASSCODE`; rotate/change the passcode if exposed |
| `unknown command: host`/`login` | CLI predates this surface | Upgrade the CLI; check `tokimeki --version` / `tokimeki --help` |
| `TOKIMEKI_RELAY_URL is required` | No relay configured | Set the relay URL (do not put tokens in it) |
| `TOKIMEKI_TOKEN or TOKIMEKI_MASTER_TOKEN is required` | No host credential | Use `TOKIMEKI_TOKEN`; master is a deprecated alias |
| `TOKIMEKI_NAMESPACE and TOKIMEKI_TOKEN must be set together` | Namespace credential pair incomplete | Set both, namespace matching the relay's token map |
| `TOKIMEKI_SESSION must start with "<namespace>."` | Namespace host with a root-scoped session | Rename to `<namespace>.<slug>` |
| `unauthorized` / HTTP 401 | Bad/expired credential, wrong namespace, or relay auth mode mismatch | `tokimeki doctor`; confirm JWKS mode or namespace token |
| `host_offline` | Host is not connected (yet) | Wait; confirm the exact session name |
| `session_full` | Client/listener limit or relay quota | Close unused viewers/listeners; retry later |
| `passcode_required` / `passcode_invalid` | Host set `TOKIMEKI_PASSCODE` | Supply the passcode through the user's environment |
| `passcode_locked` | Too many failed passcode attempts (0.1.8+: per-IP 5/60s, per-session 50/60s; 60 s lock) | Wait 60 s; do not retry in a loop |
| `rate_limited` / HTTP 429 | Relay/TokiAPI rate limit (best-effort per-IP `/ws` edge limit on 0.1.8+) | Back off; do not loop. `Retry-After` is shown |
| Six consecutive 429 upgrade rejections | CLI bounded 429 policy exhausted | Fatal `session_full` (exit 1); wait and restart |
| `jwks_unavailable` / HTTP 503 | Relay cannot fetch JWKS or anonymous service unconfigured | Retry later; self-host or use namespace tokens |
| `config file ... must be 0600` | Secret-bearing config is group/other-readable | `chmod 600 <path>` and retry |
| `--config sets TOKIMEKI_RELAY_URL without a host credential` | Partial config file could leak another layer's token | Put `token` in the same file and use that relay, or set both relay and credential in explicit env |
| `the share URL fragment must be #t-<code>` | Not a TokiAPI invite URL | Copy the full `https://.../#t-...` URL |
| `the Session JWT is short-lived...` | Hosted invite exchange succeeded | Attach now; re-exchange the invite after expiry |
| `node-pty` probe failed | PTY unavailable | Install a supported Node/native build; on Windows run in Windows Terminal |
| Fixed window does not resize | 0.1.9+ supports live fixed-grid resize when the relay advertises `display.resize`; 0.1.8 and earlier require choosing the size before viewers attach; non-fixed hosts always use the F12 menu | Upgrade/redeploy the relay and CLI, then use the host F12 size editor |
| Viewer/listener closes 4000 `slow_consumer` after a fixed resize | The client did not advertise `display.resize = 1` (legacy CLI or non-opted-in web viewer) | Upgrade/restart the client; it re-attaches on the new grid |
| F12 “Debug log” missing / `d` does nothing | Requires `TOKIMEKI_LOG_LEVEL=debug` and `TOKIMEKI_LOG_VIEW_ROWS>0` on 0.1.10+ | Set both, then reopen F12 |
| Saved credential warning says expired | `expiresAt` in relay.json/history has passed; the index is display-only | The relay is the authority; try hosting, or refresh/login. `config purge --yes` also deletes all stored credentials |
| Terminal drawing corrupts while attaching | Logs/traces on stdout | Keep diagnostics on stderr; do not merge streams |
| `TUN` not active | P2P/tunnel negotiation failed or capability mismatch | Check `TOKIMEKI_TUNNEL=auto` on both sides and P2P reachability; relay fallback is expected |
| Invite/login page says unavailable | TokiAPI anonymous hosting disabled or rate-limited | Self-host a relay or retry later |

## Security reminders

- The relay sees terminal bytes; P2P/TURN change the path, not the trust model.
- TUN default keys derive from the session token (relay can derive them); only
  `TOKIMEKI_TUNNEL_SECRET` shared-secret mode is relay-blind.
- Best-effort per-IP `/ws` rate limiting and token/passcode lockouts shipped in
  0.1.8; credential revocation/rotation lists are still not shipped. Do not
  promise brute-force-proof limits.
- A share QR, share web URL, and attach page URL are capability secrets.
  `--passcode` is an explicit argv exception; prefer `TOKIMEKI_PASSCODE` and
  never print either value.
