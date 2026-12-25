import { isValidSessionId, MAX_SESSION_ID_LENGTH } from "@limccn/tokimeki-protocol";
import { describe, expect, it } from "vitest";

import {
  advertisedSpawnShells,
  buildChildSessionId,
  extractInviteCodeFromUrl,
  resolveSpawnCwd,
  resolveSpawnShellCommand,
} from "./spawn-shell.js";

describe("spawn-shell host helpers", () => {
  it("advertises platform-appropriate allowlisted shells", () => {
    expect(advertisedSpawnShells("darwin")).toEqual([
      "default",
      "zsh",
      "bash",
      "sh",
      "fish",
      "pwsh",
    ]);
    expect(advertisedSpawnShells("win32")).toEqual([
      "default",
      "pwsh",
      "powershell",
      "cmd",
      "bash",
    ]);
  });

  it("resolves safe POSIX and Windows shells and rejects disallowed ones", () => {
    expect(resolveSpawnShellCommand("default", "linux", { SHELL: "/bin/zsh" })).toEqual({
      command: "/bin/zsh",
      args: [],
    });
    // Unsafe SHELL value containing spaces/injection falls back to /bin/sh.
    expect(resolveSpawnShellCommand("default", "linux", { SHELL: "/bin/sh; rm -rf /" })).toEqual({
      command: "/bin/sh",
      args: [],
    });
    expect(resolveSpawnShellCommand("cmd", "linux", {})).toBeNull();
    expect(resolveSpawnShellCommand("powershell", "darwin", {})).toBeNull();

    expect(
      resolveSpawnShellCommand("cmd", "win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [],
    });
    expect(resolveSpawnShellCommand("pwsh", "win32", {})).toEqual({
      command: "pwsh.exe",
      args: ["-NoLogo"],
    });
    expect(resolveSpawnShellCommand("zsh", "win32", {})).toBeNull();
  });

  it("resolves cwd strictly to inherit or home", () => {
    expect(resolveSpawnCwd("inherit", "/repo/app", "/home/alice")).toBe("/repo/app");
    expect(resolveSpawnCwd("home", "/repo/app", "/home/alice")).toBe("/home/alice");
    expect(resolveSpawnCwd("home", "/repo/app", "")).toBe("/repo/app");
  });

  it("builds bounded namespace-preserving child session IDs", () => {
    const child = buildChildSessionId("alice.cf-ai-gateway", "alice", 1, "a1b2c3");
    expect(child).toBe("alice.cf-ai-gateway-sh-1-a1b2c3");
    expect(isValidSessionId(child)).toBe(true);

    const longParent = `alice.${"x".repeat(55)}`;
    const bounded = buildChildSessionId(longParent, "alice", 2, "ff00ee");
    expect(bounded.startsWith("alice.")).toBe(true);
    expect(bounded.length).toBeLessThanOrEqual(MAX_SESSION_ID_LENGTH);
    expect(isValidSessionId(bounded)).toBe(true);
  });

  it("extracts invite codes from TokiAPI share URLs", () => {
    expect(extractInviteCodeFromUrl("https://tokiapi.app/#t-2356789abcdefghj")).toBe(
      "2356789abcdefghj",
    );
    expect(extractInviteCodeFromUrl("https://stg.tokiapi.app/#t-2356789abcdefghj")).toBe(
      "2356789abcdefghj",
    );
    expect(extractInviteCodeFromUrl("https://tokiapi.app/tokimeki")).toBeNull();
    expect(extractInviteCodeFromUrl("not-a-url")).toBeNull();
  });
});
