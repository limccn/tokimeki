import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ACP_CATALOG, ACP_DISPATCH_NAMES } from "./catalog.js";
import { detectAcps, formatAcpList } from "./detect.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokimeki-acp-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ACP catalog", () => {
  it("contains the fourteen TokiAPI ACP applications in order", () => {
    expect(ACP_CATALOG.map((entry) => entry.command)).toEqual([
      "claude",
      "pi",
      "codex",
      "gemini",
      "cursor",
      "aider",
      "opencode",
      "goose",
      "amp",
      "kimi",
      "qoder",
      "codebuddy",
      "zcode",
      "omp",
    ]);
    expect(ACP_CATALOG).toHaveLength(14);
  });

  it("labels the new applications and exposes dispatch aliases", () => {
    expect(ACP_CATALOG.find((entry) => entry.id === "kimi")?.label).toBe("Kimi Code");
    expect(ACP_CATALOG.find((entry) => entry.id === "qoder")?.label).toBe("Qoder CLI");
    expect(ACP_CATALOG.find((entry) => entry.id === "codebuddy")?.label).toBe("CodeBuddy Code");
    expect(ACP_CATALOG.find((entry) => entry.id === "zcode")?.label).toBe("ZCode");
    expect(ACP_CATALOG.find((entry) => entry.id === "omp")?.label).toBe("Oh My Pi");

    const dispatchNames = [
      "kimi",
      "qoder",
      "qodercn",
      "qoderclicn",
      "codebuddy",
      "cbc",
      "zcode",
      "omp",
    ];
    for (const name of dispatchNames) {
      expect(ACP_DISPATCH_NAMES).toContain(name);
    }
    expect(new Set(ACP_DISPATCH_NAMES).size).toBe(ACP_DISPATCH_NAMES.length);
    expect(ACP_DISPATCH_NAMES.every((name) => name === name.toLowerCase())).toBe(true);
  });

  it("formats a non-detect table with aliases and dispatch names", () => {
    const output = formatAcpList([], { detect: false });
    expect(output).toContain("claude");
    expect(output).toContain(
      "aliases: cursor=cursor-agent; qoder=qoderclicn,qodercn; codebuddy=cbc",
    );
    expect(output).toContain("default TOKIMEKI_WINDOW_TUI:");
    for (const command of ["kimi", "qoder", "codebuddy", "zcode", "omp", "cbc"]) {
      expect(output).toContain(command);
    }
  });
});

describe("read-only PATH detection", () => {
  const posixOnly = process.platform === "win32" ? it.skip : it;
  posixOnly("finds executable files on POSIX-style PATHs", () => {
    const dir = tempDir();
    const executable = join(dir, "codex");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o755);
    const detection = detectAcps({
      env: { PATH: dir },
      platform: "linux",
      cwd: dir,
    });
    const codex = detection.find((entry) => entry.id === "codex");
    expect(codex?.installed).toBe(true);
    expect(codex?.path).toBe(executable);
    expect(detection.find((entry) => entry.id === "claude")?.installed).toBe(false);
  });

  posixOnly("does not report non-executable files on POSIX", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "claude"), "not executable");
    chmodSync(join(dir, "claude"), 0o644);
    const detection = detectAcps({ env: { PATH: dir }, platform: "linux", cwd: dir });
    expect(detection.find((entry) => entry.id === "claude")?.installed).toBe(false);
  });

  it("honors PATHEXT on Windows-style PATHs and matches aliases", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "gemini.CMD"), "@echo off\r\n");
    writeFileSync(join(dir, "cursor-agent.CMD"), "@echo off\r\n");
    const detection = detectAcps({
      env: { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      platform: "win32",
      cwd: dir,
    });
    expect(detection.find((entry) => entry.id === "gemini")?.installed).toBe(true);
    expect(detection.find((entry) => entry.id === "cursor")?.installed).toBe(true);
  });

  it("matches Qoder regional aliases and the CodeBuddy alias", () => {
    const qoderDir = tempDir();
    writeFileSync(join(qoderDir, "qodercn.CMD"), "@echo off\r\n");
    const qoder = detectAcps({
      env: { PATH: qoderDir, PATHEXT: ".CMD" },
      platform: "win32",
      cwd: qoderDir,
    });
    expect(qoder.find((entry) => entry.id === "qoder")?.installed).toBe(true);
    expect(qoder.find((entry) => entry.id === "codebuddy")?.installed).toBe(false);

    const qoderCliDir = tempDir();
    writeFileSync(join(qoderCliDir, "qoderclicn.CMD"), "@echo off\r\n");
    const qoderCli = detectAcps({
      env: { PATH: qoderCliDir, PATHEXT: ".CMD" },
      platform: "win32",
      cwd: qoderCliDir,
    });
    expect(qoderCli.find((entry) => entry.id === "qoder")?.installed).toBe(true);

    const codebuddyDir = tempDir();
    writeFileSync(join(codebuddyDir, "cbc.CMD"), "@echo off\r\n");
    const codebuddy = detectAcps({
      env: { PATH: codebuddyDir, PATHEXT: ".CMD" },
      platform: "win32",
      cwd: codebuddyDir,
    });
    expect(codebuddy.find((entry) => entry.id === "codebuddy")?.installed).toBe(true);
  });

  it("handles empty, duplicate, and relative PATH entries", () => {
    const dir = tempDir();
    const platform = process.platform;
    if (platform === "win32") {
      writeFileSync(join(dir, "goose.CMD"), "@echo off\r\n");
    } else {
      writeFileSync(join(dir, "goose"), "");
      chmodSync(join(dir, "goose"), 0o755);
    }
    const separator = platform === "win32" ? ";" : ":";
    const detection = detectAcps({
      env: {
        PATH: `${separator}${dir}${separator}${dir}${separator}missing`,
        ...(platform === "win32" ? { PATHEXT: ".CMD" } : {}),
      },
      platform,
      cwd: dir,
    });
    expect(detection.find((entry) => entry.id === "goose")?.installed).toBe(true);
  });

  it("formats detected/missing rows without claiming verification", () => {
    const output = formatAcpList(detectAcps({ env: { PATH: "" }, platform: "linux", cwd: "/" }), {
      detect: true,
    });
    expect(output).toContain("not found in PATH");
    expect(output).toContain("not that it is verified");
  });
});
