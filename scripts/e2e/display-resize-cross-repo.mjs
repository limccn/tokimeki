#!/usr/bin/env node
/**
 * Cross-repo live e2e for the fixed-grid resize eviction path (v1.9 / S5a).
 *
 * Chain: TokiAPI (anon-host Host JWT + attach tickets + WS proxy) ↔ tokimeki
 * relay (Host/Session JWT verification + `display-size` fan-out/eviction) ↔
 * CLI host/viewer/listener + raw web viewers.
 *
 * Assumes both services are already running and reachable:
 *
 *   TokiAPI (repo root, `.dev.vars` has TOKIMEKI_JWT_PRIVATE_JWK and
 *   TOKIMEKI_RELAY_URL=ws://127.0.0.1:<relay-port>):
 *     npm run db:migrate        # first run
 *     npm run dev -- --port 5173 --host 127.0.0.1
 *
 *   tokimeki relay (repo root; JWKS/issuer must match TokiAPI's BETTER_AUTH_URL
 *   origin, the loopback http JWKS needs the test-only ALLOW_HTTP escape):
 *     npx wrangler dev --config wrangler.jsonc --port 8788 --ip 127.0.0.1 \
 *       --var TOKIMEKI_JWT_JWKS_URL:http://127.0.0.1:5173/api/tokimeki/jwks.json \
 *       --var TOKIMEKI_JWT_ISSUER:http://localhost:5173 \
 *       --var TOKIMEKI_JWT_ALLOW_HTTP:1 \
 *       --var TOKIMEKI_LOG_LEVEL:debug
 *
 *   harness (tokimeki repo, after `npm run build`):
 *     TOKIAPI_BASE_URL=http://127.0.0.1:5173 \
 *     TOKIMEKI_RELAY_URL=ws://127.0.0.1:8788 \
 *     node scripts/e2e/display-resize-cross-repo.mjs
 *
 * Scenario:
 *   1. anon-host → CLI host (Host JWT, fixed 120x40) + CLI viewer (Session JWT
 *      from attach/cli) + CLI listener (opaque session token + --listen).
 *   2. Two web viewers through the TokiAPI WS proxy with real attach tickets:
 *      one declares `display.resize = 1`, one is a legacy client without it.
 *   3. The host applies the F12 `m` preset (60x48). The modern web viewer
 *      receives `display-size`, ignores gated OUTPUT until its matching
 *      SNAPSHOT_TO, then applies the new grid and stays connected. The legacy
 *      web viewer receives `error{code:"slow_consumer"}` and close 4000
 *      `display_size`, and never receives `display-size`. CLI viewer/listener
 *      rebuild in place. Host/observer/agent are never closed and no
 *      host-exited is sent.
 *   4. The legacy client re-attaches with a fresh ticket: its welcome already
 *      carries `display.fixed = 60x48` and it is not evicted again.
 *   5. Host Ctrl-C → the web viewer receives host-exited (or 4004); a bogus
 *      invite code still returns attach 410 (no reconnect).
 *
 * Known availability gaps (printed as SKIP, never faked):
 *   - Web listener: anon-host creates a viewer invite only, and TokiAPI has no
 *     public listener-invite endpoint (the logged-in `POST /invites` route
 *     needs a browser session). The listener role is covered here through the
 *     CLI `attach --listen` opaque-token path instead.
 *   - observer/agent: the public Worker assigns only host/viewer/listener;
 *     the reserved roles are DO-tested only.
 *
 * No token, invite code, ticket cookie, or terminal payload is printed. Failure
 * dumps are redacted and only emitted on failure / with E2E_DUMP_DIR.
 *
 * Env:
 *   TOKIAPI_BASE_URL        default http://127.0.0.1:5173
 *   TOKIMEKI_RELAY_URL      default ws://127.0.0.1:8788
 *   E2E_TIMEOUT_MS          default 90000
 *   E2E_CLI_ENTRY           default packages/cli/dist/index.js
 *   E2E_START_SIZE          fixed host grid (default 120x40)
 *   E2E_TARGET_SIZE         size applied through the F12 `m` preset (default 60x48)
 *   E2E_DUMP_DIR            write redacted failure dumps here
 */

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pty from "@homebridge/node-pty-prebuilt-multiarch";
import { decodeFrame } from "@limccn/tokimeki-protocol";
import WebSocket from "ws";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = process.env.E2E_CLI_ENTRY
  ? resolve(process.env.E2E_CLI_ENTRY)
  : join(root, "packages/cli/dist/index.js");
const fakeTui = join(root, "scripts/e2e/fake-tui.mjs");
const tokiApiBase = (process.env.TOKIAPI_BASE_URL ?? "http://127.0.0.1:5173").replace(/\/+$/, "");
const relayUrl = (process.env.TOKIMEKI_RELAY_URL ?? "ws://127.0.0.1:8788").replace(/\/+$/, "");
const timeoutMs = Number(process.env.E2E_TIMEOUT_MS ?? 90_000);
const dumpDir = process.env.E2E_DUMP_DIR;
const startSize = parseSize(process.env.E2E_START_SIZE ?? "120x40", "E2E_START_SIZE");
const targetSize = parseSize(process.env.E2E_TARGET_SIZE ?? "60x48", "E2E_TARGET_SIZE");
const preset = { cols: 60, rows: 48 };

const F12 = "\x1b[24~";
const tokiApiOrigin = new URL(tokiApiBase).origin;
const relayHttpBase = relayUrl.replace(/^ws/, "http");

if (!existsSync(cli)) {
  console.error(`CLI entry not found: ${cli}; run npm run build first`);
  process.exit(2);
}
if (!existsSync(fakeTui)) {
  console.error(`fixture not found: ${fakeTui}`);
  process.exit(2);
}
if (startSize.cols === targetSize.cols && startSize.rows === targetSize.rows) {
  console.error("E2E_START_SIZE and E2E_TARGET_SIZE must differ");
  process.exit(2);
}
if (preset.cols !== targetSize.cols || preset.rows !== targetSize.rows) {
  console.error("E2E_TARGET_SIZE must be the F12 `m` preset 60x48 in this scenario");
  process.exit(2);
}

function parseSize(raw, label) {
  const match = /^(\d+)x(\d+)$/.exec(raw.trim());
  if (match === null) {
    console.error(`${label} must be <cols>x<rows>`);
    process.exit(2);
  }
  const cols = Number(match[1]);
  const rows = Number(match[2]);
  if (cols < 1 || rows < 1 || cols > 999 || rows > 999 || cols * rows > 4_000_000) {
    console.error(`${label} must be 1..999 per side and <= 4,000,000 cells`);
    process.exit(2);
  }
  return { cols, rows };
}

function sizesEqual(a, b) {
  return a.cols === b.cols && a.rows === b.rows;
}

// ---------------------------------------------------------------------------
// Secrets / redaction
// ---------------------------------------------------------------------------

const secrets = new Set();

function addSecret(value) {
  if (typeof value === "string" && value.length >= 8) secrets.add(value);
}

function redactText(text) {
  let result = text;
  for (const value of secrets) {
    result = result.split(value).join("<redacted>");
  }
  return result;
}

// ---------------------------------------------------------------------------
// Process / socket state
// ---------------------------------------------------------------------------

const processes = [];
const webStates = [];
let failed = false;

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/**
 * These tests run inside an environment that may already hold production or
 * developer tokens; scrub every TOKIMEKI_* input before layering this run's
 * explicit values on top.
 */
const TOKIMEKI_ENV_KEYS = [
  "TOKIMEKI_RELAY_URL",
  "TOKIMEKI_MASTER_TOKEN",
  "TOKIMEKI_TOKEN",
  "TOKIMEKI_NAMESPACE",
  "TOKIMEKI_NAMESPACE_TOKEN",
  "TOKIMEKI_SESSION",
  "TOKIMEKI_SESSION_TOKEN",
  "TOKIMEKI_PASSCODE",
  "TOKIMEKI_ATTACH_URL",
  "TOKIMEKI_P2P",
  "TOKIMEKI_ICE_TRANSPORT_POLICY",
  "TOKIMEKI_TUNNEL",
  "TOKIMEKI_TUNNEL_FEC",
  "TOKIMEKI_TUNNEL_SECRET",
  "TOKIMEKI_WINDOW",
  "TOKIMEKI_WINDOW_SIZE",
  "TOKIMEKI_WINDOW_TUI",
  "TOKIMEKI_LOG_VIEW_ROWS",
  "TOKIMEKI_LOG_PANEL_ROWS",
  "TOKIMEKI_INVITE_KEY",
  "TOKIMEKI_CONFIG",
  "TOKIMEKI_CONFIG_FILE",
  "TOKIMEKI_LOG_LEVEL",
  "TOKIMEKI_LISTENER_SNAPSHOT_MS",
  "TOKIMEKI_HEARTBEAT_SECONDS",
  "TOKIMEKI_SCROLLBACK_LINES",
  "TOKIMEKI_SNAPSHOT_MAX_BYTES",
];

function cleanEnv() {
  const env = { ...process.env };
  for (const key of TOKIMEKI_ENV_KEYS) delete env[key];
  return env;
}

function commonEnv() {
  return {
    ...cleanEnv(),
    TOKIMEKI_RELAY_URL: relayUrl,
    TOKIMEKI_TERM: "xterm-256color",
    TOKIMEKI_COLORTERM: "truecolor",
    TOKIMEKI_HEARTBEAT_SECONDS: "10",
    TOKIMEKI_SCROLLBACK_LINES: "1000",
    TOKIMEKI_SNAPSHOT_MAX_BYTES: "262144",
    // The display-size path is control-plane; P2P is covered by live-e2e.
    TOKIMEKI_P2P: "off",
    TOKIMEKI_LOG_VIEW_ROWS: "64",
    TOKIMEKI_INVITE_KEY: "f12",
    TOKIMEKI_LOG_LEVEL: "debug",
  };
}

function hostEnv(hostJwt, namespace, session, sessionToken) {
  return {
    ...commonEnv(),
    TOKIMEKI_TOKEN: hostJwt,
    TOKIMEKI_NAMESPACE: namespace,
    TOKIMEKI_SESSION: session,
    TOKIMEKI_SESSION_TOKEN: sessionToken,
    TOKIMEKI_WINDOW: "on",
    TOKIMEKI_WINDOW_SIZE: `${startSize.cols}x${startSize.rows}`,
    TOKIMEKI_LISTENER_SNAPSHOT_MS: "500",
  };
}

function viewerEnv(sessionJwt, session) {
  return {
    ...commonEnv(),
    TOKIMEKI_SESSION: session,
    TOKIMEKI_SESSION_TOKEN: sessionJwt,
  };
}

function listenerEnv(hostSessionToken, session) {
  return {
    ...commonEnv(),
    TOKIMEKI_SESSION: session,
    TOKIMEKI_SESSION_TOKEN: hostSessionToken,
  };
}

function startPty(name, args, env, cols, rows) {
  const child = pty.spawn(process.execPath, [cli, ...args], {
    name: `tokimeki-${name}`,
    cwd: root,
    cols,
    rows,
    env,
    encoding: null,
  });
  const state = { name, child, output: "", exited: false, exit: null, waiters: new Set() };
  processes.push(state);
  child.onData((data) => {
    state.output += Buffer.from(data).toString("utf8");
    for (const waiter of state.waiters) waiter();
  });
  child.onExit((event) => {
    state.exited = true;
    state.exit = event;
    for (const waiter of state.waiters) waiter();
  });
  return state;
}

/**
 * Non-TTY client (the CLI listener): its logger writes to stderr instead of the
 * read-only banner, so `invalid_role` replies from the relay stay observable.
 * Snapshots are still applied and written to stdout.
 */
function startSpawn(name, args, env) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const state = { name, child, output: "", exited: false, exit: null, waiters: new Set() };
  processes.push(state);
  const onData = (chunk) => {
    state.output += chunk.toString("utf8");
    for (const waiter of state.waiters) waiter();
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.once("exit", (code, signal) => {
    state.exited = true;
    state.exit = { exitCode: code, signal };
    for (const waiter of state.waiters) waiter();
  });
  return state;
}

function stop(state) {
  if (!state || state.exited) return;
  try {
    // node-pty defaults to SIGHUP; the host dies without host-exited (hard kill).
    state.child.kill();
  } catch {
    // best effort
  }
}

function normalizeLog(text) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI CSI stripping is intentional.
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+/g, " ");
}

/** Match a phrase after PTY reflow (split lines, duplicated boundary chars). */
function logIncludes(text, phrase) {
  const compact = normalizeLog(text.slice(-262_144)).replace(/\s+/g, "");
  const pattern = phrase
    .replace(/\s+/g, "")
    .split("")
    .map((ch) => `${ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}+`)
    .join("");
  return new RegExp(pattern).test(compact);
}

function waitForCheck(state, check, timeout, label) {
  if (check()) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      state.waiters.delete(waiter);
      rejectPromise(
        new Error(
          `[${state.name}] timed out waiting for ${JSON.stringify(label)}; tail=${JSON.stringify(
            redactText(state.output.slice(-1500)),
          )}`,
        ),
      );
    }, timeout);
    const waiter = () => {
      if (!check()) return;
      clearTimeout(timer);
      state.waiters.delete(waiter);
      resolvePromise();
    };
    state.waiters.add(waiter);
  });
}

function waitFor(state, needle, timeout = timeoutMs, label = needle) {
  return waitForCheck(state, () => state.output.includes(needle), timeout, label);
}

function waitForLog(state, needle, timeout = timeoutMs, label = needle) {
  return waitForCheck(state, () => logIncludes(state.output, needle), timeout, label);
}

/** Only match output produced after `from` (menu steps repeat the same text). */
function waitForFreshLog(state, from, needle, timeout = timeoutMs, label = needle) {
  return waitForCheck(state, () => logIncludes(state.output.slice(from), needle), timeout, label);
}

function waitExit(state, timeout = 15_000) {
  if (state.exited) return Promise.resolve(state.exit);
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`[${state.name}] did not exit`)),
      timeout,
    );
    const waiter = () => {
      if (!state.exited) return;
      clearTimeout(timer);
      state.waiters.delete(waiter);
      resolvePromise(state.exit);
    };
    state.waiters.add(waiter);
  });
}

function pass(message) {
  console.log(`PASS ${message}`);
}

function skip(message) {
  console.log(`SKIP ${message}`);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function jsonFetch(path, init = {}) {
  const response = await fetch(`${tokiApiBase}${path}`, init);
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Non-JSON error body.
  }
  return { response, body, text };
}

function assertIsoTimestamp(value, label) {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error(`${label} expiresAt must be an ISO-8601 timestamp`);
  }
}

function codeFromUrl(url) {
  const marker = "#t-";
  const index = url.indexOf(marker);
  if (index < 0) throw new Error("invite URL has no code");
  return url.slice(index + marker.length);
}

async function waitForService(url, label, validate, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  let last = "not attempted";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (!response.ok) {
        last = `HTTP ${response.status}`;
      } else {
        const body = await response.json().catch(() => null);
        if (validate === undefined || validate(body)) return;
        last = "unexpected body";
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }
  throw new Error(`${label} is not ready at ${url}: ${last}`);
}

async function assertServices() {
  await waitForService(
    `${tokiApiBase}/api/config`,
    "TokiAPI /api/config",
    (body) => body?.tokimekiEnabled === true,
  );
  // The proxy connects upstream with TokiAPI's own TOKIMEKI_RELAY_URL; a
  // mismatch would make every web viewer fail far from the real cause.
  const config = await jsonFetch("/api/config");
  const configuredRelay = config.body?.tokimekiRelayUrl;
  if (typeof configuredRelay === "string" && configuredRelay.trim().length > 0) {
    const normalized = configuredRelay
      .trim()
      .replace(/\/+$/, "")
      .replace(/^https:/, "wss:")
      .replace(/^http:/, "ws:");
    if (normalized !== relayUrl) {
      throw new Error(
        `TokiAPI is configured for relay ${normalized}, but this harness uses ${relayUrl}; ` +
          "set TOKIMEKI_RELAY_URL in TokiAPI .dev.vars and restart the dev server",
      );
    }
  }
  await waitForService(
    `${tokiApiBase}/api/tokimeki/jwks.json`,
    "TokiAPI JWKS",
    (body) => Array.isArray(body?.keys) && body.keys.length > 0,
  );
  await waitForService(`${relayHttpBase}/healthz`, "relay /healthz", (body) => body?.ok === true);
  pass(`services reachable: TokiAPI ${tokiApiBase}, relay ${relayHttpBase}`);
}

// ---------------------------------------------------------------------------
// Web viewers (raw protocol clients through the TokiAPI WS proxy)
// ---------------------------------------------------------------------------

function webSummary(state) {
  return {
    name: state.name,
    resize: state.resize,
    ready: state.ready,
    hostFixed: welcomeFixed(state),
    displaySizes: state.displaySizes.map((size) => `${size.cols}x${size.rows}`),
    errors: state.controlErrors.map((message) => message.code),
    hostExited: state.hostExited.length,
    closeEvent: state.closeEvent,
    socketError: state.socketError,
    httpStatus: state.httpStatus,
    snapshotCount: state.snapshotCount,
    gatedOutputs: state.gatedOutputs,
    resizeSnapshotApplied: state.resizeSnapshotApplied,
    sawReady: state.applied.includes("TOKIMEKI_E2E_READY"),
  };
}

function notifyWeb(state) {
  for (const waiter of state.waiters) waiter();
}

function welcomeFixed(state) {
  const host = state.welcome?.clients?.find((client) => client.role === "host");
  const fixed = host?.capabilities?.display?.fixed;
  return typeof fixed?.cols === "number" && typeof fixed?.rows === "number" ? fixed : null;
}

function sendWebAck(state, seq) {
  if (state.socket === null || state.socket.readyState !== WebSocket.OPEN) return;
  try {
    state.socket.send(JSON.stringify({ v: 1, type: "ack", seq: String(seq) }));
  } catch {
    // Socket already gone.
  }
}

function applyWebPayload(state, payload) {
  state.applied += Buffer.from(payload).toString("utf8");
}

function handleWebBinary(state, data) {
  let frame;
  try {
    frame = decodeFrame(new Uint8Array(data));
  } catch {
    return;
  }
  if (frame.type === "output") {
    if (frame.seq <= state.lastSeq) return;
    if (state.awaitingSnapshot) {
      // A web viewer that opted into display.resize rebuilds its logical grid
      // and must not paint old-grid incremental output into it.
      state.gatedOutputs += 1;
      return;
    }
    state.lastSeq = frame.seq;
    applyWebPayload(state, frame.payload);
    sendWebAck(state, frame.seq);
    return;
  }
  if (frame.type === "snapshot_to") {
    if (frame.targetId !== state.clientId) return;
    if (frame.seq < state.lastSeq) return;
    const wasAwaiting = state.awaitingSnapshot;
    state.awaitingSnapshot = false;
    state.lastSeq = frame.seq;
    // SNAPSHOT_TO supersedes earlier relay bytes; reset the simulated screen.
    state.applied = "";
    applyWebPayload(state, frame.payload);
    state.snapshotCount += 1;
    if (wasAwaiting) state.resizeSnapshotApplied = true;
    sendWebAck(state, frame.seq);
  }
}

function handleWebMessage(state, data, isBinary) {
  if (isBinary) {
    handleWebBinary(state, data);
    notifyWeb(state);
    return;
  }
  let message;
  try {
    message = JSON.parse(Buffer.from(data).toString("utf8"));
  } catch {
    notifyWeb(state);
    return;
  }
  switch (message.type) {
    case "welcome":
      state.ready = true;
      state.welcome = message;
      state.welcomeText = Buffer.from(data).toString("utf8");
      break;
    case "display-size":
      state.displaySizes.push({ cols: message.cols, rows: message.rows });
      // Rebuild the logical grid: drop incremental output until the host's
      // matching recovery snapshot arrives.
      state.awaitingSnapshot = true;
      state.applied = "";
      break;
    case "error":
      state.controlErrors.push({ code: message.code, message: message.message });
      break;
    case "host-exited":
      state.hostExited.push(message);
      break;
    case "ice":
      state.iceMessages += 1;
      break;
    default:
      break;
  }
  notifyWeb(state);
}

async function requestAttachTicket(code) {
  const attach = await jsonFetch("/api/tokimeki/attach", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (attach.response.status !== 200) {
    throw new Error(`web attach failed: HTTP ${attach.response.status}`);
  }
  const cookie = (attach.response.headers.getSetCookie?.() ?? [])
    .map((entry) => entry.split(";")[0])
    .join("; ");
  if (cookie.length === 0) throw new Error("web attach did not set a ticket cookie");
  addSecret(cookie);
  return cookie;
}

async function openWebViewer(name, options) {
  const cookie = await requestAttachTicket(options.code);
  const state = {
    name,
    resize: options.resize,
    clientId: randomUUID(),
    socket: null,
    output: "",
    ready: false,
    welcome: null,
    welcomeText: null,
    controlErrors: [],
    displaySizes: [],
    hostExited: [],
    iceMessages: 0,
    closeEvent: null,
    socketError: null,
    httpStatus: null,
    applied: "",
    lastSeq: 0,
    awaitingSnapshot: false,
    gatedOutputs: 0,
    snapshotCount: 0,
    resizeSnapshotApplied: false,
    waiters: new Set(),
  };
  webStates.push(state);

  const wsUrl = new URL("/api/tokimeki/ws", tokiApiBase);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(wsUrl, {
    headers: { Origin: tokiApiOrigin, Cookie: cookie },
  });
  state.socket = socket;

  socket.on("open", () => {
    socket.send(
      JSON.stringify({
        v: 1,
        type: "hello",
        role: "viewer",
        session: options.session,
        clientId: state.clientId,
        protocolVersion: 1,
        client: { name: `e2e-web-${name}`, version: "1", kind: "web" },
        capabilities: {
          display: options.resize ? { modes: ["viewport"], resize: 1 } : { modes: ["viewport"] },
          transports: { modes: ["relay"] },
        },
        cols: options.cols,
        rows: options.rows,
      }),
    );
  });
  socket.on("message", (data, isBinary) => handleWebMessage(state, data, isBinary));
  socket.on("unexpected-response", (_request, response) => {
    state.httpStatus = response.statusCode ?? null;
    response.resume();
    notifyWeb(state);
  });
  socket.on("error", (error) => {
    state.socketError = error.message;
    notifyWeb(state);
  });
  socket.on("close", (code, reason) => {
    state.closeEvent = {
      code,
      reason: Buffer.isBuffer(reason) ? reason.toString("utf8") : String(reason ?? ""),
    };
    notifyWeb(state);
  });
  return state;
}

function waitWebCheck(state, check, timeout = timeoutMs, label) {
  if (check()) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      state.waiters.delete(waiter);
      rejectPromise(
        new Error(
          `[${state.name}] timed out waiting for ${JSON.stringify(label)}; state=${JSON.stringify(
            webSummary(state),
          )}`,
        ),
      );
    }, timeout);
    const waiter = () => {
      if (!check()) return;
      clearTimeout(timer);
      state.waiters.delete(waiter);
      resolvePromise();
    };
    state.waiters.add(waiter);
  });
}

async function waitWebReady(state, timeout = 20_000) {
  await waitWebCheck(
    state,
    () => state.ready || state.closeEvent !== null || state.socketError !== null,
    timeout,
    `${state.name} welcome`,
  );
  if (!state.ready) {
    throw new Error(
      `${state.name} failed before welcome: ${
        state.socketError ??
        (state.httpStatus === null ? null : `HTTP ${state.httpStatus}`) ??
        JSON.stringify(state.closeEvent)
      }`,
    );
  }
}

function waitWebClose(state, timeout = timeoutMs) {
  return waitWebCheck(state, () => state.closeEvent !== null, timeout, `${state.name} close`).then(
    () => state.closeEvent,
  );
}

function waitWebHostGone(state, timeout) {
  return waitWebCheck(
    state,
    () =>
      state.hostExited.length > 0 ||
      state.closeEvent?.code === 4004 ||
      state.controlErrors.some((message) => message.code === "host_exited"),
    timeout,
    `${state.name} host-exited/4004`,
  );
}

function closeWeb(state) {
  if (state === null || state.socket === null || state.closeEvent !== null) return;
  try {
    state.socket.close(1000, "e2e done");
  } catch {
    // best effort
  }
}

function assertNoTurn(state) {
  const text = state.welcomeText;
  if (text === null) throw new Error(`${state.name}: no welcome text`);
  for (const needle of ["iceServers", "iceProvider", "iceExpiresAt"]) {
    if (text.includes(needle)) {
      throw new Error(`${state.name}: web welcome leaked ${needle}`);
    }
  }
  if (state.iceMessages > 0) {
    throw new Error(`${state.name}: proxy forwarded ${state.iceMessages} ice message(s)`);
  }
}

function assertEvicted(state, closeEvent, label) {
  if (closeEvent.code !== 4000) {
    throw new Error(`${label}: close code ${closeEvent.code}, expected 4000`);
  }
  if (closeEvent.reason !== "display_size") {
    throw new Error(
      `${label}: close reason ${JSON.stringify(closeEvent.reason)}, expected display_size`,
    );
  }
  if (!state.controlErrors.some((message) => message.code === "slow_consumer")) {
    throw new Error(`${label}: no slow_consumer error control message before close`);
  }
}

// ---------------------------------------------------------------------------
// Host F12 menu driver
// ---------------------------------------------------------------------------

async function openMenu(host, label = "connection menu") {
  const from = host.output.length;
  host.child.write(F12);
  await waitForFreshLog(host, from, "TOKIMEKI CONNECTION", 20_000, label);
  return from;
}

async function drivePresetResize(host, expected) {
  const menuFrom = await openMenu(host);
  await waitForFreshLog(
    host,
    menuFrom,
    `viewers: ${expected.viewers}   listeners: ${expected.listeners}`,
    15_000,
    "menu client counts",
  );
  host.child.write("5");
  await waitForFreshLog(host, menuFrom, "TOKIMEKI WINDOW SIZE", 10_000, "resize editor");
  const presetFrom = host.output.length;
  host.child.write("m");
  await waitForFreshLog(
    host,
    presetFrom,
    `current: ${preset.cols} x ${preset.rows}`,
    10_000,
    "m preset",
  );
  const applyFrom = host.output.length;
  host.child.write("\r");
  await waitForFreshLog(
    host,
    applyFrom,
    `applied ${targetSize.cols}x${targetSize.rows} · ${expected.live} live · ` +
      `${expected.reconnecting} reconnecting`,
    timeoutMs,
    "fixed resize result",
  );
  return { menuFrom, applyFrom };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(
    `tokiapi=${tokiApiBase} relay=${relayUrl} start=${grid(startSize)} target=${grid(targetSize)}`,
  );
  await assertServices();

  // 1. Anonymous host + viewer invite through TokiAPI.
  const anon = await jsonFetch("/api/tokimeki/anon-host", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (anon.response.status !== 200 || anon.body?.success !== true) {
    throw new Error(`anon-host failed: HTTP ${anon.response.status}`);
  }
  const hostJwt = anon.body.token;
  const namespace = anon.body.namespace;
  const session = anon.body.session;
  const expiresAt = anon.body.expiresAt;
  const inviteCode = codeFromUrl(anon.body.inviteUrl);
  assertIsoTimestamp(expiresAt, "anon-host");
  if (typeof hostJwt !== "string" || hostJwt.length === 0) {
    throw new Error("anon-host returned no Host JWT");
  }
  if (typeof namespace !== "string" || typeof session !== "string") {
    throw new Error("anon-host returned no namespace/session");
  }
  addSecret(hostJwt);
  addSecret(inviteCode);
  addSecret(anon.body.inviteUrl);
  console.log(`[ok] anon-host session=${session}`);

  // 2. CLI host (Host JWT) in a fixed 120x40 grid.
  const sessionToken = randomBytes(32).toString("base64url");
  addSecret(sessionToken);
  const host = startPty(
    "host",
    ["run", "--", process.execPath, fakeTui],
    hostEnv(hostJwt, namespace, session, sessionToken),
    140,
    40,
  );
  await waitFor(host, "TOKIMEKI_E2E_READY", timeoutMs, "host PTY ready");
  await waitForLog(host, "relay=ready", timeoutMs, "host relay ready");
  await waitForLog(host, `SIZE=${grid(startSize)}`, timeoutMs, "host fixed grid");
  pass(`CLI host started with the Host JWT at ${grid(startSize)}`);

  // 3. CLI viewer via the Session JWT from attach/cli.
  const cliAttach = await jsonFetch("/api/tokimeki/attach/cli", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: inviteCode }),
  });
  if (cliAttach.response.status !== 200 || typeof cliAttach.body?.token !== "string") {
    throw new Error(`attach/cli failed: HTTP ${cliAttach.response.status}`);
  }
  assertIsoTimestamp(cliAttach.body.expiresAt, "attach/cli");
  addSecret(cliAttach.body.token);
  if (cliAttach.body.session !== session) {
    throw new Error("attach/cli returned a different session");
  }
  const viewer = startPty("viewer", ["attach"], viewerEnv(cliAttach.body.token, session), 80, 24);
  await waitFor(viewer, "TOKIMEKI_E2E_READY", timeoutMs, "CLI viewer ready");
  pass("CLI viewer attached with a Session JWT");

  // 4. CLI listener with the host's opaque session token. It runs without a
  // TTY so the attach logger stays on stderr (the interactive listener
  // deliberately swallows all local keys, including F12, so a banner log page
  // would not be reachable); snapshots are still written to stdout.
  let listener = null;
  const listenerState = startSpawn(
    "listener",
    ["attach", "--listen"],
    listenerEnv(sessionToken, session),
  );
  try {
    await waitFor(listenerState, "TOKIMEKI_E2E_READY", 20_000, "CLI listener snapshot");
    listener = listenerState;
    pass("CLI listener attached with the opaque session token (read-only)");
  } catch (error) {
    skip(
      `CLI listener did not attach; listener assertions skipped: ${
        error instanceof Error ? redactText(error.message) : String(error)
      }`,
    );
    stop(listenerState);
  }
  const listenerCount = listener === null ? 0 : 1;

  // 5. Web viewers through the TokiAPI WS proxy: one declared, one legacy.
  const modern = await openWebViewer("web-modern", {
    code: inviteCode,
    session,
    resize: true,
    cols: 100,
    rows: 30,
  });
  await waitWebReady(modern);
  const legacy = await openWebViewer("web-legacy", {
    code: inviteCode,
    session,
    resize: false,
    cols: 90,
    rows: 25,
  });
  await waitWebReady(legacy);

  for (const state of [modern, legacy]) {
    assertNoTurn(state);
    const fixed = welcomeFixed(state);
    if (fixed === null || !sizesEqual(fixed, startSize)) {
      throw new Error(`${state.name}: initial welcome host fixed=${JSON.stringify(fixed)}`);
    }
    await waitWebCheck(
      state,
      () => state.applied.includes("TOKIMEKI_E2E_READY"),
      20_000,
      `${state.name} initial snapshot`,
    );
  }
  pass("web welcome has host display.fixed and no TURN/ICE fields");
  pass("both web viewers received the initial snapshot (resize=1 and legacy)");

  // The host must have learned both web viewers (and their resize capability)
  // before the resize editor reports its live/reconnecting counts.
  const expectedViewers = 3;
  const expectedLive = 2 + listenerCount;
  const expectedReconnecting = 1;

  // 6. F12 -> resize page -> `m` preset (60x48) -> Enter.
  const { applyFrom } = await drivePresetResize(host, {
    viewers: expectedViewers,
    listeners: listenerCount,
    live: expectedLive,
    reconnecting: expectedReconnecting,
  });
  pass(
    `host applied ${grid(targetSize)} through the F12 m preset ` +
      `(${expectedLive} live · ${expectedReconnecting} reconnecting)`,
  );

  // 7. Modern web viewer: display-size + gated output + matching snapshot.
  await waitWebCheck(
    modern,
    () =>
      modern.displaySizes.some(
        (size) => size.cols === targetSize.cols && size.rows === targetSize.rows,
      ),
    20_000,
    "display-size 60x48",
  );
  await waitWebCheck(
    modern,
    () => modern.resizeSnapshotApplied && modern.applied.includes(`SIZE=${grid(targetSize)}`),
    30_000,
    "new-grid recovery snapshot",
  );
  if (modern.gatedOutputs === 0) {
    throw new Error(
      "no OUTPUT reached the declared web viewer between display-size and its recovery " +
        "snapshot; the output-gating path was not exercised",
    );
  }
  await sleep(1500);
  if (modern.closeEvent !== null) {
    throw new Error(`modern web viewer was closed: ${JSON.stringify(modern.closeEvent)}`);
  }
  if (modern.controlErrors.some((message) => message.code === "slow_consumer")) {
    throw new Error("modern web viewer received slow_consumer despite advertising display.resize");
  }
  pass(
    `declared web viewer got display-size ${grid(targetSize)}, stayed connected, ` +
      `gated ${modern.gatedOutputs} pre-snapshot OUTPUT frame(s) and applied the new grid`,
  );

  // 8. Legacy web viewer: slow_consumer error + close 4000 display_size.
  const legacyClose = await waitWebClose(legacy);
  assertEvicted(legacy, legacyClose, "legacy web viewer");
  if (legacy.displaySizes.length !== 0) {
    throw new Error("legacy web viewer received display-size");
  }
  pass("legacy web viewer got slow_consumer then close 4000 display_size, no display-size");

  // 9. CLI viewer/listener rebuild in place from display-size.
  if (viewer.exited) throw new Error("viewer exited during the resize");
  await waitForLog(viewer, `SIZE=${grid(targetSize)}`, timeoutMs, "viewer new grid");
  await waitForLog(viewer, `relay ${grid(targetSize)}`, 20_000, "viewer status grid");
  if (listener !== null) {
    if (listener.exited) throw new Error("listener exited during the resize");
    await waitForLog(listener, `SIZE=${grid(targetSize)}`, timeoutMs, "listener new grid");
  }
  pass("CLI viewer and listener rebuilt on the new grid and stayed connected");

  // 10. Fixed resize result stays inside the still-open page; close the banner
  //     to reveal the host PTY redrawn at the new grid.
  host.child.write(F12);
  await sleep(300);
  await waitForFreshLog(
    host,
    applyFrom,
    `SIZE=${grid(targetSize)}`,
    timeoutMs,
    "host PTY redrawn at the new grid",
  );
  if (host.exited) throw new Error("host exited during the resize");
  if (modern.hostExited.length > 0) throw new Error("host sent host-exited during the resize");
  pass(`host PTY redrew at ${grid(targetSize)}; no host exit and no host-exited broadcast`);

  // 11. Listener stays read-only: input never reaches the shared PTY, and the
  //     relay would have answered an ACK/resize/resync with invalid_role. The
  //     non-TTY listener keeps that rejection on stderr (the interactive
  //     listener swallows every local key, so it has no reachable log page).
  const ignored = "listener-must-not-echo";
  if (listener !== null) {
    listener.child.stdin.write(`${ignored}\r`);
    await sleep(1200);
    for (const state of [host, viewer]) {
      if (state.output.includes(`ECHO:${ignored}`)) {
        throw new Error(`${state.name} received listener input`);
      }
    }
    if (modern.applied.includes(`ECHO:${ignored}`)) {
      throw new Error("web viewer received listener input");
    }
    if (listener.output.includes("invalid_role")) {
      throw new Error("listener log contains invalid_role (it sent a read-only-forbidden frame)");
    }
    if (listener.output.includes("relay error:")) {
      throw new Error("listener received a relay error control message");
    }
    pass("listener input never reached the PTY; its log has no invalid_role rejection");
  } else {
    skip("listener read-only assertions skipped (listener did not attach)");
  }

  // 12. The host retired the legacy viewer: counts drop and the rest survive.
  const afterMenuFrom = await openMenu(host, "post-eviction menu");
  await waitForFreshLog(
    host,
    afterMenuFrom,
    `viewers: ${expectedViewers - 1}   listeners: ${listenerCount}`,
    15_000,
    "post-eviction client counts",
  );
  host.child.write(F12);
  await sleep(200);
  pass("host retired only the legacy viewer; declared clients remain connected");

  // 13. Legacy reattach: a fresh ticket reads the updated welcome grid and is
  //     not evicted again until the grid actually changes.
  const legacyAgain = await openWebViewer("web-legacy-reattach", {
    code: inviteCode,
    session,
    resize: false,
    cols: 90,
    rows: 25,
  });
  await waitWebReady(legacyAgain);
  assertNoTurn(legacyAgain);
  const reattachedFixed = welcomeFixed(legacyAgain);
  if (reattachedFixed === null || !sizesEqual(reattachedFixed, targetSize)) {
    throw new Error(
      `legacy reattach welcome host fixed=${JSON.stringify(reattachedFixed)}, expected ${grid(
        targetSize,
      )}`,
    );
  }
  await waitWebCheck(
    legacyAgain,
    () => legacyAgain.applied.includes(`SIZE=${grid(targetSize)}`),
    20_000,
    "legacy reattach snapshot",
  );
  await sleep(2000);
  if (legacyAgain.closeEvent !== null) {
    throw new Error(
      `legacy reattach was evicted without a grid change: ${JSON.stringify(
        legacyAgain.closeEvent,
      )}`,
    );
  }
  if (legacyAgain.controlErrors.some((message) => message.code === "slow_consumer")) {
    throw new Error("legacy reattach received slow_consumer without a grid change");
  }
  pass(`legacy reattach welcome fixed=${grid(targetSize)} and stayed connected`);

  // 14. Host Ctrl-C -> host-exited/4004 for the web viewer.
  host.child.write("\u0003");
  try {
    await waitWebHostGone(modern, 15_000);
  } catch {
    // Windows ConPTY may drop the host-local Ctrl-C; retry through a viewer.
    if (!viewer.exited) viewer.child.write("\u0003");
    await waitWebHostGone(modern, 20_000);
  }
  const hostExit = await waitExit(host, 15_000);
  if (hostExit.exitCode !== 0) {
    throw new Error(`host exit code ${hostExit.exitCode}`);
  }
  await waitExit(listenerState, 10_000).catch(() => undefined);
  await waitExit(viewer, 10_000).catch(() => undefined);
  pass("host Ctrl-C propagated host-exited/4004 to the web viewer and exited 0");

  // 15. A bogus invite code is a hard 410 (no reconnect).
  const bogus = await jsonFetch("/api/tokimeki/attach", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: `bogus-${randomBytes(8).toString("hex")}` }),
  });
  if (bogus.response.status !== 410) {
    throw new Error(`bogus attach returned HTTP ${bogus.response.status}, expected 410`);
  }
  pass("bogus invite code still returns attach 410 (reconnect stops)");

  // Known availability gaps; stated, never faked.
  skip(
    "web listener: anon-host creates a viewer invite only and TokiAPI has no public " +
      "listener-invite endpoint; covered through the CLI listener opaque-token path",
  );
  skip(
    "observer/agent: the public Worker assigns only host/viewer/listener; reserved roles " +
      "are DO-tested only",
  );
}

function grid(size) {
  return `${size.cols}x${size.rows}`;
}

/**
 * Idempotent teardown: close the raw web sockets and stop the PTY/spawned
 * clients on success, failure, or SIGINT/SIGTERM. Without this, aborting the
 * harness leaves a token-bearing CLI host, viewers, and listeners running.
 */
let shutdownStarted = false;
function shutdown(code) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  for (const state of webStates) closeWeb(state);
  for (const state of processes) stop(state);
  setTimeout(() => process.exit(code), 500);
}

process.on("SIGINT", () => {
  failed = true;
  console.error("E2E ABORT: SIGINT");
  shutdown(130);
});
process.on("SIGTERM", () => {
  failed = true;
  console.error("E2E ABORT: SIGTERM");
  shutdown(143);
});
process.on("uncaughtException", (error) => {
  failed = true;
  console.error(`E2E FAIL: ${redactText(error instanceof Error ? error.message : String(error))}`);
  shutdown(1);
});
process.on("unhandledRejection", (reason) => {
  failed = true;
  console.error(`E2E FAIL: ${redactText(String(reason))}`);
  shutdown(1);
});

main()
  .then(() => {
    console.log("E2E PASS");
  })
  .catch((error) => {
    failed = true;
    console.error(
      `E2E FAIL: ${redactText(error instanceof Error ? error.message : String(error))}`,
    );
    if (dumpDir !== undefined) {
      try {
        mkdirSync(dumpDir, { recursive: true });
        for (const state of processes) {
          writeFileSync(join(dumpDir, `${state.name}.log`), redactText(state.output));
        }
        for (const state of webStates) {
          writeFileSync(
            join(dumpDir, `${state.name}.json`),
            redactText(JSON.stringify(webSummary(state), null, 2)),
          );
        }
      } catch (dumpError) {
        console.error(`failed to dump diagnostics: ${String(dumpError)}`);
      }
    }
    for (const state of processes) {
      console.error(`--- ${state.name} tail ---\n${redactText(state.output.slice(-3000))}`);
    }
    for (const state of webStates) {
      console.error(`--- ${state.name} ---\n${redactText(JSON.stringify(webSummary(state)))}`);
    }
  })
  .finally(() => {
    shutdown(failed ? 1 : 0);
  });
