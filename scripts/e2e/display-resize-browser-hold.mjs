#!/usr/bin/env node
/**
 * Hold a local TokiAPI + tokimeki relay + fixed-grid CLI host for a manual
 * browser check of the live `display-size` path. Never prints the share URL,
 * tokens, cookies, or `.dev.vars` contents.
 *
 * Run (tokimeki repo, after `npm run build`):
 *
 *   node scripts/e2e/display-resize-browser-hold.mjs
 *
 * Prerequisites:
 *   - TokiAPI repo at TOKIAPI_REPO (default ../cf-ai-gateway) with
 *     `.dev.vars` containing TOKIMEKI_JWT_PRIVATE_JWK; it is backed up 0600,
 *     changed only at TOKIMEKI_RELAY_URL, and restored byte-identically on
 *     stop/error.
 *   - ports 5173 and TOKIMEKI_RELAY_PORT (default 8788) are free.
 *   - TokiAPI BETTER_AUTH_URL is http://localhost:5173, so the relay issuer is
 *     the same origin.
 *   - packages/cli/dist/index.js exists (`npm run build`).
 *
 * Control protocol (control directory, default %TEMP%\tokimeki-browser-e2e,
 * override with E2E_BROWSER_HOLD_DIR):
 *
 *   ready      helper-written JSON marker:
 *              { controlDir, urlFile, hostPid, tokiApiPid, relayPid, readyAt }
 *   share-url  helper-written 0600 file with the TokiAPI invite URL. Read it,
 *              open it in the browser; it is never printed. Deleted on stop.
 *   resize     write this file -> helper drives the host F12 menu:
 *              item 5 (Resize hosted window) -> `m` preset -> Enter -> 40x80.
 *   resized    helper-written JSON { ok, size:"40x80", at } after the apply.
 *   stop       write this file -> helper Ctrl-Cs the CLI host, waits for exit,
 *              kills the relay/TokiAPI, restores .dev.vars, deletes share-url
 *              and .dev.vars.bak, and exits 0.
 *
 * Any startup error, control-loop error, uncaught exception/rejection, SIGINT,
 * or SIGTERM runs the same cleanup and exits non-zero. If the `.dev.vars`
 * restore cannot be verified, or a stale backup from an earlier crashed run is
 * found, the backup is kept (never deleted) so the operator can recover the
 * original file manually. The relay's known Windows workerd crash
 * (`*** std::terminate()`) is retried once.
 *
 * Env:
 *   TOKIAPI_REPO            default ../cf-ai-gateway
 *   E2E_BROWSER_HOLD_DIR    control directory (default %TEMP%\tokimeki-browser-e2e)
 *   TOKIMEKI_RELAY_PORT     relay port (default 8788; TokiAPI port is fixed at 5173)
 *   E2E_CLI_ENTRY           CLI entry (default packages/cli/dist/index.js)
 *
 * Wait for `ready` before reading `share-url`; the host and relay are live by
 * then. Do not print or log the URL value.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pty from "@homebridge/node-pty-prebuilt-multiarch";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cli = process.env.E2E_CLI_ENTRY
  ? resolve(process.env.E2E_CLI_ENTRY)
  : join(root, "packages/cli/dist/index.js");
const fakeTui = join(root, "scripts/e2e/fake-tui.mjs");
const tokiApiRepo = resolve(process.env.TOKIAPI_REPO ?? join(root, "..", "cf-ai-gateway"));
const tokiApiPort = 5173;
const relayPort = Number(process.env.TOKIMEKI_RELAY_PORT ?? 8788);
const tokiApiBase = `http://127.0.0.1:${tokiApiPort}`;
const relayUrl = `ws://127.0.0.1:${relayPort}`;
const relayHttp = `http://127.0.0.1:${relayPort}`;
/** Must match TokiAPI's BETTER_AUTH_URL origin. */
const jwtIssuer = "http://localhost:5173";
const controlDir = process.env.E2E_BROWSER_HOLD_DIR ?? join(tmpdir(), "tokimeki-browser-e2e");
const devVarsPath = join(tokiApiRepo, ".dev.vars");
const devVarsBackup = join(controlDir, ".dev.vars.bak");
const shareUrlFile = join(controlDir, "share-url");
const F12 = "\x1b[24~";
const startSize = { cols: 120, rows: 40 };
const targetSize = { cols: 40, rows: 80 };

if (!existsSync(cli)) {
  console.error(`CLI entry not found: ${cli}; run npm run build first`);
  process.exit(2);
}
if (!existsSync(fakeTui)) {
  console.error(`fixture not found: ${fakeTui}`);
  process.exit(2);
}
if (!Number.isInteger(relayPort) || relayPort < 1 || relayPort > 65535) {
  console.error("TOKIMEKI_RELAY_PORT must be a TCP port");
  process.exit(2);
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

/** Never let caller TOKIMEKI_* tokens reach the dev servers or the CLI host. */
function scrubServiceEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("TOKIMEKI_")) delete env[key];
  }
  return env;
}

function hostEnv(hostJwt, namespace, session, sessionToken) {
  return {
    ...scrubServiceEnv(),
    TOKIMEKI_RELAY_URL: relayUrl,
    TOKIMEKI_TOKEN: hostJwt,
    TOKIMEKI_NAMESPACE: namespace,
    TOKIMEKI_SESSION: session,
    TOKIMEKI_SESSION_TOKEN: sessionToken,
    TOKIMEKI_TERM: "xterm-256color",
    TOKIMEKI_COLORTERM: "truecolor",
    TOKIMEKI_HEARTBEAT_SECONDS: "10",
    TOKIMEKI_SCROLLBACK_LINES: "1000",
    TOKIMEKI_SNAPSHOT_MAX_BYTES: "262144",
    // The browser check exercises the control-plane resize only.
    TOKIMEKI_P2P: "off",
    TOKIMEKI_WINDOW: "on",
    TOKIMEKI_WINDOW_SIZE: `${startSize.cols}x${startSize.rows}`,
    TOKIMEKI_LOG_VIEW_ROWS: "64",
    TOKIMEKI_INVITE_KEY: "f12",
    TOKIMEKI_LOG_LEVEL: "debug",
    TOKIMEKI_LISTENER_SNAPSHOT_MS: "500",
  };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let tokiApi = null;
let relay = null;
let host = null;
let devVarsOriginal = null;
let devVarsMode = 0;
let cleanupStarted = false;

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function grid(size) {
  return `${size.cols}x${size.rows}`;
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

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

function killTree(child) {
  if (child === null || child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

function spawnService(name, command, args, cwd, logPath) {
  const fd = openSync(logPath, "w", 0o600);
  const child = spawn(command, args, {
    cwd,
    env: scrubServiceEnv(),
    stdio: ["ignore", fd, fd],
    windowsHide: true,
    shell: process.platform === "win32",
    detached: process.platform !== "win32",
  });
  closeSync(fd);
  console.log(`[hold] started ${name} (pid ${child.pid ?? "?"})`);
  return child;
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

function waitForCheck(state, check, timeout, label) {
  if (check()) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      state.waiters.delete(waiter);
      rejectPromise(
        new Error(
          `timed out waiting for ${JSON.stringify(label)}; tail=${JSON.stringify(
            redactText(state.output.slice(-1200)),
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

function waitFor(state, needle, timeout, label = needle) {
  return waitForCheck(state, () => state.output.includes(needle), timeout, label);
}

function waitForLog(state, needle, timeout, label = needle) {
  return waitForCheck(state, () => logIncludes(state.output, needle), timeout, label);
}

/** Only match output produced after `from`. */
function waitForFreshLog(state, from, needle, timeout, label = needle) {
  return waitForCheck(state, () => logIncludes(state.output.slice(from), needle), timeout, label);
}

function waitExit(state, timeout) {
  if (state.exited) return Promise.resolve(state.exit);
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error("process did not exit")), timeout);
    const waiter = () => {
      if (!state.exited) return;
      clearTimeout(timer);
      state.waiters.delete(waiter);
      resolvePromise(state.exit);
    };
    state.waiters.add(waiter);
  });
}

// ---------------------------------------------------------------------------
// Environment / service setup
// ---------------------------------------------------------------------------

function assertPortFree(port, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer();
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") {
        rejectPromise(
          new Error(
            `${label} port ${port} is already in use; stop the existing process before running this helper`,
          ),
        );
        return;
      }
      rejectPromise(new Error(`${label} port probe failed: ${error.message}`));
    });
    server.once("listening", () => {
      server.close(() => resolvePromise());
    });
    server.listen(port, "127.0.0.1");
  });
}

function prepareControlDir() {
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  if (existsSync(devVarsBackup)) {
    throw new Error(
      `stale .dev.vars backup found at ${devVarsBackup}; a previous run may have crashed. ` +
        "Restore .dev.vars manually and remove the backup before rerunning",
    );
  }
  for (const name of [
    "ready",
    "resized",
    "resize",
    "stop",
    "share-url",
    "tokiapi.log",
    "relay.log",
    "relay-retry.log",
    "migrate.log",
  ]) {
    rmSync(join(controlDir, name), { force: true });
  }
}

function backupAndPointDevVars() {
  if (!existsSync(devVarsPath)) {
    throw new Error(`.dev.vars not found at ${devVarsPath}`);
  }
  devVarsOriginal = readFileSync(devVarsPath);
  devVarsMode = statSync(devVarsPath).mode & 0o777;
  writeFileSync(devVarsBackup, devVarsOriginal, { mode: 0o600 });
  try {
    chmodSync(devVarsBackup, 0o600);
  } catch {
    // Windows does not enforce POSIX modes.
  }
  const text = devVarsOriginal.toString("utf8");
  const line = `TOKIMEKI_RELAY_URL=${relayUrl}`;
  const next = /^TOKIMEKI_RELAY_URL=.*$/m.test(text)
    ? text.replace(/^TOKIMEKI_RELAY_URL=.*$/m, line)
    : `${text}${text.endsWith("\n") ? "" : "\n"}${line}\n`;
  writeFileSync(devVarsPath, next, { mode: 0o600 });
  console.log("[hold] .dev.vars backed up 0600; TOKIMEKI_RELAY_URL pointed at the local relay");
}

function restoreDevVars() {
  if (devVarsOriginal === null) return;
  writeFileSync(devVarsPath, devVarsOriginal);
  try {
    chmodSync(devVarsPath, devVarsMode);
  } catch {
    // Windows does not enforce POSIX modes.
  }
  const restored = readFileSync(devVarsPath);
  if (!restored.equals(devVarsOriginal)) {
    throw new Error("restored .dev.vars does not match the backup");
  }
  console.log("[hold] .dev.vars restored byte-identically");
}

function runMigrations() {
  const logPath = join(controlDir, "migrate.log");
  const fd = openSync(logPath, "w", 0o600);
  const result = spawnSync("npm", ["run", "db:migrate"], {
    cwd: tokiApiRepo,
    env: scrubServiceEnv(),
    stdio: ["ignore", fd, fd],
    windowsHide: true,
    shell: process.platform === "win32",
  });
  closeSync(fd);
  if (result.status !== 0) {
    throw new Error(`TokiAPI db:migrate failed (status ${result.status}); see ${logPath}`);
  }
  console.log("[hold] TokiAPI local D1 migrations applied");
}

async function waitForHttp(url, validate, timeout, child, label) {
  const deadline = Date.now() + timeout;
  let last = "not attempted";
  while (Date.now() < deadline) {
    if (child !== null && child.exitCode !== null) {
      throw new Error(`${label}: service exited with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(url);
      if (!response.ok) {
        last = `HTTP ${response.status}`;
      } else {
        const body = await response.json().catch(() => null);
        if (validate === undefined || validate(body)) return body;
        last = "unexpected body";
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }
  throw new Error(`${label} is not ready at ${url}: ${last}`);
}

function logContains(path, needle) {
  try {
    return readFileSync(path, "utf8").includes(needle);
  } catch {
    return false;
  }
}

async function startRelayWithRetry() {
  const args = [
    "wrangler",
    "dev",
    "--config",
    "wrangler.jsonc",
    "--port",
    String(relayPort),
    "--ip",
    "127.0.0.1",
    "--var",
    `TOKIMEKI_JWT_JWKS_URL:${tokiApiBase}/api/tokimeki/jwks.json`,
    "--var",
    `TOKIMEKI_JWT_ISSUER:${jwtIssuer}`,
    "--var",
    "TOKIMEKI_JWT_ALLOW_HTTP:1",
    "--var",
    "TOKIMEKI_LOG_LEVEL:debug",
  ];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const logPath = join(controlDir, attempt === 1 ? "relay.log" : "relay-retry.log");
    relay = spawnService("relay", "npx", args, root, logPath);
    try {
      await waitForHttp(
        `${relayHttp}/healthz`,
        (body) => body?.ok === true,
        45_000,
        relay,
        "relay /healthz",
      );
      return;
    } catch (error) {
      const crashed = relay.exitCode !== null || logContains(logPath, "std::terminate");
      killTree(relay);
      relay = null;
      if (attempt === 2 || !crashed) throw error;
      console.error("[hold] relay workerd crashed (known Windows workerd flake); retrying once");
    }
  }
}

async function jsonFetch(path, init = {}) {
  const response = await fetch(`${tokiApiBase}${path}`, init);
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Non-JSON error body.
  }
  return { response, body };
}

async function startHost() {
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
  const inviteUrl = anon.body.inviteUrl;
  if (
    typeof hostJwt !== "string" ||
    typeof namespace !== "string" ||
    typeof session !== "string" ||
    typeof inviteUrl !== "string"
  ) {
    throw new Error("anon-host returned incomplete credentials");
  }
  const sessionToken = randomBytes(32).toString("base64url");
  addSecret(hostJwt);
  addSecret(inviteUrl);
  addSecret(sessionToken);
  const codeIndex = inviteUrl.indexOf("#t-");
  if (codeIndex >= 0) addSecret(inviteUrl.slice(codeIndex + 3));

  writeFileSync(shareUrlFile, `${inviteUrl}\n`, { mode: 0o600 });
  try {
    chmodSync(shareUrlFile, 0o600);
  } catch {
    // Windows does not enforce POSIX modes.
  }

  host = startPty(
    "host",
    ["run", "--", process.execPath, fakeTui],
    hostEnv(hostJwt, namespace, session, sessionToken),
    140,
    40,
  );
  await waitFor(host, "TOKIMEKI_E2E_READY", 90_000, "host PTY ready");
  await waitForLog(host, "relay=ready", 60_000, "host relay ready");
  await waitForLog(host, `SIZE=${grid(startSize)}`, 60_000, "host fixed grid");
  console.log(`[hold] CLI host running at ${grid(startSize)}`);
}

function writeReadyMarker() {
  const marker = {
    controlDir,
    urlFile: shareUrlFile,
    hostPid: host?.child.pid ?? null,
    tokiApiPid: tokiApi?.pid ?? null,
    relayPid: relay?.pid ?? null,
    readyAt: new Date().toISOString(),
  };
  const tmp = join(controlDir, "ready.tmp");
  writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(controlDir, "ready"));
}

// ---------------------------------------------------------------------------
// Resize driver (F12 -> 5 -> m -> Enter)
// ---------------------------------------------------------------------------

async function applyResize() {
  if (host === null) throw new Error("CLI host is not running");
  console.log("[hold] resize requested; applying 40x80 through the F12 menu");

  const menuFrom = host.output.length;
  host.child.write(F12);
  await waitForFreshLog(host, menuFrom, "TOKIMEKI CONNECTION", 20_000, "connection menu");
  // Item 5 is Resize hosted window: status, token, copy config, debug log, resize.
  host.child.write("5");
  await waitForFreshLog(host, menuFrom, "TOKIMEKI WINDOW SIZE", 10_000, "resize editor");
  const presetFrom = host.output.length;
  host.child.write("m");
  await waitForFreshLog(
    host,
    presetFrom,
    `current: ${targetSize.cols} x ${targetSize.rows}`,
    10_000,
    "m preset",
  );
  const applyFrom = host.output.length;
  host.child.write("\r");
  await waitForFreshLog(host, applyFrom, `applied ${grid(targetSize)}`, 30_000, "resize applied");
  // Fixed hosts keep the size page open after Enter; close the banner so a
  // later `resize` trigger starts from the closed state.
  host.child.write(F12);
  await sleep(300);
  console.log(`[hold] resize applied: ${grid(targetSize)}`);
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

/**
 * Delete the files this run created that carry secrets.
 *
 * The `.dev.vars` backup is only deleted after a verified restore (or when
 * this run never took one). A stale backup from an earlier crash, or a backup
 * whose restore failed, is kept so the operator can still recover the
 * original file. The share-url file is always ours and always deleted.
 */
function removeSecretFiles(options = {}) {
  const { keepDevVarsBackup = false } = options;
  rmSync(shareUrlFile, { force: true });
  if (!keepDevVarsBackup) rmSync(devVarsBackup, { force: true });
  rmSync(join(controlDir, "resize"), { force: true });
  rmSync(join(controlDir, "stop"), { force: true });
}

async function cleanup(code) {
  if (cleanupStarted) return;
  cleanupStarted = true;
  console.log("[hold] cleaning up");
  let exitCode = code;
  try {
    if (host !== null && !host.exited) {
      try {
        host.child.write("\u0003");
      } catch {
        // PTY already gone.
      }
      await waitExit(host, 8_000).catch(() => undefined);
      if (!host.exited) {
        try {
          host.child.kill();
        } catch {
          // Already gone.
        }
      }
    }
  } finally {
    killTree(relay);
    killTree(tokiApi);
    let keepDevVarsBackup = false;
    if (devVarsOriginal === null && existsSync(devVarsBackup)) {
      // This run never edited .dev.vars; the backup belongs to an earlier
      // crashed run (prepareControlDir already refused to start from it).
      // Never delete the operator's only recovery copy.
      keepDevVarsBackup = true;
      console.error(
        `[hold] kept the stale .dev.vars backup at ${devVarsBackup}; ` +
          "restore it manually and delete it before rerunning",
      );
    } else {
      try {
        restoreDevVars();
      } catch (error) {
        keepDevVarsBackup = devVarsOriginal !== null && existsSync(devVarsBackup);
        console.error(
          `[hold] ERROR restoring .dev.vars: ${redactText(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
        if (keepDevVarsBackup) {
          console.error(
            `[hold] kept the .dev.vars backup at ${devVarsBackup}; restore it manually`,
          );
        }
        if (exitCode === 0) exitCode = 1;
      }
    }
    try {
      removeSecretFiles({ keepDevVarsBackup });
    } catch (error) {
      console.error(
        `[hold] ERROR deleting temp secrets: ${redactText(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
      if (exitCode === 0) exitCode = 1;
    }
    console.log("[hold] cleanup complete");
    process.exit(exitCode);
  }
}

// ---------------------------------------------------------------------------
// Control loop
// ---------------------------------------------------------------------------

async function controlLoop() {
  const stopFile = join(controlDir, "stop");
  const resizeFile = join(controlDir, "resize");
  const resizedFile = join(controlDir, "resized");
  for (;;) {
    await sleep(200);
    if (host?.exited) {
      throw new Error("CLI host exited unexpectedly");
    }
    if (existsSync(stopFile)) {
      rmSync(stopFile, { force: true });
      console.log("[hold] stop requested");
      await cleanup(0);
      return;
    }
    if (existsSync(resizeFile)) {
      rmSync(resizeFile, { force: true });
      await applyResize();
      const tmp = join(controlDir, "resized.tmp");
      writeFileSync(
        tmp,
        `${JSON.stringify({ ok: true, size: grid(targetSize), at: new Date().toISOString() })}\n`,
        { mode: 0o600 },
      );
      renameSync(tmp, resizedFile);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  await assertPortFree(tokiApiPort, "TokiAPI");
  await assertPortFree(relayPort, "relay");
  prepareControlDir();
  console.log(`[hold] control directory: ${controlDir}`);
  console.log(`[hold] share URL file: ${shareUrlFile}`);
  backupAndPointDevVars();
  runMigrations();

  tokiApi = spawnService(
    "TokiAPI",
    "npm",
    ["run", "dev", "--", "--port", String(tokiApiPort), "--host", "127.0.0.1"],
    tokiApiRepo,
    join(controlDir, "tokiapi.log"),
  );
  const config = await waitForHttp(
    `${tokiApiBase}/api/config`,
    (body) => body?.tokimekiEnabled === true,
    120_000,
    tokiApi,
    "TokiAPI /api/config",
  );
  const configuredRelay = config?.tokimekiRelayUrl;
  if (typeof configuredRelay === "string" && configuredRelay.trim().length > 0) {
    const normalized = configuredRelay
      .trim()
      .replace(/\/+$/, "")
      .replace(/^https:/, "wss:")
      .replace(/^http:/, "ws:");
    if (normalized !== relayUrl) {
      throw new Error(
        `TokiAPI is configured for relay ${normalized}, expected ${relayUrl}; ` +
          "check the .dev.vars rewrite",
      );
    }
  }
  await waitForHttp(
    `${tokiApiBase}/api/tokimeki/jwks.json`,
    (body) => Array.isArray(body?.keys) && body.keys.length > 0,
    30_000,
    tokiApi,
    "TokiAPI JWKS",
  );
  console.log("[hold] TokiAPI ready");

  await startRelayWithRetry();
  console.log(`[hold] relay ready at ${relayUrl}`);

  await startHost();
  writeReadyMarker();
  console.log('[hold] READY: write "resize" or "stop" into the control directory');
  await controlLoop();
}

process.on("SIGINT", () => {
  console.log("[hold] SIGINT");
  void cleanup(130);
});
process.on("SIGTERM", () => {
  console.log("[hold] SIGTERM");
  void cleanup(143);
});
// Errors raised outside the main promise (child event handlers, stray
// rejections) must still restore .dev.vars and delete the share URL.
process.on("uncaughtException", (error) => {
  console.error(
    `[hold] UNCAUGHT: ${redactText(error instanceof Error ? error.message : String(error))}`,
  );
  void cleanup(1);
});
process.on("unhandledRejection", (reason) => {
  console.error(`[hold] UNHANDLED REJECTION: ${redactText(String(reason))}`);
  void cleanup(1);
});

main().catch(async (error) => {
  console.error(
    `[hold] FAILED: ${redactText(error instanceof Error ? error.message : String(error))}`,
  );
  await cleanup(1);
});
