import { describe, expect, it } from "vitest";

import {
  type MenuAction,
  MenuController,
  type MenuLogPageProvider,
  type ResizeEditorOptions,
} from "./menu.js";

const decoder = new TextDecoder();

function logProvider(lines: string[]): MenuLogPageProvider {
  return {
    total: () => lines.length,
    lines: (count, offset) => {
      const end = Math.max(0, lines.length - Math.max(0, offset));
      return lines.slice(Math.max(0, end - Math.max(0, count)), end);
    },
  };
}

function controller(
  options: {
    key?: "f12" | "ctrl-]";
    menuEnabled?: boolean;
    resize?: ResizeEditorOptions;
    logPage?: MenuLogPageProvider;
  } = {},
) {
  const actions: MenuAction[] = [];
  const reveals: boolean[] = [];
  const items = [
    { id: "status", label: "Refresh" },
    { id: "show-token", label: "Show token" },
    { id: "copy-config", label: "Copy config" },
    { id: "resize", label: "Resize" },
    ...(options.logPage === undefined ? [] : [{ id: "debug-log", label: "Debug log" }]),
  ];
  const model = new MenuController({
    key: options.key ?? "f12",
    ...(options.menuEnabled === undefined ? {} : { menuEnabled: options.menuEnabled }),
    getModel: ({ revealToken }) => {
      reveals.push(revealToken);
      return {
        title: "TOKIMEKI CONNECTION",
        lines: [`token: ${revealToken ? "secret-value" : "secr…alue"}`],
        items,
      };
    },
    onAction: (action) => actions.push(action),
    ...(options.resize === undefined ? {} : { resize: options.resize }),
    ...(options.logPage === undefined ? {} : { logPage: options.logPage }),
  });
  return { model, actions, reveals };
}

const LOCAL = { cols: 100, rows: 30 };

describe("MenuController", () => {
  it("opens with F12, consumes modal input, and forwards pre-trigger bytes", () => {
    const { model, actions } = controller();
    const result = model.handle(Buffer.from("ab\x1b[24~xy"));
    expect(decoder.decode(result.remaining)).toBe("ab");
    expect(result.open).toBe(true);
    expect(model.lines().join("\n")).toContain("TOKIMEKI CONNECTION");
    expect(model.lines().join("\n")).toContain("secr…alue");

    model.handle(Buffer.from("s"));
    expect(model.revealToken).toBe(true);
    expect(model.lines().join("\n")).toContain("secret-value");

    model.handle(Buffer.from("c"));
    model.handle(Buffer.from("3"));
    expect(actions).toEqual([{ type: "copy-config" }, { type: "copy-config" }]);
  });

  it("closes on Esc and resumes forwarding", () => {
    const { model } = controller();
    model.handle(Buffer.from("\x1b[24~"));
    expect(model.open).toBe(true);
    const closed = model.handle(Buffer.from("\x1b"));
    expect(closed.open).toBe(false);
    const resumed = model.handle(Buffer.from("x"));
    expect(decoder.decode(resumed.remaining)).toBe("x");
  });

  it("forwards F11 bytes when the banner is closed", () => {
    const { model } = controller();
    const result = model.handle(Buffer.from("a\x1b[23~b"));
    expect(decoder.decode(result.remaining)).toBe("a\x1b[23~b");
    expect(result.open).toBe(false);
    expect(result.changed).toBe(false);
  });

  it("forwards an F11 sequence split across chunks while the banner is closed", () => {
    const { model } = controller();
    const first = model.handle(Buffer.from("a\x1b[2"));
    expect(decoder.decode(first.remaining)).toBe("a");
    expect(model.hasPending).toBe(true);
    const second = model.handle(Buffer.from("3~b"));
    expect(decoder.decode(second.remaining)).toBe("\x1b[23~b");
    expect(second.open).toBe(false);
  });

  it("consumes F11 while the banner is open without switching pages", () => {
    const lines = ["line-0", "line-1"];
    const { model } = controller({ logPage: logProvider(lines) });
    model.handle(Buffer.from("\x1b[24~"));
    const result = model.handle(Buffer.from("\x1b[23~"));
    expect(decoder.decode(result.remaining)).toBe("");
    expect(result.open).toBe(true);
    expect(model.viewingLog).toBe(false);
    expect(result.changed).toBe(false);
    expect(model.lines(LOCAL).join("\n")).toContain("TOKIMEKI CONNECTION");
  });

  it("forwards F11 when the menu is disabled", () => {
    const { model } = controller({ menuEnabled: false });
    const f12 = model.handle(Buffer.from("\x1b[24~"));
    expect(f12.open).toBe(false);
    expect(decoder.decode(f12.remaining)).toBe("\x1b[24~");
    const f11 = model.handle(Buffer.from("\x1b[23~"));
    expect(f11.open).toBe(false);
    expect(decoder.decode(f11.remaining)).toBe("\x1b[23~");
  });

  it("supports the ctrl-] trigger and passes F12 through in that mode", () => {
    const { model } = controller({ key: "ctrl-]" });
    const opened = model.handle(Buffer.from([0x1d]));
    expect(opened.open).toBe(true);
    expect(decoder.decode(opened.remaining)).toBe("");
    model.handle(Buffer.from([0x1d]));
    expect(model.open).toBe(false);

    const f12 = controller({ key: "ctrl-]" });
    const passthrough = f12.model.handle(Buffer.from("\x1b[24~"));
    expect(passthrough.open).toBe(false);
    expect(decoder.decode(passthrough.remaining)).toBe("\x1b[24~");
  });

  it("edits a resize value with arrows and closes on Enter for non-fixed windows", () => {
    const { model, actions } = controller({
      resize: { cols: 100, rows: 30, policy: "latest", fixed: false },
    });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("4")); // resize item
    expect(model.editingResize).toBe(true);
    expect(model.lines().join("\n")).toContain("100 x 30");
    model.handle(Buffer.from("\x1b[C")); // right +1
    model.handle(Buffer.from("\x1b[A")); // up +1
    model.handle(Buffer.from("\x1b[6~")); // pgdn -10 rows
    const applied = model.handle(Buffer.from("\r"));
    expect(applied.open).toBe(false);
    expect(model.editingResize).toBe(false);
    expect(actions).toEqual([{ type: "resize", cols: 101, rows: 21 }]);
  });

  it("keeps the fixed size page open and applies on every Enter", () => {
    const { model, actions } = controller({
      resize: { cols: 100, rows: 30, policy: "fixed", fixed: true },
    });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("4"));
    const first = model.handle(Buffer.from("\r"));
    expect(first.open).toBe(true);
    expect(model.editingResize).toBe(true);
    expect(actions).toEqual([{ type: "resize", cols: 100, rows: 30 }]);

    model.handle(Buffer.from("\x1b[C"));
    model.handle(Buffer.from("\r"));
    expect(actions).toEqual([
      { type: "resize", cols: 100, rows: 30 },
      { type: "resize", cols: 101, rows: 30 },
    ]);
    expect(model.open).toBe(true);
  });

  it("applies the size presets inside the editor", () => {
    const { model } = controller({
      resize: { cols: 100, rows: 30, policy: "fixed", fixed: true },
    });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("4"));

    model.handle(Buffer.from("a"));
    expect(model.lines().join("\n")).toContain("80 x 24");
    model.handle(Buffer.from("b"));
    expect(model.lines().join("\n")).toContain("120 x 40");
    model.handle(Buffer.from("c"));
    expect(model.lines().join("\n")).toContain("160 x 48");
    model.handle(Buffer.from("m"));
    expect(model.lines().join("\n")).toContain("60 x 48");
    expect(model.lines().join("\n")).toContain("phone portrait");
    model.handle(Buffer.from("l"));
    expect(model.lines().join("\n")).toContain("120 x 18");
    expect(model.lines().join("\n")).toContain("phone landscape");
  });

  it("shows the in-page resize result and clears it when editing resumes", () => {
    const resize: ResizeEditorOptions = {
      cols: 100,
      rows: 30,
      policy: "fixed",
      fixed: true,
    };
    const { model } = controller({ resize });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("4"));
    resize.hint = "applied 100x30 · 1 live · 1 reconnecting";
    expect(model.lines().join("\n")).toContain("applied 100x30 · 1 live · 1 reconnecting");

    model.handle(Buffer.from("\x1b[C"));
    expect(model.lines().join("\n")).not.toContain("applied 100x30");
  });

  it("cancels the resize editor without closing the menu on Esc", () => {
    const { model } = controller({
      resize: { cols: 80, rows: 24, policy: "min", fixed: false },
    });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("4"));
    const cancelled = model.handle(Buffer.from("\x1b"));
    expect(cancelled.open).toBe(true);
    expect(model.editingResize).toBe(false);
  });

  it("buffers a split F12 sequence across chunks", () => {
    const { model } = controller();
    const first = model.handle(Buffer.from("a\x1b[2"));
    expect(first.open).toBe(false);
    expect(decoder.decode(first.remaining)).toBe("a");
    expect(model.hasPending).toBe(true);
    const second = model.handle(Buffer.from("4~"));
    expect(second.open).toBe(true);
  });

  it("does nothing on d when the log page is unavailable", () => {
    const { model } = controller();
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("d"));
    expect(model.viewingLog).toBe(false);
    expect(model.lines(LOCAL).join("\n")).toContain("TOKIMEKI CONNECTION");
  });

  it("opens the debug log page from d and from the menu item", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line-${index}`);
    const first = controller({ logPage: logProvider(lines) });
    first.model.handle(Buffer.from("\x1b[24~"));
    expect(first.model.lines(LOCAL).join("\n")).toContain("d logs");
    first.model.handle(Buffer.from("d"));
    expect(first.model.viewingLog).toBe(true);
    const text = first.model.lines(LOCAL).join("\n");
    expect(text).toContain("TOKIMEKI  debug log");
    expect(text).toContain("newest");
    expect(text).toContain("line-39");

    const second = controller({ logPage: logProvider(lines) });
    second.model.handle(Buffer.from("\x1b[24~"));
    second.model.handle(Buffer.from("5")); // debug-log item
    expect(second.model.viewingLog).toBe(true);
  });

  it("pages through the debug log and keeps the offset from newest", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line-${index}`);
    const { model } = controller({ logPage: logProvider(lines) });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("d"));

    // 100x30 -> 23 log rows per page.
    model.handle(Buffer.from("\x1b[5~")); // PgUp
    const older = model.lines(LOCAL).join("\n");
    expect(older).toContain("line-0");
    expect(older).not.toContain("line-39");
    expect(older).not.toContain("newest");
    expect(older).toContain("page 1/2");

    const clamped = model.handle(Buffer.from("\x1b[5~")); // clamp at oldest page
    expect(clamped.changed).toBe(false);

    model.handle(Buffer.from("\x1b[5~"));
    // Stay on the oldest page, then walk back.
    model.handle(Buffer.from("\x1b[6~")); // PgDn
    const newest = model.lines(LOCAL).join("\n");
    expect(newest).toContain("line-39");
    expect(newest).toContain("newest");

    const stuck = model.handle(Buffer.from("\x1b[6~")); // already newest
    expect(stuck.changed).toBe(false);
  });

  it("uses the supplied local size when F12, d and PgUp arrive in one chunk", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line-${index}`);
    const { model } = controller({ logPage: logProvider(lines) });
    // No `lines()` call before this chunk: without the local size the page
    // height would fall back to the 80x24 constructor default (17 rows).
    model.handle(Buffer.from("\x1b[24~d\x1b[5~"), LOCAL);
    const page = model.lines(LOCAL);
    // 100x30 -> 23 log rows per page; one PgUp shows lines 14..36.
    expect(page).toContain("line-14");
    expect(page).toContain("line-36");
    expect(page).not.toContain("line-13");
    expect(page).not.toContain("line-37");
    expect(page.join("\n")).toContain("page 2/3");
  });

  it("keeps the distance from the newest page when new logs arrive", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line-${index}`);
    const { model } = controller({ logPage: logProvider(lines) });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("d"));
    model.handle(Buffer.from("\x1b[5~")); // one page older
    const before = model.lines(LOCAL).join("\n");
    expect(before).toContain("line-0");

    lines.push("line-40");
    const after = model.lines(LOCAL).join("\n");
    expect(after).not.toContain("line-39");
    expect(after).toContain("line-23");
  });

  it("truncates log lines to the banner inner width", () => {
    const long = "x".repeat(200);
    const { model } = controller({ logPage: logProvider([long]) });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("d"));
    const lines = model.lines({ cols: 100, rows: 30 });
    expect(lines).toContain("x".repeat(96));
    expect(lines).not.toContain(long);
  });

  it("returns from the log page to the menu with Esc and closes with F12", () => {
    const lines = ["line-0", "line-1"];
    const { model } = controller({ logPage: logProvider(lines) });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("d"));
    expect(model.viewingLog).toBe(true);

    const back = model.handle(Buffer.from("\x1b"));
    expect(back.open).toBe(true);
    expect(model.viewingLog).toBe(false);
    expect(model.lines(LOCAL).join("\n")).toContain("TOKIMEKI CONNECTION");

    model.handle(Buffer.from("d"));
    const closed = model.handle(Buffer.from("\x1b[24~"));
    expect(closed.open).toBe(false);
    expect(model.viewingLog).toBe(false);
  });

  it("closes the log page banner with the ctrl-] trigger", () => {
    const { model } = controller({ key: "ctrl-]", logPage: logProvider(["line-0"]) });
    model.handle(Buffer.from([0x1d]));
    model.handle(Buffer.from("d"));
    expect(model.viewingLog).toBe(true);
    const closed = model.handle(Buffer.from([0x1d]));
    expect(closed.open).toBe(false);
    expect(model.viewingLog).toBe(false);
  });

  it("consumes plain bytes and menu shortcuts while the log page is open", () => {
    const lines = ["line-0"];
    const { model, actions } = controller({ logPage: logProvider(lines) });
    model.handle(Buffer.from("\x1b[24~"));
    model.handle(Buffer.from("d"));
    const result = model.handle(Buffer.from("c1q"));
    expect(decoder.decode(result.remaining)).toBe("");
    expect(actions).toEqual([]);
    expect(model.viewingLog).toBe(true);
  });
});
