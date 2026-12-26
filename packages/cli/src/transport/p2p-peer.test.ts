import {
  encodeFrame,
  FRAME_TYPES,
  MAX_DATACHANNEL_MESSAGE_BYTES,
  MAX_FRAME_BYTES,
} from "@limccn/tokimeki-protocol";
import type { SelectedCandidateInfo } from "node-datachannel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Logger } from "../logger.js";
import type { NodeRtcConfig } from "./ice.js";
import { MAX_SIGNAL_CANDIDATE_BYTES, MAX_SIGNAL_SDP_BYTES } from "./signal-limits.js";

class FakeDataChannel {
  readonly label: string;
  readonly config: unknown;
  open = false;
  closed = false;
  buffered = 0;
  lowThreshold: number | null = null;
  sent: Buffer[] = [];
  failNextSend = false;

  #onOpen: (() => void) | null = null;
  #onMessage: ((message: string | Buffer | ArrayBuffer) => void) | null = null;
  #onError: ((error: string) => void) | null = null;
  #onClosed: (() => void) | null = null;
  #onBufferedAmountLow: (() => void) | null = null;

  constructor(label: string, config?: unknown) {
    this.label = label;
    this.config = config;
  }

  isOpen(): boolean {
    return this.open && !this.closed;
  }

  bufferedAmount(): number {
    return this.buffered;
  }

  setBufferedAmountLowThreshold(threshold: number): void {
    this.lowThreshold = threshold;
  }

  sendMessageBinary(bytes: Buffer): boolean {
    if (this.failNextSend) {
      this.failNextSend = false;
      return false;
    }
    this.sent.push(Buffer.from(bytes));
    return true;
  }

  close(): void {
    this.closed = true;
    this.open = false;
  }

  onOpen(cb: () => void): void {
    this.#onOpen = cb;
  }

  onMessage(cb: (message: string | Buffer | ArrayBuffer) => void): void {
    this.#onMessage = cb;
  }

  onError(cb: (error: string) => void): void {
    this.#onError = cb;
  }

  onClosed(cb: () => void): void {
    this.#onClosed = cb;
  }

  onBufferedAmountLow(cb: () => void): void {
    this.#onBufferedAmountLow = cb;
  }

  emitOpen(): void {
    this.open = true;
    this.#onOpen?.();
  }

  emitMessage(message: string | Buffer | ArrayBuffer): void {
    this.#onMessage?.(message);
  }

  emitError(error: string): void {
    this.#onError?.(error);
  }

  emitClosed(): void {
    this.open = false;
    this.#onClosed?.();
  }

  emitBufferedAmountLow(): void {
    this.#onBufferedAmountLow?.();
  }
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];

  readonly label: string;
  readonly config: Record<string, unknown>;
  closed = false;
  remoteDescriptions: Array<{ sdp: string; type: string }> = [];
  remoteCandidates: Array<{ candidate: string; mid: string }> = [];
  createdChannels: FakeDataChannel[] = [];
  selectedPair: { local: SelectedCandidateInfo; remote: SelectedCandidateInfo } | null = null;
  throwOnSetRemoteDescription = false;

  #onLocalDescription: ((sdp: string, type: string) => void) | null = null;
  #onLocalCandidate: ((candidate: string, mid: string) => void) | null = null;
  #onStateChange: ((state: string) => void) | null = null;
  #onIceStateChange: ((state: string) => void) | null = null;
  #onDataChannel: ((dc: FakeDataChannel) => void) | null = null;

  constructor(label: string, config: Record<string, unknown>) {
    this.label = label;
    this.config = config;
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label: string, config?: unknown): FakeDataChannel {
    const dc = new FakeDataChannel(label, config);
    this.createdChannels.push(dc);
    return dc;
  }

  setRemoteDescription(sdp: string, type: string): void {
    if (this.throwOnSetRemoteDescription) {
      throw new Error("bad sdp");
    }
    this.remoteDescriptions.push({ sdp, type });
  }

  addRemoteCandidate(candidate: string, mid: string): void {
    this.remoteCandidates.push({ candidate, mid });
  }

  getSelectedCandidatePair(): {
    local: SelectedCandidateInfo;
    remote: SelectedCandidateInfo;
  } | null {
    return this.selectedPair;
  }

  close(): void {
    this.closed = true;
  }

  onLocalDescription(cb: (sdp: string, type: string) => void): void {
    this.#onLocalDescription = cb;
  }

  onLocalCandidate(cb: (candidate: string, mid: string) => void): void {
    this.#onLocalCandidate = cb;
  }

  onStateChange(cb: (state: string) => void): void {
    this.#onStateChange = cb;
  }

  onIceStateChange(cb: (state: string) => void): void {
    this.#onIceStateChange = cb;
  }

  onDataChannel(cb: (dc: FakeDataChannel) => void): void {
    this.#onDataChannel = cb;
  }

  emitLocalDescription(sdp: string, type: string): void {
    this.#onLocalDescription?.(sdp, type);
  }

  emitLocalCandidate(candidate: string, mid: string): void {
    this.#onLocalCandidate?.(candidate, mid);
  }

  emitStateChange(state: string): void {
    this.#onStateChange?.(state);
  }

  emitIceStateChange(state: string): void {
    this.#onIceStateChange?.(state);
  }

  emitDataChannel(dc: FakeDataChannel): void {
    this.#onDataChannel?.(dc);
  }
}

vi.mock("node-datachannel", () => ({
  default: {
    PeerConnection: FakePeerConnection,
  },
}));

const { P2PPeer } = await import("./p2p-peer.js");

const BASE_RTC_CONFIG: NodeRtcConfig = {
  iceServers: ["stun:stun.l.google.com:19302"],
  iceTransportPolicy: "all",
};

function createTestPeer(
  role: "host" | "viewer",
  overrides: Partial<ConstructorParameters<typeof P2PPeer>[0]> = {},
) {
  const signals: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const frames: Uint8Array[] = [];
  const opens: Array<{ mode: string; detail: string; lan: boolean }> = [];
  const failures: string[] = [];
  const closes: string[] = [];

  const peer = new P2PPeer({
    label: `${role}-test`,
    role,
    rtcConfig: BASE_RTC_CONFIG,
    logger: new Logger({ level: "silent" }),
    sendSignal: (kind, payload) => signals.push({ kind, payload }),
    onFrame: (bytes) => frames.push(bytes),
    onOpen: (info) => opens.push(info),
    onFailed: (reason) => failures.push(reason),
    onClosed: (reason) => closes.push(reason),
    ...overrides,
  });

  const pc = FakePeerConnection.instances.at(-1);
  if (!pc) throw new Error("expected FakePeerConnection instance");
  return { peer, pc, signals, frames, opens, failures, closes };
}

describe("P2PPeer", () => {
  beforeEach(() => {
    FakePeerConnection.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates default and custom DataChannels on host startOffer and protects offer SDP fields", () => {
    const host = createTestPeer("host", {
      dataChannelConfig: { unordered: true, maxRetransmits: 0 },
      offerMetadata: { tunnel: { profile: "tun-v1" }, sdp: "spoofed", type: "answer" },
    });

    host.peer.startOffer();
    // Second call is a no-op
    host.peer.startOffer();
    expect(host.pc.createdChannels).toHaveLength(1);
    expect(host.pc.createdChannels[0]?.label).toBe("tokimeki");
    expect(host.pc.createdChannels[0]?.config).toEqual({ unordered: true, maxRetransmits: 0 });

    host.pc.emitLocalDescription("v=0\r\nreal-offer", "offer");
    expect(host.signals).toEqual([
      {
        kind: "offer",
        payload: {
          tunnel: { profile: "tun-v1" },
          sdp: "v=0\r\nreal-offer",
          type: "offer",
        },
      },
    ]);

    host.peer.close("done");
  });

  it("queues remote ICE candidates until remote description is set and enforces role/bounds", () => {
    const viewer = createTestPeer("viewer");

    // Malformed & oversized signals are ignored
    viewer.peer.handleSignal({ kind: "offer", payload: null });
    viewer.peer.handleSignal({
      kind: "offer",
      payload: { sdp: "x".repeat(MAX_SIGNAL_SDP_BYTES + 1) },
    });
    viewer.peer.handleSignal({ kind: "answer", payload: { sdp: "wrong-role" } });
    expect(viewer.pc.remoteDescriptions).toHaveLength(0);

    // Queue ICE candidates before offer arrives
    viewer.peer.handleSignal({
      kind: "ice",
      payload: { candidate: "candidate:1 1 UDP 1 192.168.1.2 5000 typ host", mid: "0" },
    });
    viewer.peer.handleSignal({
      kind: "ice",
      payload: { candidate: "x".repeat(MAX_SIGNAL_CANDIDATE_BYTES + 1), mid: "0" },
    });
    expect(viewer.pc.remoteCandidates).toHaveLength(0);

    // Applying offer flushes only the valid queued candidate
    viewer.peer.handleSignal({ kind: "offer", payload: { sdp: "v=0\r\noffer" } });
    expect(viewer.pc.remoteDescriptions).toEqual([{ sdp: "v=0\r\noffer", type: "offer" }]);
    expect(viewer.pc.remoteCandidates).toEqual([
      { candidate: "candidate:1 1 UDP 1 192.168.1.2 5000 typ host", mid: "0" },
    ]);

    // Subsequent candidates apply immediately
    viewer.peer.handleSignal({
      kind: "ice",
      payload: { candidate: "candidate:2 1 UDP 1 192.168.1.3 5001 typ host", mid: "0" },
    });
    expect(viewer.pc.remoteCandidates).toHaveLength(2);
    viewer.peer.close("done");
  });

  it("fragments oversized frames on sendFragmentableFrame and reassembles them on the receiver", () => {
    const host = createTestPeer("host");
    const viewer = createTestPeer("viewer");

    host.peer.startOffer();
    const hostDc = host.pc.createdChannels[0];
    if (!hostDc) throw new Error("expected host DataChannel");
    host.pc.selectedPair = {
      local: {
        address: "192.168.1.10",
        port: 5000,
        type: "host",
        transportType: "udp",
        candidate: "candidate:1",
        mid: "0",
        priority: 1,
      },
      remote: {
        address: "192.168.1.20",
        port: 5001,
        type: "host",
        transportType: "udp",
        candidate: "candidate:2",
        mid: "0",
        priority: 1,
      },
    };
    hostDc.emitOpen();
    expect(host.opens).toEqual([{ mode: "p2p-direct", detail: "host->host", lan: true }]);

    const viewerDc = new FakeDataChannel("tokimeki");
    viewer.pc.emitDataChannel(viewerDc);
    viewer.pc.selectedPair = {
      local: {
        address: "198.51.100.1",
        port: 5000,
        type: "relay",
        transportType: "udp",
        candidate: "candidate:3",
        mid: "0",
        priority: 1,
      },
      remote: {
        address: "203.0.113.2",
        port: 5001,
        type: "srflx",
        transportType: "udp",
        candidate: "candidate:4",
        mid: "0",
        priority: 1,
      },
    };
    viewerDc.emitOpen();
    expect(viewer.opens).toEqual([{ mode: "p2p-turn", detail: "relay->srflx", lan: false }]);

    // Frame larger than MAX_DATACHANNEL_MESSAGE_BYTES triggers fragmentation
    const largePayload = new Uint8Array(MAX_DATACHANNEL_MESSAGE_BYTES + 2048);
    for (let i = 0; i < largePayload.length; i++) largePayload[i] = i & 0xff;
    const largeFrame = encodeFrame({
      type: "output",
      seq: 7,
      payload: largePayload,
    });

    expect(host.peer.sendFragmentableFrame(largeFrame)).toBe(true);
    expect(hostDc.sent.length).toBeGreaterThan(1);
    expect(hostDc.sent[0]?.[0]).toBe(FRAME_TYPES.FRAGMENT);

    // Deliver all fragments to viewer and verify exact reassembly
    for (const chunk of hostDc.sent) {
      viewerDc.emitMessage(chunk);
    }
    expect(viewer.frames).toHaveLength(1);
    const reassembled = viewer.frames[0];
    if (!reassembled) throw new Error("expected reassembled frame");
    expect(Buffer.from(reassembled)).toEqual(Buffer.from(largeFrame));

    // Reject empty, over-cap, or over-buffer frames
    expect(host.peer.sendFragmentableFrame(new Uint8Array(0))).toBe(false);
    expect(host.peer.sendFragmentableFrame(new Uint8Array(MAX_FRAME_BYTES + 1))).toBe(false);
    hostDc.buffered = 4_194_300;
    expect(host.peer.sendFragmentableFrame(new Uint8Array([1, 2, 3, 4, 5, 6]))).toBe(false);

    host.peer.close("done");
    viewer.peer.close("done");
  });

  it("triggers drain callback, settles failures once on ICE timeout, and suppresses onClosed on local close", () => {
    const host = createTestPeer("host");
    host.peer.startOffer();
    const dc = host.pc.createdChannels[0];
    if (!dc) throw new Error("expected host DataChannel");

    let drained = 0;
    host.peer.onDrain(() => {
      drained += 1;
    });
    expect(dc.lowThreshold).toBe(1_048_576);
    dc.emitBufferedAmountLow();
    expect(drained).toBe(1);

    // Local close suppresses onClosed even if peer/dc events fire later
    host.peer.close("local-shutdown");
    dc.emitClosed();
    host.pc.emitStateChange("failed");
    expect(host.closes).toEqual([]);
    expect(host.failures).toEqual([]);

    // Separate peer: ICE timeout settles exactly once
    const timedOut = createTestPeer("viewer");
    vi.advanceTimersByTime(12_000);
    timedOut.pc.emitIceStateChange("failed");
    expect(timedOut.failures).toEqual(["ICE negotiation timed out"]);
    expect(timedOut.pc.closed).toBe(true);
  });

  it("falls back to unknown p2p-direct when candidate pair lookup stays null and handles remote close", () => {
    const viewer = createTestPeer("viewer");
    const dc = new FakeDataChannel("tokimeki");
    viewer.pc.emitDataChannel(dc);
    dc.emitOpen();

    // Advance through MODE_LOOKUP_ATTEMPTS (5 * 100ms)
    vi.advanceTimersByTime(600);
    expect(viewer.opens).toEqual([{ mode: "p2p-direct", detail: "unknown", lan: false }]);

    // Non-binary messages are ignored; remote close fires onClosed once
    dc.emitMessage("ignore-text");
    expect(viewer.frames).toHaveLength(0);

    dc.emitClosed();
    viewer.pc.emitStateChange("closed");
    expect(viewer.closes).toEqual(["data channel closed"]);
  });
});
