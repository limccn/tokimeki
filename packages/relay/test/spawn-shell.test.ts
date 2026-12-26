import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  connectWorker,
  helloFor,
  MASTER_TOKEN,
  openListener,
  openViewer,
  SESSION_TOKEN,
} from "./helpers";

describe("SessionDurableObject spawn-shell routing", () => {
  it("preserves capabilities.spawn in welcome and peer-joined", async () => {
    const sessionId = "spawn-caps-echo";
    const host = await connectWorker(sessionId, {
      hostToken: MASTER_TOKEN,
      token: SESSION_TOKEN,
    });
    host.send(
      helloFor(sessionId, "host", "host-1", {
        capabilities: {
          display: { modes: ["fixed-grid"], fixed: { cols: 120, rows: 40 }, resize: 1 },
          spawn: {
            version: 1,
            enabled: true,
            maxChildren: 4,
            shells: ["default", "zsh", "bash"],
            cwdModes: ["inherit", "home"],
          },
        },
      }),
    );
    const hostWelcome = await host.waitForType("welcome");
    expect((hostWelcome.capabilities as Record<string, unknown>).spawn).toEqual({ version: 1 });

    const viewer = await openViewer(sessionId, "viewer-1");
    const viewerWelcome = viewer.controls.find((entry) => entry.type === "welcome");
    expect(viewerWelcome).toBeDefined();
    const clients = (viewerWelcome?.clients ?? []) as Array<Record<string, unknown>>;
    const hostInfo = clients.find((entry) => entry.clientId === "host-1");
    expect(hostInfo?.capabilities).toMatchObject({
      display: { modes: ["fixed-grid"], fixed: { cols: 120, rows: 40 }, resize: 1 },
      spawn: {
        version: 1,
        enabled: true,
        maxChildren: 4,
        shells: ["default", "zsh", "bash"],
        cwdModes: ["inherit", "home"],
      },
    });

    host.close();
    viewer.close();
  });

  it("stamps authenticated viewer from, unicasts result only to requester, and blocks listeners", async () => {
    const sessionId = "spawn-unicast-routing";
    const host = await connectWorker(sessionId, {
      hostToken: MASTER_TOKEN,
      token: SESSION_TOKEN,
    });
    host.send(
      helloFor(sessionId, "host", "host-1", {
        capabilities: { spawn: { version: 1, enabled: true, maxChildren: 4, shells: ["default"] } },
      }),
    );
    await host.waitForType("welcome");

    const stub = env.SESSIONS.get(env.SESSIONS.idFromName(sessionId));
    await runInDurableObject(stub, (_instance: unknown, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE session_meta SET max_clients = 10");
    });

    const viewer1 = await openViewer(sessionId, "viewer-1");
    const viewer2 = await openViewer(sessionId, "viewer-2");
    const listener = await openListener(sessionId, "listener-1");

    // Listener must be rejected if it attempts spawn-shell.
    listener.send({
      v: 1,
      type: "spawn-shell",
      requestId: "req-listener",
      shell: "default",
      cwd: "inherit",
    });
    const listenerErr = await listener.waitForType("error");
    expect(listenerErr.code).toBe("invalid_role");

    // Viewer-1 tries to spoof `from: "viewer-2"`, relay must overwrite with `"viewer-1"`.
    viewer1.send({
      v: 1,
      type: "spawn-shell",
      requestId: "req-v1",
      from: "viewer-2",
      shell: "default",
      cwd: "inherit",
      label: "dev shell",
    });
    const forwarded = await host.waitForType("spawn-shell");
    expect(forwarded).toMatchObject({
      type: "spawn-shell",
      requestId: "req-v1",
      from: "viewer-1",
      shell: "default",
      cwd: "inherit",
      label: "dev shell",
    });

    // Host must not be allowed to deliver spawn-shell-result to a listener.
    host.send({
      v: 1,
      type: "spawn-shell-result",
      requestId: "req-v1",
      to: "listener-1",
      ok: true,
      session: "alice.dev-sh-1",
      code: "2356789abcdefghj",
    });
    const badTargetErr = await host.waitForType("error");
    expect(badTargetErr.code).toBe("invalid_role");

    // Viewer cannot forge spawn-shell-result.
    viewer2.send({
      v: 1,
      type: "spawn-shell-result",
      requestId: "req-v1",
      to: "viewer-1",
      ok: true,
      session: "alice.dev-sh-1",
      code: "2356789abcdefghj",
    });
    const forgeErr = await viewer2.waitForType("error");
    expect(forgeErr.code).toBe("invalid_role");

    // Host replies unicast to viewer-1.
    host.send({
      v: 1,
      type: "spawn-shell-result",
      requestId: "req-v1",
      to: "viewer-1",
      ok: true,
      session: "alice.dev-sh-1",
      code: "2356789abcdefghj",
      webUrl: "https://tokiapi.app/#t-2356789abcdefghj",
      mode: "viewer",
      passcodeRequired: true,
      expiresAt: "2026-12-26T00:00:00.000Z",
    });
    const result = await viewer1.waitForType("spawn-shell-result");
    expect(result).toMatchObject({
      type: "spawn-shell-result",
      requestId: "req-v1",
      to: "viewer-1",
      ok: true,
      session: "alice.dev-sh-1",
      code: "2356789abcdefghj",
      passcodeRequired: true,
    });

    // Verify viewer-2 and listener never received the invite code.
    expect(viewer2.controls.some((entry) => entry.type === "spawn-shell-result")).toBe(false);
    expect(listener.controls.some((entry) => entry.type === "spawn-shell-result")).toBe(false);

    // Per-viewer throttle: immediate second request gets rate_limited result.
    viewer1.send({
      v: 1,
      type: "spawn-shell",
      requestId: "req-v1-burst",
      shell: "default",
      cwd: "inherit",
    });
    const throttled = await viewer1.waitFor(
      (entry) => entry.type === "spawn-shell-result" && entry.requestId === "req-v1-burst",
    );
    expect(throttled).toMatchObject({ ok: false, error: "rate_limited" });

    host.close();
    viewer1.close();
    viewer2.close();
    listener.close();
  });

  it("preserves viewer fragmentation/tunnel capabilities in peer-joined and strips viewer spawn", async () => {
    const session = "peer-caps-1";
    const host = await connectWorker(session, {
      hostToken: MASTER_TOKEN,
      token: SESSION_TOKEN,
    });
    host.send(
      helloFor(session, "host", "host-1", {
        capabilities: {
          spawn: {
            enabled: true,
            maxChildren: 4,
            shells: [
              "default",
              "bash",
              "zsh",
              "fish",
              "sh",
              "pwsh",
              "powershell",
              "cmd",
              "extra-9",
            ],
            cwdModes: ["inherit", "home", "extra-3"],
          },
        },
      }),
    );
    await host.waitForType("welcome");

    const viewer = await connectWorker(session, { token: SESSION_TOKEN });
    viewer.send(
      helloFor(session, "viewer", "viewer-1", {
        capabilities: {
          transports: {
            modes: ["p2p-direct", "relay"],
            fragmentation: { version: 1, maxFrameBytes: 16384, maxMessageBytes: 1048576 },
          },
          tunnel: {
            version: 1,
            arq: "selective-repeat",
            fec: ["none", "xor"],
            crypto: "aes-256-gcm",
            keyMode: "session-token",
            maxFrameSize: 16384,
          },
          spawn: {
            enabled: true,
            maxChildren: 8,
            shells: ["bash"],
            cwdModes: ["inherit"],
          },
        },
      }),
    );
    const welcome = await viewer.waitForType("welcome");
    const clients = welcome.clients as Array<{
      clientId: string;
      capabilities?: { spawn?: { shells?: string[]; cwdModes?: string[] } };
    }>;
    const hostClient = clients.find((c) => c.clientId === "host-1");
    expect(hostClient?.capabilities?.spawn?.shells).toHaveLength(8);
    expect(hostClient?.capabilities?.spawn?.cwdModes).toHaveLength(2);
    const viewerClient = clients.find((c) => c.clientId === "viewer-1");
    expect(viewerClient?.capabilities?.spawn).toBeUndefined();

    const joined = await host.waitForType("peer-joined");
    expect(joined.capabilities).toMatchObject({
      transports: {
        modes: ["p2p-direct", "relay"],
        fragmentation: { version: 1, maxFrameBytes: 16384, maxMessageBytes: 1048576 },
      },
      tunnel: {
        version: 1,
        arq: "selective-repeat",
        fec: ["none", "xor"],
        crypto: "aes-256-gcm",
        keyMode: "session-token",
        maxFrameSize: 16384,
      },
    });
    expect((joined.capabilities as { spawn?: unknown })?.spawn).toBeUndefined();

    host.close();
    viewer.close();
  });
});
