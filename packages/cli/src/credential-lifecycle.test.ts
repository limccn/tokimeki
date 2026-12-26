import { describe, expect, it } from "vitest";

import {
  buildLifecycle,
  epochToIso,
  expiredCredentialKeys,
  isExpired,
  PURGEABLE_CONFIG_KEYS,
  readStoredLifecycle,
} from "./credential-lifecycle.js";

describe("credential lifecycle helpers", () => {
  it("parses valid ISO lifecycle fields and ignores malformed values", () => {
    const valid = readStoredLifecycle({
      expiresAt: "2027-01-01T00:00:00.000Z",
      savedAt: "2026-12-01T00:00:00.000Z",
      credentialKind: "host-jwt",
    });
    expect(valid).toEqual({
      expiresAt: "2027-01-01T00:00:00.000Z",
      savedAt: "2026-12-01T00:00:00.000Z",
      credentialKind: "host-jwt",
    });

    const malformed = readStoredLifecycle({
      expiresAt: "not-a-date",
      savedAt: 123,
      credentialKind: "unknown",
    });
    expect(malformed).toEqual({});
  });

  it("identifies expired credentials and drops host, master, and session keys", () => {
    const nowMs = Date.parse("2026-12-26T00:00:00.000Z");
    expect(isExpired("2026-12-25T23:59:59.000Z", nowMs)).toBe(true);
    expect(isExpired("2026-12-26T00:00:01.000Z", nowMs)).toBe(false);
    expect(isExpired(undefined, nowMs)).toBe(false);

    const expired = expiredCredentialKeys(
      { expiresAt: "2026-12-25T00:00:00.000Z", credentialKind: "host-jwt" },
      nowMs,
    );
    expect(expired).toEqual(["TOKIMEKI_TOKEN", "TOKIMEKI_MASTER_TOKEN", "TOKIMEKI_SESSION_TOKEN"]);
    expect(
      expiredCredentialKeys(
        { expiresAt: "2026-12-25T00:00:00.000Z", credentialKind: "opaque-session" },
        nowMs,
      ),
    ).toEqual(["TOKIMEKI_SESSION_TOKEN"]);
    expect(PURGEABLE_CONFIG_KEYS).toContain("TOKIMEKI_TOKEN");
    expect(epochToIso(1_700_000_000)).toBe("2023-11-14T22:13:20.000Z");
    expect(
      buildLifecycle({ expiresAt: 1_700_000_000, credentialKind: "host-jwt", now: nowMs }),
    ).toEqual({
      expiresAt: "2023-11-14T22:13:20.000Z",
      credentialKind: "host-jwt",
      savedAt: "2026-12-26T00:00:00.000Z",
    });
  });
});
