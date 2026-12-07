import { describe, expect, it } from "vitest";

import { formatHostHelp, resolveHostDispatch } from "./host-dispatch.js";

const defaultList = new Set([
  "claude",
  "pi",
  "codex",
  "gemini",
  "cursor",
  "cursor-agent",
  "aider",
  "opencode",
  "goose",
  "amp",
  "kimi",
  "qoder",
  "qoderclicn",
  "qodercn",
  "codebuddy",
  "cbc",
  "zcode",
  "omp",
]);

describe("resolveHostDispatch", () => {
  it("defaults to claude with no args", () => {
    expect(resolveHostDispatch([], defaultList)).toEqual({
      kind: "claude",
      command: "claude",
      args: [],
    });
  });

  it("handles help before any command", () => {
    expect(resolveHostDispatch(["--help"], defaultList)).toEqual({ kind: "help" });
    expect(resolveHostDispatch(["-h"], defaultList)).toEqual({ kind: "help" });
  });

  it("uses run semantics for -- and unknown commands", () => {
    expect(resolveHostDispatch(["--", "bash"], defaultList)).toEqual({
      kind: "run",
      command: "bash",
      args: [],
    });
    expect(resolveHostDispatch(["--"], defaultList)).toMatchObject({ kind: "usage" });
    expect(resolveHostDispatch(["htop", "-d", "1"], defaultList)).toEqual({
      kind: "run",
      command: "htop",
      args: ["-d", "1"],
    });
  });

  it("rejects leading flags after host", () => {
    for (const args of [["--config", "f"], ["--version"], ["--daemon"], ["--passcode", "abc123"]]) {
      const dispatch = resolveHostDispatch(args, defaultList);
      expect(dispatch.kind).toBe("usage");
      if (dispatch.kind === "usage") expect(dispatch.message).toContain("must precede");
    }
  });

  it("dispatches claude, pi, ACP, and allow-listed commands", () => {
    expect(resolveHostDispatch(["claude", "--help"], defaultList)).toEqual({
      kind: "claude",
      command: "claude",
      args: ["--help"],
    });
    expect(resolveHostDispatch(["pi", "--version"], defaultList)).toEqual({
      kind: "pi",
      command: "pi",
      args: ["--version"],
    });
    expect(resolveHostDispatch(["codex", "-m", "x"], defaultList)).toEqual({
      kind: "custom",
      command: "codex",
      args: ["-m", "x"],
    });
    const omp = new Set(["omp"]);
    expect(resolveHostDispatch(["omp", "--help"], omp)).toEqual({
      kind: "custom",
      command: "omp",
      args: ["--help"],
    });
  });

  it("dispatches the new ACP commands and regional aliases", () => {
    const commands = ["kimi", "qoder", "qodercn", "qoderclicn", "codebuddy", "cbc", "zcode", "omp"];
    for (const command of commands) {
      expect(resolveHostDispatch([command, "--version"], defaultList)).toEqual({
        kind: "custom",
        command,
        args: ["--version"],
      });
    }
  });

  it("supports host run and Windows executable suffixes", () => {
    expect(resolveHostDispatch(["run", "--", "bash", "-l"], defaultList)).toEqual({
      kind: "run",
      command: "bash",
      args: ["-l"],
    });
    expect(resolveHostDispatch(["run", "bash"], defaultList)).toEqual({
      kind: "run",
      command: "bash",
      args: [],
    });
    expect(resolveHostDispatch(["codex.exe"], defaultList)).toMatchObject({
      kind: "custom",
      command: "codex.exe",
    });
  });

  it("documents the dispatch forms in local help", () => {
    const help = formatHostHelp();
    expect(help).toContain("tokimeki host");
    expect(help).toContain("host -- bash");
    expect(help).toContain("host kimi");
    expect(help).toContain("host codebuddy");
    expect(help).toContain("must precede");
  });
});
