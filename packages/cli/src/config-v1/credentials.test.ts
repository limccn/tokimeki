import { describe, expect, it } from "vitest";

import {
  findCredential,
  findCredentialByRelayNamespace,
  parseCredentialsDocument,
  removeCredential,
  serializeCredentialsDocument,
  upsertCredential,
} from "./credentials.js";

const relay = "wss://relay.example";

describe("credentials document", () => {
  it("parses comments, blank lines, CRLF, and optional alias", () => {
    const doc = parseCredentialsDocument(
      "﻿# namespace<TAB>token<TAB>relay<TAB>alias\r\n" +
        "\r\n" +
        `yaya3\ttoken-one\t${relay}\tdefault\r\n` +
        `vgym\ttoken-two\t${relay}\r\n`,
    );
    expect(doc.entries).toHaveLength(2);
    expect(doc.entries[0]).toMatchObject({
      namespace: "yaya3",
      selector: "default",
      alias: "default",
      relayUrl: relay,
    });
    expect(doc.entries[1]).toMatchObject({
      namespace: "vgym",
      selector: "vgym",
      alias: null,
    });
    expect(findCredential(doc.entries, "default")?.namespace).toBe("yaya3");
    expect(findCredentialByRelayNamespace(doc.entries, relay, "vgym")?.token).toBe("token-two");
  });

  it("round-trips canonical lines while preserving comments", () => {
    const doc = parseCredentialsDocument(`# keep me\n\nyaya3\ttoken\t${relay}\tdefault\n`);
    expect(serializeCredentialsDocument(doc)).toBe(
      `# keep me\n\nyaya3\ttoken\t${relay}\tdefault\n`,
    );
  });

  it("rejects malformed lines without echoing the token", () => {
    const cases = [
      `yaya3\ttoken\n`,
      `BadNamespace\ttoken\t${relay}\n`,
      `yaya3\ttoken with space\t${relay}\n`,
      `yaya3\ttoken\t${relay}\tbad alias!\n`,
    ];
    for (const text of cases) {
      try {
        parseCredentialsDocument(text, "test-credentials");
        throw new Error("expected parse failure");
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        expect(message).toContain("test-credentials: line 1");
        expect(message).not.toContain("token with space");
      }
    }
  });

  it("rejects selector and duplicate conflicts", () => {
    const duplicateAlias = `yaya3\ttoken\t${relay}\tdefault\n` + `vgym\ttoken\t${relay}\tdefault\n`;
    expect(() => parseCredentialsDocument(duplicateAlias)).toThrow(/duplicate alias/);

    const aliasNamespace = `vgym\ttoken\t${relay}\ndefault\ttoken\t${relay}\tvgym\n`;
    expect(() => parseCredentialsDocument(aliasNamespace)).toThrow(/collides with a namespace/);

    const duplicateCredential = `yaya3\ttoken\t${relay}\ta1\n` + `yaya3\tother\t${relay}\ta2\n`;
    expect(() => parseCredentialsDocument(duplicateCredential)).toThrow(/duplicate credential/);

    const duplicateSelector = `yaya3\ttoken\t${relay}\nyaya3\tother\twss://other.example\n`;
    expect(() => parseCredentialsDocument(duplicateSelector)).toThrow(/duplicate selector/);
  });

  it("upserts by relay+namespace and removes by selector", () => {
    let doc = parseCredentialsDocument(`# comment\n\nyaya3\told\t${relay}\tdefault\n`);
    doc = upsertCredential(doc, {
      namespace: "yaya3",
      token: "new",
      relayUrl: relay,
      alias: "default",
    });
    expect(doc.entries).toHaveLength(1);
    expect(doc.entries[0]?.token).toBe("new");
    expect(serializeCredentialsDocument(doc)).toContain("# comment");

    doc = upsertCredential(doc, {
      namespace: "vgym",
      token: "anon",
      relayUrl: relay,
    });
    expect(doc.entries).toHaveLength(2);
    doc = removeCredential(doc, "default");
    expect(doc.entries.map((entry) => entry.selector)).toEqual(["vgym"]);
  });

  it("normalizes/validates writes and preserves an omitted alias", () => {
    let doc = parseCredentialsDocument(`yaya3\told\t${relay}\tdefault\n`);
    doc = upsertCredential(doc, {
      namespace: " yaya3 ",
      token: "new",
      relayUrl: "https://relay.example/",
    });
    expect(doc.entries).toHaveLength(1);
    expect(doc.entries[0]).toMatchObject({
      namespace: "yaya3",
      token: "new",
      relayUrl: "wss://relay.example",
      alias: "default",
      selector: "default",
    });

    doc = upsertCredential(doc, {
      namespace: "yaya3",
      token: "newer",
      relayUrl: relay,
      alias: null,
    });
    expect(doc.entries[0]?.alias).toBeNull();
    expect(doc.entries[0]?.selector).toBe("yaya3");

    expect(() =>
      upsertCredential(doc, { namespace: "Bad Namespace", token: "x", relayUrl: relay }),
    ).toThrow(/namespace/);
    expect(() =>
      upsertCredential(doc, { namespace: "ok", token: "bad token", relayUrl: relay }),
    ).toThrow(/whitespace/);
  });

  it("resolves a unique namespace when an alias shadows it", () => {
    const doc = parseCredentialsDocument(`yaya3\ttoken\t${relay}\tdefault\n`);
    expect(findCredential(doc.entries, "default")?.namespace).toBe("yaya3");
    expect(findCredential(doc.entries, "yaya3")?.selector).toBe("default");
    expect(findCredential(doc.entries, "missing")).toBeUndefined();
  });
});
