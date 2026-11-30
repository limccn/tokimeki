#!/usr/bin/env node
/**
 * Focused live e2e for fixed-grid live resize and legacy-client eviction (v1.9).
 *
 * Required environment (same contract as live-e2e.mjs):
 *   TOKIMEKI_RELAY_URL      ws://... or wss://... (worker root, no /ws suffix)
 *   Host credential, one of:
 *     TOKIMEKI_TOKEN + TOKIMEKI_NAMESPACE
 *     TOKIMEKI_MASTER_TOKEN
 *
 * Optional:
 *   TOKIMEKI_SESSION        default: e2e-resize-<epoch>
 *   TOKIMEKI_SESSION_TOKEN  default: random
 *   E2E_TIMEOUT_MS          default: 60000
 *   E2E_DUMP_DIR            on failure, write each process's output here
 *   E2E_CLI_ENTRY           CLI entry (default packages/cli/dist/index.js)
 *   E2E_START_SIZE          fixed grid to start with (default 120x40)
 *   E2E_TARGET_SIZE         grid applied through the F12 `m` preset (default 60x48)
 *   E2E_RESTART_SIZE        fixed grid for the new-size host restart (default 160x48)
 *
 * Scenario:
 *   1. fixed host 120x40 + two CLI viewers + a read-only CLI listener.
 *   2. a raw "legacy" viewer and listener with no `display.resize` capability
 *      join (they stand in for an old CLI or the TokiAPI web viewer).
 *   3. the host resizes to 60x48 through the F12 size page (`m` preset, Enter).
 *      Fixed Enter keeps the page open with
 *      `applied <grid> · N live · M reconnecting`; the PTY changes; declared
 *      clients receive `display-size` and render the new grid; the legacy pair
 *      receives `error{code:"slow_consumer"}` and close code 4000 reason
 *      `display_size`; host/observer/agent are not closed and no host-exited
 *      is sent.
 *   4. a fresh legacy viewer joins after the resize, reads the updated
 *      `welcome.clients[].capabilities.display.fixed`, and stays connected.
 *   5. a viewer reconnects and its welcome/snapshot already carry the grid.
 *   6. host restart with the SAME grid: the same-size repair `display-size`
 *      evicts nobody and the PTY is created at that grid.
 *   7. host restart with a NEW grid: the repair `display-size` evicts the
 *      connected legacy viewer (the relay compares against the last announced
 *      grid in session metadata, not the fresh host's hello copy).
 *   8. the listener never injects input; Ctrl-C exits the session cleanly.
 *
 * The host logger writes to the F12 banner log ring (not stderr) whenever the
 * fixed viewport is active, so this harness reads the peer-left lines through
 * the banner log page instead of scanning host stdout for logger output.
 *
 * Usage:
 *   TOKIMEKI_RELAY_URL=ws://127.0.0.1:8787 \
 *   TOKIMEKI_MASTER_TOKEN=test-master-token \
 *   node scripts/e2e/display-resize-e2e.mjs
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pty from "@homebridge/node-pty-prebuilt-multiarch";
import WebSocket from "ws";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = process.env.E2E_CLI_ENTRY
  ? resolve(process.env.E2E_CLI_ENTRY)
  : join(root, "packages/cli/dist/index.js");
if (!existsSync(cli)) {
  console.error(`CLI entry not found: ${cli}; run npm run build first`);
  process.exit(2);
}
const fakeTui = join(root, "scripts/e2e/fake-tui.mjs");
const timeoutMs = Number(process.env.E2E_TIMEOUT_MS ?? 60_000);
const dumpDir = process.env.E2E_DUMP_DIR;

const F12 = "\x1b[24~";
const PRESET_M = { cols: 60, rows: 48 };

const relayUrl = process.env.TOKIMEKI_RELAY_URL;
const masterToken = process.env.TOKIMEKI_MASTER_TOKEN;
const hostToken = process.env.TOKIMEKI_TOKEN;
const hostNamespace = process.env.TOKIMEKI_NAMESPACE;
const useHostToken = typeof hostToken === "string" && hostToken.length > 0;
const session =
  process.env.TOKIMEKI_SESSION ??
  (useHostToken ? `${hostNamespace}.e2e-resize-${Date.now()}` : `e2e-resize-${Date.now()}`);
const sessionToken = process.env.TOKIMEKI_SESSION_TOKEN ?? randomBytes(32).toString("base64url");
const startSize = parseSize(process.env.E2E_START_SIZE ?? "120x40", "E2E_START_SIZE");
const targetSize = parseSize(process.env.E2E_TARGET_SIZE ?? "60x48", "E2E_TARGET_SIZE");
const restartSize = parseSize(process.env.E2E_RESTART_SIZE ?? "160x48", "E2E_RESTART_SIZE");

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

if (!relayUrl || (!useHostToken && !masterToken)) {
  console.error(
    "TOKIMEKI_RELAY_URL and either TOKIMEKI_TOKEN+TOKIMEKI_NAMESPACE or TOKIMEKI_MASTER_TOKEN are required",
  );
  process.exit(2);
}
if (useHostToken) {
  if (typeof hostNamespace !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(hostNamespace)) {
    console.error(
      "TOKIMEKI_NAMESPACE is required with TOKIMEKI_TOKEN (^[a-z0-9][a-z0-9_-]{0,31}$)",
    );
    process.exit(2);
  }
  if (!session.startsWith(`${hostNamespace}.`)) {
    console.error(`TOKIMEKI_SESSION must start with "${hostNamespace}." with TOKIMEKI_TOKEN`);
    process.exit(2);
  }
}
if (sizesEqual(startSize, targetSize)) {
  console.error("E2E_TARGET_SIZE must differ from E2E_START_SIZE (changed-size scenario)");
  process.exit(2);
}
if (sizesEqual(targetSize, restartSize)) {
  console.error("E2E_RESTART_SIZE must differ from E2E_TARGET_SIZE (new-size host restart)");
  process.exit(2);
}

const redactionValues = new Set([masterToken, hostToken, sessionToken]);

function redactText(text) {
  let result = text;
  for (const value of redactionValues) {
    if (typeof value === "string" && value.length >= 8) {
      result = result.split(value).join("<redacted>");
    }
  }
  return result;
}

const processes = [];
const rawClients = [];
let failed = false;

function commonEnv(size) {
  const env = { ...process.env };
  for (const key of [
    "TOKIMEKI_RELAY_URL",
    "TOKIMEKI_MASTER_TOKEN",
    "TOKIMEKI_TOKEN",
    "TOKIMEKI_NAMESPACE",
    "TOKIMEKI_NAMESPACE_TOKEN",
    "TOKIMEKI_SESSION",
    "TOKIMEKI_SESSION_TOKEN",
    "TOKIMEKI_P2P",
    "TOKIMEKI_ICE_TRANSPORT_POLICY",
    "TOKIMEKI_TUNNEL",
    "TOKIMEKI_TUNNEL_FEC",
    "TOKIMEKI_TUNNEL_SECRET",
    "TOKIMEKI_WINDOW",
    "TOKIMEKI_WINDOW_SIZE",
    "TOKIMEKI_WINDOW_TUI",
    "TOKIMEKI_LOG_VIEW_ROWS",
    "TOKIMEKI_INVITE_KEY",
    "TOKIMEKI_CONFIG",
    "TOKIMEKI_LOG_LEVEL",
  ]) {
    delete env[key];
  }
  return {
    ...env,
    TOKIMEKI_RELAY_URL: relayUrl,
    ...(useHostToken
      ? { TOKIMEKI_TOKEN: hostToken, TOKIMEKI_NAMESPACE: hostNamespace }
      : { TOKIMEKI_MASTER_TOKEN: masterToken }),
    TOKIMEKI_SESSION: session,
    TOKIMEKI_SESSION_TOKEN: sessionToken,
    TOKIMEKI_TERM: "xterm-256color",
    TOKIMEKI_COLORTERM: "truecolor",
    TOKIMEKI_HEARTBEAT_SECONDS: "10",
    TOKIMEKI_SCROLLBACK_LINES: "1000",
    TOKIMEKI_SNAPSHOT_MAX_BYTES: "262144",
    // The display-size path is control-plane; P2P is covered by live-e2e.
    TOKIMEKI_P2P: "off",
    TOKIMEKI_WINDOW: "on",
    TOKIMEKI_WINDOW_SIZE: `${size.cols}x${size.rows}`,
    // The banner log page renders the newest page; keep enough lines to show
    // the eviction peer-left entries.
    TOKIMEKI_LOG_VIEW_ROWS: "64",
    TOKIMEKI_INVITE_KEY: "f12",
    TOKIMEKI_LOG_LEVEL: "debug",
  };
}

function hostEnv(size) {
  return commonEnv(size);
}

function viewerEnv() {
  return { ...commonEnv(startSize), TOKIMEKI_LISTENER_SNAPSHOT_MS: "500" };
}

function start(name, args, env, cols = 80, rows = 24) {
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

function stop(state) {
  if (!state || state.exited) return;
  try {
    // node-pty defaults to SIGHUP, which the host CLI does not handle; the
    // process dies without sending `host-exited` (the hard-kill restart path).
    state.child.kill();
  } catch {
    // best effort
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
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

function waitExit(state, timeout = 10_000) {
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

function websocketUrl() {
  return `${relayUrl.replace(/^http/, "ws").replace(/\/$/, "")}/ws/${encodeURIComponent(session)}`;
}

/**
 * Raw viewer/listener that never advertises `display.resize`, standing in for
 * an old CLI or the TokiAPI web viewer. It only needs hello/welcome plus the
 * host/error/close events the eviction assertions inspect.
 */
function startRawClient(name, role) {
  const headers = { "X-Tokimeki-Session": sessionToken };
  if (role === "listener") headers["X-Tokimeki-Listener"] = "1";
  const socket = new WebSocket(websocketUrl(), { headers });
  const state = {
    name,
    role,
    socket,
    output: "",
    ready: false,
    welcome: null,
    controlErrors: [],
    socketError: null,
    closeEvent: null,
    hostOnline: null,
    waiters: new Set(),
  };
  rawClients.push(state);
  const notify = () => {
    for (const waiter of state.waiters) waiter();
  };
  socket.on("open", () => {
    const capabilities =
      role === "listener"
        ? { display: { modes: ["viewport"] }, listener: { modes: ["snapshot-only"] } }
        : { display: { modes: ["viewport"] } };
    socket.send(
      JSON.stringify({
        v: 1,
        type: "hello",
        role,
        session,
        clientId: name,
        protocolVersion: 1,
        client: { name: `legacy-${role}`, version: "0", kind: "test" },
        capabilities,
      }),
    );
  });
  socket.on("message", (data, isBinary) => {
    if (isBinary) return;
    try {
      const message = JSON.parse(Buffer.from(data).toString("utf8"));
      if (message.type === "welcome") {
        state.ready = true;
        state.welcome = message;
        if (typeof message.hostOnline === "boolean") state.hostOnline = message.hostOnline;
      } else if (message.type === "error") {
        state.controlErrors.push(message);
      } else if (message.type === "host" && typeof message.online === "boolean") {
        state.hostOnline = message.online;
      }
    } catch {
      // Ignore non-JSON text frames; the relay only sends control JSON.
    }
    notify();
  });
  socket.on("error", (error) => {
    state.socketError = error.message;
    notify();
  });
  socket.on("close", (code, reason) => {
    state.closeEvent = {
      code,
      reason: Buffer.isBuffer(reason) ? reason.toString("utf8") : String(reason ?? ""),
    };
    notify();
  });
  return state;
}

async function waitRawReady(state) {
  await waitForCheck(
    state,
    () => state.ready || state.closeEvent !== null || state.socketError !== null,
    10_000,
    `${state.name} welcome`,
  );
  if (!state.ready) {
    throw new Error(
      `${state.name} failed before welcome: ${
        state.socketError ?? JSON.stringify(state.closeEvent)
      }`,
    );
  }
}

function waitHostOnline(state, online, timeout = timeoutMs) {
  return waitForCheck(
    state,
    () => state.hostOnline === online,
    timeout,
    `${state.name} host online=${online}`,
  );
}

async function waitRawClose(state, timeout = timeoutMs) {
  await waitForCheck(state, () => state.closeEvent !== null, timeout, `${state.name} close`);
  return state.closeEvent;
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
  const error = state.controlErrors.find((message) => message.code === "slow_consumer");
  if (error === undefined) {
    throw new Error(`${label}: no slow_consumer error control message`);
  }
}

function welcomeFixed(state) {
  const host = state.welcome?.clients?.find((client) => client.role === "host");
  const fixed = host?.capabilities?.display?.fixed;
  return typeof fixed?.cols === "number" && typeof fixed?.rows === "number" ? fixed : null;
}

function closeRaw(state) {
  if (state === null || state.closeEvent !== null) return;
  try {
    state.socket.close(1000, "e2e done");
  } catch {
    // best effort
  }
}

async function openMenu(host, label = "connection menu") {
  const from = host.output.length;
  host.child.write(F12);
  await waitForFreshLog(host, from, "TOKIMEKI CONNECTION", 20_000, label);
  return from;
}

/**
 * Open the F12 size page, apply the `m` preset (60x48), adjust the numbers to
 * `target` with the arrow keys, and press Enter. Fixed hosts keep the page
 * open after Enter, so the caller must close the banner with F12.
 */
async function driveResizeEditor(host, expectedCounts) {
  const from = await openMenu(host);
  await waitForFreshLog(
    host,
    from,
    `viewers: ${expectedCounts.viewers}   listeners: ${expectedCounts.listeners}`,
    10_000,
    "menu client counts",
  );
  host.child.write("5");
  await waitForFreshLog(host, from, "TOKIMEKI WINDOW SIZE", 10_000, "resize editor");
  const presetFrom = host.output.length;
  host.child.write("m");
  await waitForFreshLog(host, presetFrom, "current: 60 x 48", 10_000, "m preset");
  const colDelta = targetSize.cols - PRESET_M.cols;
  const rowDelta = targetSize.rows - PRESET_M.rows;
  let keys = "";
  if (colDelta > 0) keys += "\x1b[C".repeat(colDelta);
  else if (colDelta < 0) keys += "\x1b[D".repeat(-colDelta);
  if (rowDelta > 0) keys += "\x1b[A".repeat(rowDelta);
  else if (rowDelta < 0) keys += "\x1b[B".repeat(-rowDelta);
  if (keys.length > 0) {
    host.child.write(keys);
    await sleep(150);
  }
  const applyFrom = host.output.length;
  host.child.write("\r");
  return applyFrom;
}

async function main() {
  console.log(
    `session=${session} relay=${relayUrl} start=${startSize.cols}x${startSize.rows} ` +
      `target=${targetSize.cols}x${targetSize.rows} restart=${restartSize.cols}x${restartSize.rows}`,
  );

  const host1 = start(
    "host1",
    ["run", "--", process.execPath, fakeTui],
    hostEnv(startSize),
    140,
    40,
  );
  await waitFor(host1, "TOKIMEKI_E2E_READY");
  // The logger writes to the banner ring while the fixed viewport is active,
  // so wait for the status bar's relay state instead of a stderr log line.
  await waitForLog(host1, "relay=ready", timeoutMs, "host relay ready");
  await waitForLog(host1, `SIZE=${startSize.cols}x${startSize.rows}`, timeoutMs, "fixed size");
  pass(`host fixed PTY started at ${startSize.cols}x${startSize.rows}`);

  const attach1 = start("attach1", ["attach"], viewerEnv(), 80, 24);
  await waitFor(attach1, "TOKIMEKI_E2E_READY");
  const attach2 = start("attach2", ["attach"], viewerEnv(), 120, 40);
  await waitFor(attach2, "TOKIMEKI_E2E_READY");
  await waitForLog(host1, "viewers=2", timeoutMs, "two viewers");
  pass("two fixed-grid viewers attached");

  const listener = start("listener", ["attach", "--listen"], viewerEnv(), 100, 30);
  await waitFor(listener, "TOKIMEKI_E2E_READY", timeoutMs, "listener snapshot");
  pass("read-only listener attached");

  const legacyViewer = startRawClient("legacy-viewer", "viewer");
  await waitRawReady(legacyViewer);
  const legacyListener = startRawClient("legacy-listener", "listener");
  await waitRawReady(legacyListener);
  await waitForLog(host1, "viewers=3", timeoutMs, "legacy viewer joined");
  pass("legacy viewer and listener without display.resize joined");

  // 1. A legacy client no longer blocks the resize: the relay retires it with
  //    close code 4000 after announcing the new grid to declared clients.
  const applyFrom = await driveResizeEditor(host1, { viewers: 3, listeners: 2 });
  await waitForFreshLog(
    host1,
    applyFrom,
    `applied ${targetSize.cols}x${targetSize.rows} · 3 live · 2 reconnecting`,
    timeoutMs,
    "fixed resize result",
  );
  pass("host applied the live resize through the m preset with the in-page result");

  const legacyViewerClose = await waitRawClose(legacyViewer);
  assertEvicted(legacyViewer, legacyViewerClose, "legacy viewer");
  const legacyListenerClose = await waitRawClose(legacyListener);
  assertEvicted(legacyListener, legacyListenerClose, "legacy listener");
  pass("legacy viewer and listener got slow_consumer then close 4000 display_size");

  // The fixed size page stays open after Enter and covers the main screen;
  // close the banner before asserting the host PTY's redrawn grid.
  host1.child.write(F12);
  await sleep(300);
  await waitForFreshLog(
    host1,
    applyFrom,
    `SIZE=${targetSize.cols}x${targetSize.rows}`,
    timeoutMs,
    "PTY redraw at the new grid",
  );
  pass(`host PTY redrew at ${targetSize.cols}x${targetSize.rows}`);

  for (const state of [attach1, attach2, listener]) {
    if (state.exited) throw new Error(`${state.name} exited during the resize`);
    await waitForLog(
      state,
      `SIZE=${targetSize.cols}x${targetSize.rows}`,
      timeoutMs,
      `${state.name} new grid`,
    );
    await waitForLog(
      state,
      `relay ${targetSize.cols}x${targetSize.rows}`,
      10_000,
      `${state.name} status grid`,
    );
  }
  pass("both viewers and the listener rendered the new grid and stayed connected");

  if (host1.exited) throw new Error("host exited during the resize");
  if (host1.output.includes("host-exited"))
    throw new Error("host sent host-exited during the resize");
  pass("host stayed alive; the eviction was not a host exit");

  // 2. The host logged the peer-left events for the retired clients. The host
  //    logger writes to the banner ring, so read the newest log page.
  const menuFrom = await openMenu(host1, "post-eviction menu");
  await waitForFreshLog(host1, menuFrom, "viewers: 2   listeners: 1", 10_000, "client counts");
  const logFrom = host1.output.length;
  host1.child.write("d");
  await waitForFreshLog(host1, logFrom, "TOKIMEKI  debug log", 10_000, "banner log page");
  await waitForFreshLog(host1, logFrom, "newest", 10_000, "newest log page");
  await waitForFreshLog(
    host1,
    logFrom,
    "PgUp older page · PgDn newer page · Esc back",
    10_000,
    "log page footer",
  );
  await waitForFreshLog(host1, logFrom, "viewer left: legacy-viewer", 10_000, "viewer peer-left");
  await waitForFreshLog(
    host1,
    logFrom,
    "listener left: legacy-listener",
    10_000,
    "listener peer-left",
  );
  host1.child.write("\x1b"); // log page -> menu
  await sleep(150);
  host1.child.write("\x1b"); // menu -> closed
  await sleep(150);
  host1.child.write("menu-closed-e2e\r");
  await waitForLog(attach2, "ECHO:menu-closed-e2e", timeoutMs, "menu fully closed");
  pass("host peer-left lines and client counts updated; Esc returned to the menu and closed it");

  // 3. A legacy client that joins after the resize gets the new grid from its
  //    welcome and is not retired until the grid changes again.
  const legacyAfter = startRawClient("legacy-after", "viewer");
  await waitRawReady(legacyAfter);
  const lateFixed = welcomeFixed(legacyAfter);
  if (
    lateFixed === null ||
    lateFixed.cols !== targetSize.cols ||
    lateFixed.rows !== targetSize.rows
  ) {
    throw new Error(`late legacy welcome fixed=${JSON.stringify(lateFixed)}`);
  }
  await sleep(1500);
  if (legacyAfter.closeEvent !== null) {
    throw new Error(
      `late legacy viewer was evicted without a grid change: ${JSON.stringify(
        legacyAfter.closeEvent,
      )}`,
    );
  }
  closeRaw(legacyAfter);
  pass("late legacy viewer read the updated welcome grid and stayed connected");

  // 4. Listener input is ignored and never reaches the shared PTY.
  const ignored = "listener-resize-must-not-echo";
  listener.child.write(`${ignored}\r`);
  await sleep(1500);
  if ([host1, attach1, attach2].some((state) => state.output.includes(`ECHO:${ignored}`))) {
    throw new Error("listener input reached the shared PTY");
  }
  pass("listener stayed read-only after the resize");

  // 5. Reconnect: welcome + first snapshot already carry the new grid.
  stop(attach1);
  await waitExit(attach1, 10_000);
  await sleep(500);
  const attach3 = start("attach3", ["attach"], viewerEnv(), 120, 40);
  await waitForLog(
    attach3,
    `SIZE=${targetSize.cols}x${targetSize.rows}`,
    timeoutMs,
    "reconnect grid",
  );
  await waitForLog(
    attach3,
    `relay ${targetSize.cols}x${targetSize.rows}`,
    timeoutMs,
    "reconnect status grid",
  );
  // attach3's local terminal is 120x40 (120x39 above the status bar); a larger
  // target crops and anything that fits X and Y reports `view:fit`.
  const reconnectView =
    targetSize.cols <= 120 && targetSize.rows <= 39
      ? "view:fit"
      : `view:${Math.min(120, targetSize.cols)}x${Math.min(39, targetSize.rows)}@`;
  await waitForLog(attach3, reconnectView, timeoutMs, "reconnect crop status");
  attach3.child.write("resize-reconnect-e2e\r");
  await waitForLog(attach2, "ECHO:resize-reconnect-e2e", timeoutMs, "shared control after resize");
  pass("reconnect snapshot used the updated welcome fixed size and shared control works");

  // 6. Host restart with the SAME grid: the repair display-size evicts nobody.
  const legacyRepair = startRawClient("legacy-repair", "viewer");
  await waitRawReady(legacyRepair);
  stop(host1);
  await waitExit(host1, 10_000);
  await waitHostOnline(legacyRepair, false, timeoutMs);
  if (legacyRepair.closeEvent !== null) {
    throw new Error("legacy viewer was closed when the host went offline");
  }
  pass("host stopped hard without host-exited; the legacy viewer stayed connected");

  const host2 = start(
    "host2",
    ["run", "--", process.execPath, fakeTui],
    hostEnv(targetSize),
    140,
    40,
  );
  await waitFor(host2, "TOKIMEKI_E2E_READY", timeoutMs, "host2 PTY");
  await waitForLog(host2, "relay=ready", timeoutMs, "host2 relay ready");
  await waitForLog(
    host2,
    `SIZE=${targetSize.cols}x${targetSize.rows}`,
    timeoutMs,
    "host2 fixed size",
  );
  await waitHostOnline(legacyRepair, true, timeoutMs);
  await sleep(2000);
  if (legacyRepair.closeEvent !== null) {
    throw new Error(
      `same-size host reconnect repair evicted the legacy viewer: ${JSON.stringify(
        legacyRepair.closeEvent,
      )}`,
    );
  }
  closeRaw(legacyRepair);
  pass("same-size host restart repair left the legacy viewer connected");

  // 7. Host restart with a NEW grid: the repair display-size evicts the
  //    connected legacy viewer, because the relay compares against the last
  //    announced grid in session metadata, not the restarted host's hello.
  const legacyNewSize = startRawClient("legacy-new-size", "viewer");
  await waitRawReady(legacyNewSize);
  const preRestartFixed = welcomeFixed(legacyNewSize);
  if (
    preRestartFixed === null ||
    preRestartFixed.cols !== targetSize.cols ||
    preRestartFixed.rows !== targetSize.rows
  ) {
    throw new Error(`pre-restart legacy welcome fixed=${JSON.stringify(preRestartFixed)}`);
  }
  stop(host2);
  await waitExit(host2, 10_000);
  await waitHostOnline(legacyNewSize, false, timeoutMs);

  const host3 = start(
    "host3",
    ["run", "--", process.execPath, fakeTui],
    hostEnv(restartSize),
    140,
    40,
  );
  await waitFor(host3, "TOKIMEKI_E2E_READY", timeoutMs, "host3 PTY");
  await waitForLog(host3, "relay=ready", timeoutMs, "host3 relay ready");
  await waitForLog(
    host3,
    `SIZE=${restartSize.cols}x${restartSize.rows}`,
    timeoutMs,
    "host3 fixed size",
  );
  const legacyNewSizeClose = await waitRawClose(legacyNewSize);
  assertEvicted(legacyNewSize, legacyNewSizeClose, "legacy viewer after a new-size restart");
  pass("host restart with a new fixed size evicted the legacy viewer on the repair display-size");

  for (const state of [attach2, attach3, listener]) {
    if (state.exited) throw new Error(`${state.name} exited on the new-size restart`);
  }
  const host3MenuFrom = await openMenu(host3, "host3 menu");
  await waitForFreshLog(
    host3,
    host3MenuFrom,
    "viewers: 2   listeners: 1",
    10_000,
    "host3 client counts",
  );
  host3.child.write(F12);
  await sleep(200);
  pass("declared viewers and the listener survived both host restarts");

  // 8. Clean shutdown through the restarted host.
  attach3.child.write("\u0003");
  await waitFor(attach2, "host exited (code=0)", Math.min(timeoutMs, 60_000));
  await waitFor(attach3, "host exited (code=0)", Math.min(timeoutMs, 60_000));
  await waitFor(listener, "host exited (code=0)", Math.min(timeoutMs, 60_000));
  const hostExit = await waitExit(host3, 15_000);
  if (hostExit.exitCode !== 0) {
    throw new Error(`host3 exit code ${hostExit.exitCode}`);
  }
  await waitExit(attach2, 5_000);
  await waitExit(attach3, 5_000);
  await waitExit(listener, 5_000);
  pass("host and clients exited cleanly");
}

main()
  .then(() => {
    console.log("E2E PASS");
  })
  .catch((error) => {
    failed = true;
    console.error(`E2E FAIL: ${error instanceof Error ? error.message : String(error)}`);
    if (dumpDir !== undefined) {
      try {
        mkdirSync(dumpDir, { recursive: true });
        for (const state of processes) {
          writeFileSync(join(dumpDir, `${state.name}.log`), redactText(state.output));
        }
        for (const state of rawClients) {
          writeFileSync(
            join(dumpDir, `${state.name}.json`),
            redactText(
              JSON.stringify(
                {
                  ready: state.ready,
                  closeEvent: state.closeEvent,
                  controlErrors: state.controlErrors,
                  hostOnline: state.hostOnline,
                  welcomeFixed: welcomeFixed(state),
                },
                null,
                2,
              ),
            ),
          );
        }
      } catch (dumpError) {
        console.error(`failed to dump process logs: ${String(dumpError)}`);
      }
    }
    for (const state of processes) {
      console.error(`--- ${state.name} tail ---\n${redactText(state.output.slice(-3000))}`);
    }
    for (const state of rawClients) {
      console.error(
        `--- ${state.name} ---\n${redactText(
          JSON.stringify({
            ready: state.ready,
            closeEvent: state.closeEvent,
            controlErrors: state.controlErrors,
            hostOnline: state.hostOnline,
          }),
        )}`,
      );
    }
  })
  .finally(() => {
    for (const state of rawClients) closeRaw(state);
    for (const state of processes) stop(state);
    setTimeout(() => process.exit(failed ? 1 : 0), 500);
  });
