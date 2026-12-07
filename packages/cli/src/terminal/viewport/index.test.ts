import { describe, expect, it } from "vitest";

import { TerminalMirror } from "../mirror.js";
import { ModeTracker } from "../mode-tracker.js";
import { LocalViewport } from "./index.js";
import type { MenuAction, MenuModel, ResizeEditorOptions } from "./menu.js";

function createStream(): { stream: NodeJS.WriteStream; text: () => string } {
  let text = "";
  const stream = {
    isTTY: true,
    columns: 100,
    rows: 30,
    write(chunk: string | Uint8Array): boolean {
      text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    },
    once(): void {},
    on(): void {},
    removeListener(): void {},
  } as unknown as NodeJS.WriteStream;
  return { stream, text: () => text };
}

const F11 = "\x1b[23~";
const F12 = "\x1b[24~";

function model(items: MenuModel["items"]): MenuModel {
  return {
    title: "TOKIMEKI CONNECTION",
    lines: ["session: demo"],
    items,
  };
}

describe("LocalViewport local menu and banner log page", () => {
  it("intercepts F12, consumes modal keys, copies, and resumes normal input", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream, text } = createStream();
    const sent: string[] = [];
    const actions: MenuAction[] = [];
    const revealStates: boolean[] = [];
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 0,
      status: {
        role: "host",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
        inviteHint: "f12:menu",
      },
      menu: {
        key: "f12",
        role: "host",
        getModel: ({ revealToken }) => {
          revealStates.push(revealToken);
          return {
            title: "TOKIMEKI CONNECTION",
            lines: ["session: demo", `token: ${revealToken ? "secret-token" : "secr…oken"}`],
            items: [
              { id: "status", label: "Refresh status" },
              { id: "show-token", label: "Show/hide token" },
              { id: "copy-config", label: "Copy config" },
              { id: "reconnect", label: "Reconnect" },
            ],
          };
        },
        onAction: (action) => actions.push(action),
        copyText: '{"v":1}',
      },
      onInput: (data) => sent.push(new TextDecoder().decode(data)),
    });
    try {
      viewport.start();
      viewport.handleInput(Buffer.from(`a${F12}`));
      expect(sent).toEqual(["a"]);
      expect(text()).toContain("TOKIMEKI CONNECTION");
      expect(text()).toContain("session: demo");
      expect(text()).toContain("secr…oken");

      viewport.handleInput(Buffer.from("s"));
      expect(text()).toContain("secret-token");
      expect(revealStates.at(-1)).toBe(true);

      viewport.handleInput(Buffer.from("c"));
      expect(sent).toEqual(["a"]);
      expect(text()).toContain("\x1b]52;c;");
      expect(text()).toContain(Buffer.from('{"v":1}', "utf8").toString("base64"));

      viewport.handleInput(Buffer.from("4"));
      expect(actions).toEqual([{ type: "reconnect" }]);

      viewport.handleInput(Buffer.from("b"));
      expect(sent).toEqual(["a", "b"]);
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("closes the menu without forwarding Esc or menu bytes", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream } = createStream();
    const sent: string[] = [];
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 0,
      status: {
        role: "viewer",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "viewer",
        getModel: () => model([{ id: "status", label: "Refresh" }]),
        onAction: () => {},
        copyText: "{}",
      },
      onInput: (data) => sent.push(new TextDecoder().decode(data)),
    });
    try {
      viewport.start();
      viewport.handleInput(Buffer.from(`${F12}z`));
      expect(sent).toEqual([]);
      viewport.handleInput(Buffer.from("\x1b"));
      expect(sent).toEqual([]);
      viewport.handleInput(Buffer.from("q"));
      expect(sent).toEqual(["q"]);
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("forwards F11 and d to the hosted program while the banner is closed", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream } = createStream();
    const sent: string[] = [];
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 50,
      status: {
        role: "viewer",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "viewer",
        getModel: () => model([{ id: "debug-log", label: "Debug log" }]),
        onAction: () => {},
        copyText: "{}",
      },
      onInput: (data) => sent.push(new TextDecoder().decode(data)),
    });
    try {
      viewport.start();
      viewport.appendLog("line-0");
      viewport.handleInput(Buffer.from(F11));
      expect(sent).toEqual([F11]);
      viewport.handleInput(Buffer.from("d"));
      expect(sent).toEqual([F11, "d"]);
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("opens the banner log page from d and pages through it locally", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream, text } = createStream();
    const sent: string[] = [];
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 50,
      status: {
        role: "host",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "host",
        getModel: () => model([{ id: "debug-log", label: "Debug log" }]),
        onAction: () => {},
        copyText: "{}",
      },
      onInput: (data) => sent.push(new TextDecoder().decode(data)),
    });
    try {
      viewport.start();
      for (let index = 0; index < 40; index += 1) viewport.appendLog(`line-${index}`);
      viewport.handleInput(Buffer.from(F12));
      viewport.handleInput(Buffer.from("d"));
      expect(text()).toContain("TOKIMEKI  debug log");
      expect(text()).toContain("line-39");
      expect(sent).toEqual([]);

      // New log lines refresh the open page instead of the main screen.
      const beforeAppend = text().length;
      viewport.appendLog("fresh line");
      expect(text().slice(beforeAppend)).toContain("fresh line");

      const beforePageUp = text().length;
      viewport.handleInput(Buffer.from("\x1b[5~"));
      const older = text().slice(beforePageUp);
      expect(older).toContain("line-0");
      expect(older).toContain("page 1/2");

      // F11 is consumed while the banner is open and does not switch pages.
      const beforeF11 = text().length;
      viewport.handleInput(Buffer.from(F11));
      expect(text().slice(beforeF11)).toBe("");
      expect(sent).toEqual([]);

      // Esc returns to the menu; F12 closes the banner entirely.
      const beforeBack = text().length;
      viewport.handleInput(Buffer.from("\x1b"));
      expect(text().slice(beforeBack)).toContain("TOKIMEKI CONNECTION");

      viewport.handleInput(Buffer.from(F12));
      viewport.handleInput(Buffer.from("q"));
      expect(sent).toEqual(["q"]);
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("pages the log with the real terminal size when the keys share one chunk", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream, text } = createStream(); // 100x30 locally
    const sent: string[] = [];
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 50,
      status: {
        role: "host",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "host",
        getModel: () => model([{ id: "debug-log", label: "Debug log" }]),
        onAction: () => {},
        copyText: "{}",
      },
      onInput: (data) => sent.push(new TextDecoder().decode(data)),
    });
    try {
      viewport.start();
      for (let index = 0; index < 60; index += 1) viewport.appendLog(`line-${index}`);
      // The viewport has never repainted the banner before this chunk, so the
      // controller must take the page height from the real local size.
      viewport.handleInput(Buffer.from(`${F12}d\x1b[5~`));
      expect(text()).toContain("line-14");
      expect(text()).toContain("page 2/3");
      expect(sent).toEqual([]);
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("renders the share page and returns to the menu without forwarding input", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream, text } = createStream();
    const sent: string[] = [];
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 0,
      status: {
        role: "host",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "host",
        getModel: () =>
          model([
            { id: "status", label: "Refresh" },
            { id: "share-qr", label: "Show share QR / URL" },
          ]),
        onAction: () => {},
        copyText: "{}",
        sharePage: {
          lines: ({ innerWidth, maxRows }) => [
            "TOKIMEKI SHARE",
            "web: https://tokiapi.app/#t-code123",
            `inner=${innerWidth} max=${maxRows}`,
            "q/Esc back",
          ],
        },
      },
      onInput: (data) => sent.push(new TextDecoder().decode(data)),
    });
    try {
      viewport.start();
      viewport.handleInput(Buffer.from(F12));
      expect(text()).toContain("TOKIMEKI CONNECTION");
      viewport.handleInput(Buffer.from("q"));
      expect(text()).toContain("TOKIMEKI SHARE");
      expect(text()).toContain("web: https://tokiapi.app/#t-code123");
      // 100x30 local stream -> menuInnerWidth 96, maxRows 28.
      expect(text()).toContain("inner=96 max=28");

      viewport.handleInput(Buffer.from("x"));
      expect(sent).toEqual([]);

      const beforeBack = text().length;
      viewport.handleInput(Buffer.from("\x1b"));
      expect(text().slice(beforeBack)).toContain("TOKIMEKI CONNECTION");

      // The menu item opens the same page.
      const beforeItem = text().length;
      viewport.handleInput(Buffer.from("2"));
      expect(text().slice(beforeItem)).toContain("TOKIMEKI SHARE");

      viewport.handleInput(Buffer.from("q"));
      viewport.handleInput(Buffer.from(F12));
      viewport.handleInput(Buffer.from("z"));
      expect(sent).toEqual(["z"]);
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("ignores resize results after the banner is closed", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream, text } = createStream();
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 0,
      status: {
        role: "host",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "host",
        getModel: () =>
          model([
            { id: "status", label: "Refresh" },
            { id: "resize", label: "Resize hosted window" },
          ]),
        onAction: () => {},
        copyText: "{}",
        resize: { cols: 100, rows: 30, policy: "fixed", fixed: true },
      },
      onInput: () => {},
    });
    try {
      viewport.start();
      viewport.handleInput(Buffer.from(F12));
      viewport.handleInput(Buffer.from("\x1b"));
      const before = text().length;
      viewport.setMenuResizeResult("applied 100x30 · 1 live · 0 reconnecting");
      // Closing writes no synchronous repaint, so the hint would appear here.
      expect(text().slice(before)).not.toContain("applied 100x30");
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("keeps the fixed size page open and shows the session's resize result", () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream, text } = createStream();
    const sent: string[] = [];
    const actions: MenuAction[] = [];
    const resize: ResizeEditorOptions = {
      cols: 100,
      rows: 30,
      policy: "latest",
      fixed: true,
    };
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 0,
      status: {
        role: "host",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "host",
        getModel: () =>
          model([
            { id: "status", label: "Refresh" },
            { id: "resize", label: "Resize hosted window" },
          ]),
        onAction: (action) => actions.push(action),
        copyText: "{}",
        resize,
      },
      onInput: (data) => sent.push(new TextDecoder().decode(data)),
    });
    try {
      viewport.start();
      viewport.handleInput(Buffer.from(F12));
      viewport.handleInput(Buffer.from("2")); // resize item
      viewport.handleInput(Buffer.from("\r"));
      expect(actions).toEqual([{ type: "resize", cols: 100, rows: 30 }]);
      // The menu tree is still open on the size page.
      expect(text()).toContain("TOKIMEKI WINDOW SIZE");

      const beforeResult = text().length;
      viewport.setMenuResizeResult("applied 100x30 · 1 live · 1 reconnecting");
      expect(text().slice(beforeResult)).toContain("applied 100x30 · 1 live · 1 reconnecting");
      expect(sent).toEqual([]);
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });

  it("closes the menu before announcing a non-fixed resize", async () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const tracker = new ModeTracker();
    const { stream, text } = createStream();
    const actions: MenuAction[] = [];
    const viewport = new LocalViewport({
      mirror,
      tracker,
      stdout: stream,
      logViewRows: 0,
      status: {
        role: "host",
        session: "demo",
        relayState: "ready",
        viewers: 0,
        transport: "relay",
      },
      menu: {
        key: "f12",
        role: "host",
        getModel: () =>
          model([
            { id: "status", label: "Refresh" },
            { id: "resize", label: "Resize hosted window" },
          ]),
        onAction: (action) => actions.push(action),
        copyText: "{}",
        resize: { cols: 80, rows: 24, policy: "latest", fixed: false },
      },
      onInput: () => {},
    });
    try {
      viewport.start();
      viewport.handleInput(Buffer.from(F12));
      const before = text().length;
      viewport.handleInput(Buffer.from("2"));
      viewport.handleInput(Buffer.from("\r"));
      expect(actions).toEqual([{ type: "resize", cols: 80, rows: 24 }]);
      // The banner is gone and the main viewport repaints on the next frame.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(text().slice(before)).toContain("view:fit");
    } finally {
      viewport.restoreSync();
      mirror.dispose();
    }
  });
});
