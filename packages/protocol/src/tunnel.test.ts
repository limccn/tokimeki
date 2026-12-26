import { describe, expect, it } from "vitest";

import {
  MAX_SESSION_ID_LENGTH,
  TUNNEL_DIRECTIONS,
  TUNNEL_MAX_FRAME_BYTES,
  TUNNEL_NONCE_BYTES,
  TUNNEL_RECORD_HEADER_BYTES,
  TUNNEL_RECORD_TYPES,
  TUNNEL_RECORD_VERSION,
  TUNNEL_TAG_BYTES,
} from "./constants.js";
import { ProtocolFrameError } from "./frames.js";
import {
  decodeTunnelRecord,
  encodeTunnelAad,
  encodeTunnelRecord,
  type TunnelRecordHeader,
} from "./tunnel.js";

function validHeader(overrides: Partial<TunnelRecordHeader> = {}): TunnelRecordHeader {
  return {
    version: TUNNEL_RECORD_VERSION,
    type: "data",
    flags: 0,
    seq: 42,
    ackSeq: 41,
    ackBits: 0x0f0f_00ff,
    nonce: new Uint8Array(TUNNEL_NONCE_BYTES).fill(0xab),
    ...overrides,
  };
}

describe("tunnel record encoding and decoding", () => {
  it("round-trips all tunnel record types with exact big-endian header layout", () => {
    const types = Object.keys(TUNNEL_RECORD_TYPES) as Array<keyof typeof TUNNEL_RECORD_TYPES>;
    const ciphertext = new Uint8Array(TUNNEL_TAG_BYTES + 24);
    for (let i = 0; i < ciphertext.length; i++) ciphertext[i] = i & 0xff;

    for (const type of types) {
      const header = validHeader({
        type,
        flags: type === "fec" ? 1 : 0,
        seq: 0x0102_0304,
        ackSeq: 0x0506_0708,
        ackBits: 0x89ab_cdef,
      });
      const encoded = encodeTunnelRecord(header, ciphertext);

      expect(encoded.byteLength).toBe(TUNNEL_RECORD_HEADER_BYTES + ciphertext.byteLength);
      expect(encoded[0]).toBe(TUNNEL_RECORD_VERSION);
      expect(encoded[1]).toBe(TUNNEL_RECORD_TYPES[type]);
      expect(encoded[2]).toBe(header.flags);
      expect(encoded[3]).toBe(0);
      // Big-endian u32 seq/ackSeq/ackBits
      expect(Array.from(encoded.slice(4, 16))).toEqual([
        0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x89, 0xab, 0xcd, 0xef,
      ]);

      const decoded = decodeTunnelRecord(encoded);
      expect(decoded.header).toEqual(header);
      expect(decoded.ciphertext).toEqual(ciphertext);
    }
  });

  it("rejects invalid header fields, reserved byte, truncated records, and oversized payloads", () => {
    const minCiphertext = new Uint8Array(TUNNEL_TAG_BYTES);

    expect(() => encodeTunnelRecord(validHeader({ version: 2 }), minCiphertext)).toThrow(
      ProtocolFrameError,
    );
    expect(() => encodeTunnelRecord(validHeader({ flags: 256 }), minCiphertext)).toThrow(
      ProtocolFrameError,
    );
    expect(() => encodeTunnelRecord(validHeader({ seq: -1 }), minCiphertext)).toThrow(
      ProtocolFrameError,
    );
    expect(() => encodeTunnelRecord(validHeader({ ackSeq: 0x1_0000_0000 }), minCiphertext)).toThrow(
      ProtocolFrameError,
    );
    expect(() =>
      encodeTunnelRecord(
        validHeader({ nonce: new Uint8Array(TUNNEL_NONCE_BYTES - 1) }),
        minCiphertext,
      ),
    ).toThrow(ProtocolFrameError);
    expect(() => encodeTunnelRecord(validHeader(), new Uint8Array(TUNNEL_TAG_BYTES - 1))).toThrow(
      ProtocolFrameError,
    );
    expect(() =>
      encodeTunnelRecord(
        validHeader(),
        new Uint8Array(TUNNEL_TAG_BYTES + TUNNEL_MAX_FRAME_BYTES + 1),
      ),
    ).toThrow(ProtocolFrameError);

    // Truncated record
    expect(() =>
      decodeTunnelRecord(new Uint8Array(TUNNEL_RECORD_HEADER_BYTES + TUNNEL_TAG_BYTES - 1)),
    ).toThrow(ProtocolFrameError);

    // Non-zero reserved byte
    const withReserved = encodeTunnelRecord(validHeader(), minCiphertext);
    withReserved[3] = 1;
    expect(() => decodeTunnelRecord(withReserved)).toThrow(/reserved/i);

    // Unknown record type
    const badType = encodeTunnelRecord(validHeader(), minCiphertext);
    badType[1] = 99;
    expect(() => decodeTunnelRecord(badType)).toThrow(/unknown tunnel record type/i);

    // Oversized record on decode
    const oversized = new Uint8Array(
      TUNNEL_RECORD_HEADER_BYTES + TUNNEL_TAG_BYTES + TUNNEL_MAX_FRAME_BYTES + 1,
    );
    oversized[0] = TUNNEL_RECORD_VERSION;
    oversized[1] = TUNNEL_RECORD_TYPES.data;
    expect(() => decodeTunnelRecord(oversized)).toThrow(/exceeds/i);
  });

  it("builds direction- and session-bound AAD and rejects invalid direction or sessionId", () => {
    const header = validHeader({
      type: "data",
      flags: 1,
      seq: 7,
      ackSeq: 6,
      ackBits: 0x0000_0003,
    });

    const hostToViewer = encodeTunnelAad(header, TUNNEL_DIRECTIONS.hostToViewer, "ns.session-1");
    const viewerToHost = encodeTunnelAad(header, TUNNEL_DIRECTIONS.viewerToHost, "ns.session-1");
    const otherSession = encodeTunnelAad(header, TUNNEL_DIRECTIONS.hostToViewer, "ns.session-2");

    expect(hostToViewer.byteLength).toBe(16 + "ns.session-1".length);
    expect(hostToViewer[3]).toBe(TUNNEL_DIRECTIONS.hostToViewer);
    expect(viewerToHost[3]).toBe(TUNNEL_DIRECTIONS.viewerToHost);
    expect(hostToViewer).not.toEqual(viewerToHost);
    expect(hostToViewer).not.toEqual(otherSession);

    expect(() =>
      encodeTunnelAad(
        header,
        99 as unknown as typeof TUNNEL_DIRECTIONS.hostToViewer,
        "ns.session-1",
      ),
    ).toThrow(/direction/i);
    expect(() => encodeTunnelAad(header, TUNNEL_DIRECTIONS.hostToViewer, "")).toThrow(/non-empty/i);
    expect(() =>
      encodeTunnelAad(
        header,
        TUNNEL_DIRECTIONS.hostToViewer,
        "a".repeat(MAX_SESSION_ID_LENGTH + 1),
      ),
    ).toThrow(/too long/i);
  });
});
