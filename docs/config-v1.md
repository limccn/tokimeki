# Local config v1

This document freezes the local configuration contract for tokimeki 0.1.12.
It covers `~/.tokimeki/config.json`, `~/.tokimeki/credentials`,
`~/.tokimeki/relay.json`, `~/.tokimeki/history.json`, and the portable
envelopes used by `--config`/`TOKIMEKI_CONFIG`.

## 1. Common rules

- JSON files are UTF-8 objects. `version` is optional and means `1` when
  omitted. Only `1` is accepted before 1.0. `v`, `v:2`, and `version: 2` are
  rejected.
- `credentials` is a UTF-8 text file with no version line; the three-line/line
  format below is frozen for 0.1.12.
- Unknown JSON fields are ignored; writers preserve unknown top-level fields
  where practical.
- Files containing secrets must be `0600` on POSIX, regular, non-symlink, and
  atomically replaced under a file lock. Cross-file operations use
  `~/.tokimeki/.lock`.
- Errors name paths, fields, and line/column numbers; they never contain token
  values.
- Missing optional files are not errors by themselves.

## 2. `config.json`

A flat `TOKIMEKI_*` map plus optional `version`:

```json
{
  "version": 1,
  "TOKIMEKI_RELAY_URL": "wss://relay.tokiapi.app",
  "TOKIMEKI_SESSION": "yaya3.laptop",
  "TOKIMEKI_SESSION_TOKEN": "<opaque>",
  "TOKIMEKI_WINDOW_SIZE": "120x40"
}
```

| Field | Required | Notes |
|---|---|---|
| `version` | no | omitted = 1 |
| `TOKIMEKI_RELAY_URL` | attach usually | active relay |
| `TOKIMEKI_SESSION` | no | active session name |
| `TOKIMEKI_SESSION_TOKEN` | no | session secret |
| `TOKIMEKI_PASSCODE` | no | read compatibility; new CLI does not write it |
| `TOKIMEKI_ATTACH_URL` | no | read compatibility; new CLI does not write it |
| `TOKIMEKI_TOKEN` | no | legacy host credential fallback only |
| `TOKIMEKI_NAMESPACE` | no | legacy host namespace / selector hint |
| `TOKIMEKI_MASTER_TOKEN` | no | legacy read-only; never written |
| other `TOKIMEKI_*` | no | existing preferences/tuning |

Invariants:

- A non-empty namespace plus a session that does not start with
  `<namespace>.` drops session, sessionToken, passcode, and attach URL.
- A relay change drops the old relay's session/passcode/tunnel/attach fields.
- `TOKIMEKI_TOKEN` without `TOKIMEKI_NAMESPACE` is not a usable host identity.
- New writers never persist host tokens here.

## 3. `credentials`

Default path: `~/.tokimeki/credentials`. One line per credential,
tab-separated; blank lines and `#` comments are allowed:

```text
# namespace<TAB>token<TAB>relayUrl<TAB>alias
yaya3	<host-jwt>	wss://relay.tokiapi.app	default
vgym	<anon-host-jwt>	wss://relay.tokiapi.app	anon
```

- Columns: `namespace`, `token`, `relayUrl`, optional `alias`.
- 3 columns (no alias) or 4 columns; only Tab is a separator.
- namespace: `^[a-z0-9][a-z0-9_-]{0,31}$`.
- token: 1..8192 characters, no whitespace or control characters.
- relayUrl: normalized `wss://` (loopback `ws://` allowed).
- alias: optional `^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`; defaults to namespace.
- Aliases and namespaces share one global selector namespace. An alias must not
  equal any alias or namespace. Duplicate `(relayUrl, namespace)` is invalid.
- No master token, session token, passcode, or invite URL.
- Max 64 KiB; `0600`; errors include line/column only.
- CLI writes atomically, preserves comments/blank lines where practical, and
  dedupes by `(relayUrl, namespace)`.
- `relay import` replaces the token of an existing `(relayUrl, namespace)` with
  a warning; alias/namespace conflicts are hard errors.

## 4. `relay.json`

```json
{
  "version": 1,
  "active": "default",
  "entries": {
    "default": {
      "namespace": "yaya3",
      "relayUrl": "wss://relay.tokiapi.app",
      "alias": "default",
      "credentialKind": "host-jwt",
      "shareProvider": "tokiapi",
      "tokiapiOrigin": "https://tokiapi.app",
      "expiresAt": "2026-12-04T...",
      "savedAt": "2026-12-03T...",
      "lastUsedAt": "2026-12-03T..."
    }
  }
}
```

- `active` is an alias if present, otherwise a namespace.
- `entries` keys are the selector at the last refresh; each entry carries
  `relayUrl+namespace` so alias renames preserve metadata.
- `shareProvider` is `"tokiapi"` only for TokiAPI-backed credentials;
  self-hosted/static credentials use `"none"`.
- No tokens. Metadata is display/doctor only; `expiresAt` never blocks a host
  attempt. The relay remains the authority for expiry/auth.
- `relay.json` missing/corrupt/invalid-version is recoverable: warn, treat it
  as absent, rebuild from `credentials`.
- `lastUsedAt` is updated only by explicit `login`/anonymous save/`relay
  use`/`import`/`refresh`; host startup never writes metadata.
- Stale entries are dropped when `credentials` changes.

## 5. `history.json`

Existing attach/session entry shape plus optional `version`:

```json
{
  "version": 1,
  "entries": [
    {
      "relayUrl": "wss://relay.tokiapi.app",
      "namespace": "yaya3",
      "session": "yaya3.laptop",
      "sessionToken": "<opaque>",
      "lastUsedAt": 1764763200000,
      "credentialKind": "opaque-session",
      "expiresAt": "2026-12-04T..."
    }
  ]
}
```

- No host tokens, passcodes, invite URLs, or Session JWTs.
- `sessionToken` is optional opaque data and is stripped by
  `tokimeki history purge --yes`.

## 6. Host resolution

Host identity precedence:

1. explicit env `TOKIMEKI_TOKEN`/`TOKIMEKI_MASTER_TOKEN`
2. `--config`/`TOKIMEKI_CONFIG_FILE` host envelope
3. `TOKIMEKI_CONFIG` host envelope
4. `TOKIMEKI_CREDENTIAL=<alias|namespace>` env selector
5. `relay.json.active`
6. one line in `credentials` (only when no active selector exists)
7. legacy `config.json` three keys
8. wizard (anonymous/self-host guidance) or daemon exit 2

Relay precedence:

1. explicit env `TOKIMEKI_RELAY_URL`
2. `--config` relay
3. `TOKIMEKI_CONFIG` relay
4. active stored credential relay (overrides `config.json` `TOKIMEKI_RELAY_URL` with a warning)
5. `config.json` relay when no active stored credential applies
6. wizard/default hosted relay

Rules:

- A credential line is only used with its own relay. Never send its token to a
  different effective relay.
- `TOKIMEKI_CREDENTIAL` or a persisted `active` that is missing/unmatched is an
  error; do not silently switch credentials.
- If `active` is absent and exactly one credential line exists, it may be used
  implicitly.

## 7. Missing/inconsistent file matrix

`C = ~/.tokimeki/credentials`, `R = ~/.tokimeki/relay.json`.

| C | R | Behavior |
|---|---|---|
| missing | missing | No stored credential; env/legacy/wizard apply; do not create files |
| missing | valid | Warn and ignore R; never synthesize a token; login/import rebuilds |
| missing/empty | corrupt/invalid | Warn and treat R as absent |
| valid | missing | One line implicit; multiple require `TOKIMEKI_CREDENTIAL`/`relay use` |
| valid | valid | Active/env selector; stale entries dropped; unmatched active exits 2 |
| valid | corrupt/invalid | Warn; treat R as absent; explicit write rebuilds |
| duplicate alias/namespace | any | Exit 2 with line numbers; never choose one |
| env selector unmatched | any | Exit 2; no fallback |

`credentials` parse errors are hard errors. `relay.json` errors are
recoverable index errors.

## 8. `tokimeki relay`

```text
tokimeki relay list
tokimeki relay current
tokimeki relay use <alias|namespace>
tokimeki relay refresh [name]
tokimeki relay remove <name>
tokimeki relay import <file>
tokimeki relay purge --yes
```

- `list/current` are read-only and never print tokens.
- `use` resolves alias first, then unique namespace; writes `relay.json.active`.
- `refresh` performs an explicit whoami; no automatic network on host startup.
- `import` merges one-line/multi-line credential fragments; `--refresh`
  performs whoami; alias/namespace conflicts error.
- `remove/purge` update `relay.json` and invalidate session-bound `config.json`
  fields when the active relay/namespace changes.
- `tokimeki login` writes a credential line and sets active.

## 9. Portable envelope v1

Host envelope: `version: 1` or omitted, `relayUrl`, `token`, `namespace`,
`session`, `sessionToken`, optional `passcode`, `windowSize`, `windowTui`,
`allowSpawn`, `maxSpawnChildren`, `tokiapiOrigin`.

Viewer envelope: `version: 1`, `relayUrl`, `session`, `sessionToken`, `window`.

- `--config`/`TOKIMEKI_CONFIG_FILE` use the host envelope.
- `TOKIMEKI_CONFIG` may be host or viewer.
- `v`, `v:2`, and `version: 2` are rejected. TokiAPI must emit v1 before the
  0.1.12 CLI ships.
- The credential text file is not a JSON envelope and has no version line.

## 10. Share artifacts

TokiAPI anon-host / Host JWT invite responses:

```json
{
  "webUrl": "https://tokiapi.app/#t-<code>",
  "attachPageUrl": "https://tokiapi.app/tokimeki/attach#t-<code>",
  "expiresAt": "2026-12-04T..."
}
```

- `webUrl` is the terminal QR payload.
- **Interactive TTY host output is the default share path.** The CLI prints
  web URL and attach page URL on stderr, renders the terminal QR, and waits for
  Enter before the viewport when a share artifact exists.
- There is no `--qr`/`--show-qr` flag and no `TOKIMEKI_QR` switch. Old
  `TOKIMEKI_QR` values are ignored (a migration warning is optional).
- Non-TTY/daemon host runs do not create a TokiAPI invite and print no QR
  pixels/share URLs.
- The attach page renders/downloads the QR client-side from the `#t-` fragment.
  No `qrDownloadUrl` or invite code in a server path.
- `shareProvider=tokiapi` is required for the TokiAPI share API. Anonymous save
  sets it; `login` sets it for the default/configured TokiAPI provider;
  imported lines default to `none` unless `tokimeki relay import --provider
  tokiAPI` is used (the CLI also accepts lowercase `tokiapi`).
- `shareProvider=none` (static/self-hosted): no TokiAPI call and no QR. In an
  interactive TTY, print the relay onboarding-site URL
  (`https://<relay-host><base-path>/`) and attach instructions using the
  session name/token; do not wait for Enter.
- Agents may generate a QR locally from `webUrl`; never upload the capability
  secret to a third-party QR service.
- Passcode is never embedded.

## 11. Migration and rollback

- Legacy `config.json` host keys continue to host. On the first write the
  token and namespace are migrated to a credential line and removed from
  `config.json`; the non-secret relay URL stays as a preference.
- No dual-write. Downgrading after migration requires re-login or manual
  restoration of the three keys.
- `relay.json` is rebuildable; `credentials` is authoritative for host secrets.
- TokiAPI version 1 envelopes are accepted by tokimeki 0.1.11, so CLI
  rollback is safe. Old downloads that used `v: 1` or `v: 2` must be
  re-downloaded for 0.1.12.

## 12. Security

- Never log tokens, passcodes, invite codes, or QR payloads.
- `credentials` is 0600; atomic rewrite leaves no secret-bearing temp files.
- `relay.json` contains no secrets but stays 0600 for consistency.
- `relay list/current/import/refresh` never print token values.
- `shareProvider=none` never contacts TokiAPI.
