import { afterEach, describe, expect, it } from "vitest";

import { TerminalMirror } from "../mirror.js";
import { ViewportRenderer, type ViewportStatus } from "./renderer.js";

const created: Array<{ renderer: ViewportRenderer; mirror: TerminalMirror }> = [];

function createStream(
  cols: number,
  rows: number,
): {
  stream: NodeJS.WriteStream;
  text: () => string;
} {
  let text = "";
  const stream = {
    isTTY: true,
    columns: cols,
    rows,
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

function status(overrides: Partial<ViewportStatus> = {}): ViewportStatus {
  return {
    role: "host",
    session: "demo-session",
    relayState: "ready",
    viewers: 2,
    transport: "relay",
    ...overrides,
  };
}

function createRenderer(
  cols: number,
  rows: number,
  logical: { cols: number; rows: number },
  logViewRows: number,
  cursorVisible = true,
): { renderer: ViewportRenderer; mirror: TerminalMirror; text: () => string } {
  const mirror = new TerminalMirror({
    cols: logical.cols,
    rows: logical.rows,
    scrollback: 20,
  });
  const { stream, text } = createStream(cols, rows);
  const renderer = new ViewportRenderer({
    mirror,
    stdout: stream,
    logical,
    logViewRows,
    status: status(),
    isCursorVisible: () => cursorVisible,
  });
  created.push({ renderer, mirror });
  return { renderer, mirror, text };
}

afterEach(() => {
  for (const entry of created.splice(0)) {
    entry.renderer.dispose();
    entry.mirror.dispose();
  }
});

describe("ViewportRenderer", () => {
  it("buffers output until start so the startup banner is not overwritten", async () => {
    const { renderer, mirror, text } = createRenderer(100, 30, { cols: 40, rows: 3 }, 0);
    mirror.write(new TextEncoder().encode("early output"));
    await mirror.flush();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(text()).toBe("");

    renderer.start();
    expect(text()).toContain("early output");
  });

  it("renders the fixed grid centered with a reverse-video status bar", async () => {
    const { renderer, mirror, text } = createRenderer(100, 30, { cols: 10, rows: 3 }, 0);
    mirror.write(new TextEncoder().encode("hello"));
    await mirror.flush();
    renderer.start();

    const output = text();
    expect(output).toContain("hello");
    expect(output).toContain("\x1b[7m");
    expect(output).toContain("view:fit");
    expect(output).toContain("viewers=2");
    expect(output).toContain("session=demo-session");
    expect(output).not.toContain("session-token");
  });

  it("keeps the main screen rectangular on wide terminals and never paints logs", () => {
    const { renderer, text } = createRenderer(140, 50, { cols: 10, rows: 3 }, 8);
    renderer.start();
    renderer.appendLog("debug line 1");
    renderer.renderNow();

    const frame = renderer.layout.frame;
    expect(frame.mode).toBe("narrow");
    expect(frame.logPanel).toBeNull();
    expect(frame.cornerViewport).toBeNull();
    expect(frame.viewport).toEqual({ x: 0, y: 0, cols: 140, rows: 49 });
    expect(frame.mergedViewport).toEqual({ x: 0, y: 0, cols: 140, rows: 49 });
    expect(text()).not.toContain("debug line 1");
    expect(text()).toContain("tokimeki");
  });

  it("does not re-enable the corner layout after a resize", () => {
    const { renderer } = createRenderer(100, 30, { cols: 10, rows: 3 }, 8);
    renderer.start();
    expect(renderer.layout.frame.mode).toBe("narrow");
    renderer.resize({ cols: 140, rows: 50 });
    expect(renderer.layout.frame.mode).toBe("narrow");
    expect(renderer.layout.frame.logPanel).toBeNull();
    renderer.resize({ cols: 119, rows: 30 });
    expect(renderer.layout.frame.mode).toBe("narrow");
  });

  it("exposes paged queries over the log ring", () => {
    const { renderer } = createRenderer(100, 30, { cols: 10, rows: 3 }, 100);
    for (let index = 0; index < 40; index += 1) renderer.appendLog(`line-${index}`);
    expect(renderer.logCapacity).toBe(100);
    expect(renderer.logTotal()).toBe(40);
    expect(renderer.logPage(3, 0)).toEqual(["line-37", "line-38", "line-39"]);
    expect(renderer.logPage(3, 2)).toEqual(["line-35", "line-36", "line-37"]);
    expect(renderer.logPage(5, 39)).toEqual(["line-0"]);

    const disabled = createRenderer(100, 30, { cols: 10, rows: 3 }, 0);
    disabled.renderer.appendLog("ignored");
    expect(disabled.renderer.logCapacity).toBe(0);
    expect(disabled.renderer.logTotal()).toBe(0);
  });

  it("shows the crop camera in the status bar", async () => {
    const { renderer, mirror, text } = createRenderer(60, 15, { cols: 120, rows: 40 }, 0);
    mirror.write(new TextEncoder().encode("x"));
    await mirror.flush();
    renderer.start();

    expect(text()).toContain("view:60x14@");
  });

  it("positions the cursor and hides it when requested", async () => {
    const visible = createRenderer(100, 30, { cols: 10, rows: 3 }, 0, true);
    visible.mirror.write(new TextEncoder().encode("hi"));
    await visible.mirror.flush();
    visible.renderer.start();
    expect(visible.text()).toContain("\x1b[?25h");

    const hidden = createRenderer(100, 30, { cols: 10, rows: 3 }, 0, false);
    hidden.renderer.start();
    expect(hidden.text()).toContain("\x1b[?25l");
  });

  it("shows and hides the local menu overlay", async () => {
    const { renderer, mirror, text } = createRenderer(100, 30, { cols: 20, rows: 5 }, 0);
    mirror.write(new TextEncoder().encode("hello"));
    await mirror.flush();
    renderer.start();

    const invite = '{"v":1,"session":"demo","sessionToken":"secret"}';
    renderer.setCopyText(invite);
    renderer.setMenuOverlay(["TOKIMEKI CONNECTION", "session: demo", "token: secre…cret"]);
    const overlay = text();
    expect(overlay).toContain("TOKIMEKI CONNECTION");
    expect(overlay).toContain("session: demo");
    expect(overlay).toContain("token: secre…cret");

    const beforeCopy = text().length;
    renderer.copyInvite();
    expect(text().slice(beforeCopy)).toContain("\x1b]52;c;");
    expect(text().slice(beforeCopy)).toContain(Buffer.from(invite, "utf8").toString("base64"));

    renderer.setMenuOverlay(null);
    renderer.renderNow();
    expect(text().includes("hello")).toBe(true);
  });

  it("shows the local menu hint in the status bar", async () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 5, scrollback: 5 });
    const { stream, text } = createStream(120, 30);
    const renderer = new ViewportRenderer({
      mirror,
      stdout: stream,
      logical: { cols: 20, rows: 5 },
      logViewRows: 0,
      status: { ...status(), inviteHint: "f12:menu" },
      isCursorVisible: () => true,
    });
    created.push({ renderer, mirror });
    renderer.start();
    expect(text()).toContain("f12:menu");
  });

  it("repaints after a resize without changing the logical grid", async () => {
    const { renderer, mirror, text } = createRenderer(100, 30, { cols: 10, rows: 3 }, 0);
    mirror.write(new TextEncoder().encode("resize"));
    await mirror.flush();
    renderer.start();
    const before = text().length;
    renderer.resize({ cols: 80, rows: 24 });
    renderer.renderNow();
    expect(text().length).toBeGreaterThan(before);
    expect(text()).toContain("view:fit");
  });
});
