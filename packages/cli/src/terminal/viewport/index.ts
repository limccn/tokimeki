/**
 * Local viewport bundle shared by the host and attach sessions.
 *
 * It connects the headless mirror, terminal-mode tracker, renderer, key router,
 * and mouse translator. The session owns transport/input; this class owns
 * presentation and local-only overlays (connection menu, banner debug log
 * page, resize editor).
 */

import type { ActiveInviteKey } from "../../invite.js";
import type { TerminalMirror } from "../mirror.js";
import type { ModeTracker } from "../mode-tracker.js";
import type { TerminalSize } from "./geometry.js";
import {
  type MenuAction,
  MenuController,
  type MenuModel,
  type MenuSharePageProvider,
  type ResizeEditorOptions,
} from "./menu.js";
import { ModeSynchronizer, readTerminalInputModes } from "./modes.js";
import { MouseInputTranslator, type MouseTranslationMap } from "./mouse.js";
import { ViewportRenderer, type ViewportRendererOptions, type ViewportStatus } from "./renderer.js";

export type { ViewportCamera, ViewportFrame } from "./geometry.js";
export type {
  MenuAction,
  MenuItem,
  MenuModel,
  MenuSharePageContext,
  MenuSharePageProvider,
} from "./menu.js";
export type {
  ViewportRelayState,
  ViewportRole,
  ViewportStatus,
  ViewportTransport,
} from "./renderer.js";
export { ViewportRenderer } from "./renderer.js";

export interface LocalMenuOptions {
  readonly key: ActiveInviteKey;
  readonly role: "host" | "viewer" | "listener";
  readonly getModel: (options: { readonly revealToken: boolean }) => MenuModel;
  readonly onAction: (action: MenuAction) => void;
  /** Exact viewer-config JSON copied by `c` / the copy item. */
  readonly copyText: string;
  /** Hosted anonymous invite URL (capability secret, memory only). */
  readonly inviteUrl?: string;
  /** Resize editor state; shared with the session so it stays current. */
  readonly resize?: ResizeEditorOptions;
  /** Share QR/URL page content (capability secret, memory only). */
  readonly sharePage?: MenuSharePageProvider;
}

export interface LocalViewportOptions {
  readonly mirror: TerminalMirror;
  readonly tracker: ModeTracker;
  readonly stdout: NodeJS.WriteStream;
  /** Log-ring capacity; 0 disables the banner debug log page. */
  readonly logViewRows: number;
  readonly status: ViewportStatus;
  /** Local connection menu (F12/Ctrl-]). */
  readonly menu?: LocalMenuOptions;
  /** Called with translated terminal input (keyboard + mapped mouse). */
  readonly onInput: (data: Uint8Array) => void;
}

const MOUSE_FLUSH_MS = 50;

export class LocalViewport {
  readonly #mirror: TerminalMirror;
  readonly #tracker: ModeTracker;
  readonly #stdout: NodeJS.WriteStream;
  readonly #onInput: (data: Uint8Array) => void;
  readonly #mouse = new MouseInputTranslator();
  readonly #modes = new ModeSynchronizer();
  readonly #renderer: ViewportRenderer;
  readonly #menu: MenuController;
  readonly #menuOptions: LocalMenuOptions | null;
  /** Shared mutable resize editor state (same object the session updates). */
  readonly #resizeState: ResizeEditorOptions | null;
  #localSize: TerminalSize;
  #flushTimer: NodeJS.Timeout | null = null;
  #disposed = false;
  #started = false;

  constructor(options: LocalViewportOptions) {
    this.#mirror = options.mirror;
    this.#tracker = options.tracker;
    this.#stdout = options.stdout;
    this.#onInput = options.onInput;
    this.#menuOptions = options.menu ?? null;
    this.#localSize = {
      cols: Math.max(1, options.stdout.columns ?? 80),
      rows: Math.max(1, options.stdout.rows ?? 24),
    };
    this.#renderer = new ViewportRenderer({
      mirror: options.mirror,
      stdout: options.stdout,
      logical: { cols: options.mirror.cols, rows: options.mirror.rows },
      logViewRows: options.logViewRows,
      status: options.status,
      isCursorVisible: () => this.#tracker.modes.cursorVisible,
    } satisfies ViewportRendererOptions);
    this.#resizeState = options.menu?.resize ?? null;
    // The controller always exists so the menu/log page state machine is
    // uniform, but it only opens when the connection menu is enabled.
    this.#menu = new MenuController({
      key: options.menu?.key ?? "f12",
      menuEnabled: options.menu !== undefined,
      getModel: options.menu?.getModel ?? (() => ({ title: "", lines: [], items: [] })),
      onAction: (action) => this.#handleMenuAction(action),
      ...(this.#resizeState === null ? {} : { resize: this.#resizeState }),
      ...(this.#renderer.logCapacity > 0
        ? {
            logPage: {
              total: () => this.#renderer.logTotal(),
              lines: (count: number, offset: number) => this.#renderer.logPage(count, offset),
            },
          }
        : {}),
      ...(options.menu?.sharePage === undefined ? {} : { sharePage: options.menu.sharePage }),
    });
    this.#renderer.setCopyText(options.menu?.copyText ?? "");
    this.#mirror.setOnParsed(() => this.#handleParsed());
  }

  get mirror(): TerminalMirror {
    return this.#mirror;
  }

  get tracker(): ModeTracker {
    return this.#tracker;
  }

  get renderer(): ViewportRenderer {
    return this.#renderer;
  }

  get layout(): MouseTranslationMap {
    return this.#renderer.layout;
  }

  start(): void {
    if (this.#started || this.#disposed) return;
    this.#started = true;
    this.#localSize = {
      cols: Math.max(1, this.#stdout.columns ?? this.#localSize.cols),
      rows: Math.max(1, this.#stdout.rows ?? this.#localSize.rows),
    };
    this.#renderer.start();
    this.#handleParsed();
  }

  /** Feed hosted output into the mirror (snapshot/reset handled separately). */
  write(data: Uint8Array): void {
    this.#tracker.apply(data);
    this.#mirror.write(data);
  }

  /** Reset the mirror at a snapshot boundary and apply the snapshot payload. */
  resetAndWriteSnapshot(data: Uint8Array): void {
    this.#tracker.reset();
    this.#mirror.resetAndWrite(data);
    this.#tracker.apply(data);
    this.#renderer.invalidate();
  }

  /** Route local stdin through the local banner and mouse translation. */
  handleInput(chunk: Uint8Array): Uint8Array {
    const result = this.#menu.handle(chunk, this.#localSize);
    if (result.changed) {
      this.#renderer.setMenuOverlay(this.#menu.open ? this.#menu.lines(this.#localSize) : null);
    }
    if (result.open) {
      if (result.remaining.byteLength > 0) this.#forwardInput(result.remaining);
      return new Uint8Array(0);
    }
    const input = result.remaining;
    if (input.byteLength === 0) return input;
    return this.#forwardInput(input);
  }

  resizeLocal(local: TerminalSize): void {
    this.#localSize = {
      cols: Math.max(1, Math.floor(local.cols)),
      rows: Math.max(1, Math.floor(local.rows)),
    };
    this.#renderer.resize(this.#localSize);
    if (this.#menu.open) this.refreshMenu();
  }

  /** Change the logical grid after a host-side window resize. */
  resizeLogical(logical: TerminalSize): void {
    this.#renderer.setLogical(logical);
  }

  setStatus(status: ViewportStatus): void {
    this.#renderer.setStatus(status);
  }

  appendLog(line: string): void {
    this.#renderer.appendLog(line);
    // The banner log page follows new lines while it stays open.
    if (this.#menu.open) this.refreshMenu();
  }

  /**
   * In-page result for the fixed-window resize editor. The session writes the
   * gate reason, pending state, or applied/current summary here.
   */
  setMenuResizeResult(hint?: string): void {
    if (this.#resizeState === null) return;
    // A deferred result can land after the user closed the banner; never
    // repaint the main screen or resurrect the overlay for it.
    if (!this.#menu.open) return;
    this.#resizeState.hint = hint;
    this.refreshMenu();
  }

  /** Recompute and repaint the banner at the current local size. */
  refreshMenu(): void {
    if (!this.#menu.open) return;
    this.#renderer.setMenuOverlay(this.#menu.lines(this.#localSize));
  }

  restoreSync(): void {
    if (this.#disposed) return;
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    const reset = this.#modes.reset();
    if (reset.length > 0) this.#renderer.writeControl(reset);
    this.#renderer.dispose();
    this.#mirror.setOnParsed(null);
    this.#disposed = true;
  }

  dispose(): void {
    this.restoreSync();
  }

  #handleMenuAction(action: MenuAction): void {
    if (action.type === "copy-config") {
      this.#renderer.copyText(this.#menuOptions?.copyText ?? "");
      return;
    }
    if (action.type === "copy-invite") {
      const url = this.#menuOptions?.inviteUrl;
      if (url !== undefined) this.#renderer.copyText(url);
      return;
    }
    if (action.type === "resize" && this.#resizeState?.fixed === true) {
      // Fixed windows keep the size page open and report the result through
      // setMenuResizeResult(); the session owns the PTY update.
      this.#menuOptions?.onAction(action);
      return;
    }
    // reconnect/resize/disconnect close the menu before acting.
    this.#menu.close();
    this.#renderer.setMenuOverlay(null);
    this.#menuOptions?.onAction(action);
  }

  #handleParsed(): void {
    if (this.#disposed) return;
    this.#syncModes();
    this.#renderer.markViewportDirty();
  }

  #syncModes(): void {
    if (this.#disposed || !this.#started) return;
    const sequence = this.#modes.update(readTerminalInputModes(this.#mirror.term, this.#tracker));
    if (sequence.length > 0) this.#renderer.writeControl(sequence);
  }

  #forwardInput(chunk: Uint8Array): Uint8Array {
    this.#syncModes();
    this.#mouse.setMap(this.#renderer.layout);
    this.#mouse.setEncodeSgr(this.#tracker.modes.mouse1006);
    const translated = this.#mouse.translate(chunk);
    if (translated.byteLength > 0) this.#onInput(translated);
    if (this.#mouse.hasPending || this.#menu.hasPending) {
      this.#scheduleFlush();
    }
    return translated;
  }

  #scheduleFlush(): void {
    if (this.#flushTimer !== null || this.#disposed) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      if (this.#disposed) return;
      const pending = this.#menu.flushPending();
      if (pending.byteLength > 0) this.#forwardInput(pending);
      const pendingMouse = this.#mouse.flushPending();
      if (pendingMouse.byteLength > 0) this.#onInput(pendingMouse);
    }, MOUSE_FLUSH_MS);
    this.#flushTimer.unref?.();
  }
}
