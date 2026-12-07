/**
 * Local F12 connection-menu controller (v1.4-D; v1.9 banner log page).
 *
 * Keys are consumed locally while the menu, its log/share page, or the resize
 * editor is open and never reach the hosted PTY; bytes typed before the
 * opening trigger in the same chunk are forwarded. F11 is no longer a local
 * shortcut: while the banner is closed its bytes pass through to the hosted
 * program, and while the banner is open it is consumed without switching
 * pages.
 */

import type { ActiveInviteKey } from "../../invite.js";
import type { TerminalSize } from "./geometry.js";
import { menuInnerWidth } from "./renderer.js";

export const F11_SEQUENCE = "\x1b[23~";
export const F12_SEQUENCE = "\x1b[24~";

/** Fixed rows used by the log page title, position line, gaps and footer. */
const LOG_PAGE_CHROME_ROWS = 5;
const DEFAULT_LOCAL: TerminalSize = { cols: 80, rows: 24 };

export interface MenuItem {
  readonly id: string;
  readonly label: string;
}

export interface MenuModel {
  readonly title: string;
  readonly lines: readonly string[];
  readonly items: readonly MenuItem[];
}

export type MenuAction =
  | { readonly type: "copy-config" }
  | { readonly type: "copy-invite" }
  | { readonly type: "reconnect" }
  | { readonly type: "disconnect" }
  | { readonly type: "resize"; readonly cols: number; readonly rows: number };

export interface ResizeEditorOptions {
  cols: number;
  rows: number;
  policy: string;
  /** Fixed host: Enter keeps the editor open and reports an in-page result. */
  fixed: boolean;
  /**
   * Latest in-page result (gate reason, applied/pending counts). Cleared when
   * the editor opens or the pending numbers are edited again.
   */
  hint?: string;
}

/** Paged access to the renderer's debug log ring (newest page first). */
export interface MenuLogPageProvider {
  /** Number of retained log lines. */
  total(): number;
  /** The last `count` lines ending `offset` lines before the newest line. */
  lines(count: number, offset: number): readonly string[];
}

/** Layout context handed to the F12 share page provider. */
export interface MenuSharePageContext {
  /** Banner inner text width (`menuInnerWidth(localCols)`). */
  readonly innerWidth: number;
  /** Rows the banner can render (`local.rows - 2`). */
  readonly maxRows: number;
}

/** Local-only share page content (capability secret; never logged/persisted). */
export interface MenuSharePageProvider {
  lines(context: MenuSharePageContext): readonly string[];
}

export interface MenuControllerOptions {
  readonly key: ActiveInviteKey;
  /** False keeps F12/Ctrl-] as ordinary TUI input. */
  readonly menuEnabled?: boolean;
  readonly getModel: (options: { readonly revealToken: boolean }) => MenuModel;
  readonly onAction: (action: MenuAction) => void;
  readonly resize?: ResizeEditorOptions;
  /** Debug log page; without it `d` and the log item do nothing. */
  readonly logPage?: MenuLogPageProvider;
  /** Share QR/URL page; without it `q` and the share item do nothing. */
  readonly sharePage?: MenuSharePageProvider;
}

export interface MenuKeyResult {
  /** Bytes that may still be sent to the hosted TUI. */
  readonly remaining: Uint8Array;
  readonly open: boolean;
  /** True when the overlay content or open state changed. */
  readonly changed: boolean;
}

const ESC = 0x1b;
const CTRL_BRACKET = 0x1d;
const CTRL_C = 0x03;
const LOWER_A = 0x61;
const LOWER_B = 0x62;
const LOWER_C = 0x63;
const LOWER_D = 0x64;
const LOWER_L = 0x6c;
const LOWER_M = 0x6d;
const LOWER_Q = 0x71;
const LOWER_S = 0x73;
const UPPER_C = 0x43;
const UPPER_Q = 0x51;
const UPPER_S = 0x53;
const ENTER = 0x0d;
const NEWLINE = 0x0a;
const BACKSPACE = 0x08;
const DELETE = 0x7f;

export type SpecialKey =
  | "f11"
  | "f12"
  | "menu"
  | "up"
  | "down"
  | "left"
  | "right"
  | "pgup"
  | "pgdn"
  | "esc";

type Token =
  | { readonly kind: "byte"; readonly byte: number }
  | {
      readonly kind: "key";
      readonly key: SpecialKey;
    };

interface Scan {
  readonly tokens: readonly Token[];
  readonly pending: Uint8Array;
}

function pushRaw(tokens: Token[], bytes: Uint8Array): void {
  for (const byte of bytes) tokens.push({ kind: "byte", byte });
}

/** Parse CSI sequences for the keys the menu understands. */
function scan(chunk: Uint8Array): Scan {
  const tokens: Token[] = [];
  let index = 0;
  while (index < chunk.byteLength) {
    const byte = chunk[index] ?? 0;
    if (byte === CTRL_BRACKET) {
      tokens.push({ kind: "key", key: "menu" });
      index += 1;
      continue;
    }
    if (byte !== ESC) {
      tokens.push({ kind: "byte", byte });
      index += 1;
      continue;
    }
    const next = chunk[index + 1];
    if (next === undefined) {
      return { tokens, pending: chunk.slice(index) };
    }
    if (next !== 0x5b) {
      tokens.push({ kind: "key", key: "esc" });
      index += 1;
      continue;
    }
    let end = index + 2;
    while (end < chunk.byteLength) {
      const current = chunk[end] ?? 0;
      if (current >= 0x40 && current <= 0x7e) break;
      end += 1;
    }
    if (end >= chunk.byteLength) {
      return { tokens, pending: chunk.slice(index) };
    }
    const final = chunk[end] ?? 0;
    const params = Buffer.from(chunk.subarray(index + 2, end)).toString("ascii");
    const primary = Number.parseInt(params.split(";")[0] ?? "", 10);
    if (final === 0x7e) {
      if (primary === 23) tokens.push({ kind: "key", key: "f11" });
      else if (primary === 24) tokens.push({ kind: "key", key: "f12" });
      else if (primary === 5) tokens.push({ kind: "key", key: "pgup" });
      else if (primary === 6) tokens.push({ kind: "key", key: "pgdn" });
      else pushRaw(tokens, chunk.subarray(index, end + 1));
    } else if (final === 0x41) tokens.push({ kind: "key", key: "up" });
    else if (final === 0x42) tokens.push({ kind: "key", key: "down" });
    else if (final === 0x43) tokens.push({ kind: "key", key: "right" });
    else if (final === 0x44) tokens.push({ kind: "key", key: "left" });
    else pushRaw(tokens, chunk.subarray(index, end + 1));
    index = end + 1;
  }
  return { tokens, pending: new Uint8Array(0) };
}

/** Rebuild an unmodified key sequence for pass-through while the menu is closed. */
function keyBytes(key: SpecialKey): readonly number[] {
  switch (key) {
    case "esc":
      return [ESC];
    case "menu":
      return [CTRL_BRACKET];
    case "f12":
      return [ESC, 0x5b, 0x32, 0x34, 0x7e];
    case "f11":
      return [ESC, 0x5b, 0x32, 0x33, 0x7e];
    case "up":
      return [ESC, 0x5b, 0x41];
    case "down":
      return [ESC, 0x5b, 0x42];
    case "right":
      return [ESC, 0x5b, 0x43];
    case "left":
      return [ESC, 0x5b, 0x44];
    case "pgup":
      return [ESC, 0x5b, 0x35, 0x7e];
    case "pgdn":
      return [ESC, 0x5b, 0x36, 0x7e];
  }
}

export class MenuController {
  readonly #key: ActiveInviteKey;
  readonly #menuEnabled: boolean;
  readonly #getModel: MenuControllerOptions["getModel"];
  readonly #onAction: MenuControllerOptions["onAction"];
  readonly #resize: ResizeEditorOptions | null;
  readonly #logPageProvider: MenuLogPageProvider | null;
  readonly #sharePageProvider: MenuSharePageProvider | null;
  #buffer: Uint8Array = new Uint8Array(0);
  #open = false;
  #revealToken = false;
  #editor: { cols: number; rows: number } | null = null;
  #logPage = false;
  #sharePage = false;
  #logOffset = 0;
  #local: TerminalSize = DEFAULT_LOCAL;

  constructor(options: MenuControllerOptions) {
    this.#key = options.key;
    this.#menuEnabled = options.menuEnabled !== false;
    this.#getModel = options.getModel;
    this.#onAction = options.onAction;
    this.#resize = options.resize ?? null;
    this.#logPageProvider = options.logPage ?? null;
    this.#sharePageProvider = options.sharePage ?? null;
  }

  get open(): boolean {
    return this.#open;
  }

  get revealToken(): boolean {
    return this.#revealToken;
  }

  get editingResize(): boolean {
    return this.#editor !== null;
  }

  get viewingLog(): boolean {
    return this.#logPage;
  }

  get viewingShare(): boolean {
    return this.#sharePage;
  }

  get hasPending(): boolean {
    return this.#buffer.byteLength > 0;
  }

  /** Release a held partial escape sequence as ordinary input. */
  flushPending(): Uint8Array {
    const pending = this.#buffer;
    this.#buffer = new Uint8Array(0);
    return pending;
  }

  /** Lines for the current overlay (menu, log page, share page, or editor). */
  lines(local?: TerminalSize): readonly string[] {
    if (local !== undefined) this.#setLocal(local);
    if (this.#logPage) return this.#logPageLines();
    if (this.#sharePage) return this.#sharePageLines();
    if (this.#editor !== null) return this.#editorLines();
    const model = this.#getModel({ revealToken: this.#revealToken });
    const lines = [model.title, "", ...model.lines, ""];
    const inner = menuInnerWidth(this.#local.cols);
    model.items.forEach((item, index) => {
      const entry = `  ${index + 1}. ${item.label}`;
      // Mirror the mock: shortcut-bearing items show their key at the far
      // right of the banner, when there is room for it.
      const hint = this.#itemHint(item.id);
      if (hint !== null && entry.length + 2 <= inner) {
        lines.push(`${entry}${" ".repeat(inner - entry.length - 1)}${hint}`);
        return;
      }
      lines.push(entry);
    });
    lines.push("");
    const keys = ["1-9 select", "c copy", "s token"];
    if (this.#logPageProvider !== null) keys.push("d logs");
    if (this.#sharePageProvider !== null) keys.push("q share");
    keys.push("Esc close");
    lines.push(keys.join("   "));
    return lines;
  }

  /**
   * Route one stdin chunk through the banner state machine.
   *
   * `local` is the current local terminal size. It is applied before any key
   * is handled so a single chunk such as `F12 d PgUp` pages the log with the
   * real page height instead of the constructor default. When omitted, the
   * size from the last `lines()` call is kept.
   */
  handle(chunk: Uint8Array, local?: TerminalSize): MenuKeyResult {
    if (local !== undefined) this.#setLocal(local);
    let input: Uint8Array = chunk;
    if (this.#buffer.byteLength > 0) {
      const merged = new Uint8Array(this.#buffer.byteLength + chunk.byteLength);
      merged.set(this.#buffer, 0);
      merged.set(chunk, this.#buffer.byteLength);
      this.#buffer = new Uint8Array(0);
      input = merged;
    }
    const result = scan(input);
    this.#buffer = result.pending;
    let tokens: readonly Token[] = result.tokens;
    // A lone Esc keypress arrives as a single-byte chunk. While the menu is
    // modal we can close/cancel immediately instead of waiting for the flush
    // timer; a split CSI sequence would still start with ESC + '[' in its next
    // chunk and is treated as ordinary input on flush.
    if (this.#open && result.pending.byteLength === 1 && result.pending[0] === ESC) {
      tokens = [...tokens, { kind: "key", key: "esc" }];
      this.#buffer = new Uint8Array(0);
    }
    let changed = false;
    const forwarded: number[] = [];

    for (const token of tokens) {
      if (this.#open) {
        if (token.kind === "byte") {
          changed = this.#handleOpenBytes(Uint8Array.of(token.byte)) || changed;
          continue;
        }
        if (token.key === "f11") {
          // Banner-internal pages never bind F11; consume it instead of
          // forwarding it to the hosted program.
          continue;
        }
        if (token.key === "f12") {
          if (this.#key === "f12") {
            this.#close();
            changed = true;
          }
          continue;
        }
        if (token.key === "menu") {
          if (this.#key === "ctrl-]") {
            this.#close();
            changed = true;
          }
          continue;
        }
        changed = this.#handleOpenKey(token.key) || changed;
        continue;
      }
      if (token.kind === "byte") {
        forwarded.push(token.byte);
        continue;
      }
      switch (token.key) {
        case "f12":
          if (this.#menuEnabled && this.#key === "f12") {
            this.#openMenu();
            changed = true;
          } else {
            for (const byte of keyBytes(token.key)) forwarded.push(byte);
          }
          break;
        case "menu":
          if (this.#menuEnabled && this.#key === "ctrl-]") {
            this.#openMenu();
            changed = true;
          } else {
            forwarded.push(CTRL_BRACKET);
          }
          break;
        default:
          for (const byte of keyBytes(token.key)) forwarded.push(byte);
          break;
      }
    }

    return {
      remaining: Uint8Array.from(forwarded),
      open: this.#open,
      changed,
    };
  }

  /** Close the menu and forget transient reveal/editor/log state. */
  close(): void {
    this.#close();
  }

  #openMenu(): void {
    this.#open = true;
    this.#revealToken = false;
    this.#editor = null;
    this.#logPage = false;
    this.#sharePage = false;
    this.#logOffset = 0;
  }

  #close(): void {
    this.#open = false;
    this.#revealToken = false;
    this.#editor = null;
    this.#logPage = false;
    this.#sharePage = false;
    this.#logOffset = 0;
  }

  #setLocal(local: TerminalSize): void {
    this.#local = {
      cols: Math.max(1, Math.floor(local.cols)),
      rows: Math.max(1, Math.floor(local.rows)),
    };
  }

  #editorLines(): readonly string[] {
    const editor = this.#editor;
    if (editor === null) return [];
    const fixed = this.#resize?.fixed === true;
    const policy = fixed ? "fixed" : (this.#resize?.policy ?? "latest");
    const head = [
      "TOKIMEKI WINDOW SIZE",
      "",
      `current: ${editor.cols} x ${editor.rows}`,
      `policy: ${policy}`,
    ];
    const hint = this.#resize?.hint ?? "";
    if (hint.length > 0) {
      return [...head, "", ...hint.split("\n"), "", "Enter apply again · Esc back"];
    }
    return [
      ...head,
      "",
      "a  80x24",
      "b  120x40",
      "c  160x48",
      "m  60x48   phone portrait",
      "l  120x18  phone landscape",
      "",
      "left/right cols ±1    up/down rows ±1",
      "PgUp/PgDn rows ±10",
      "Enter apply · Esc back",
    ];
  }

  #logPageRows(): number {
    return Math.max(1, this.#local.rows - 2 - LOG_PAGE_CHROME_ROWS);
  }

  #logPageLines(): readonly string[] {
    const provider = this.#logPageProvider;
    if (provider === null) return [];
    const count = this.#logPageRows();
    const total = provider.total();
    const maxOffset = Math.max(0, total - count);
    this.#logOffset = Math.min(this.#logOffset, maxOffset);
    const width = menuInnerWidth(this.#local.cols);
    const pages = Math.max(1, Math.ceil(total / count));
    const page = Math.max(1, pages - Math.ceil(this.#logOffset / count));
    const position = `page ${page}/${pages}${this.#logOffset === 0 ? " · newest" : ""}`;
    return [
      "TOKIMEKI  debug log",
      position,
      "",
      ...provider.lines(count, this.#logOffset).map((line) => this.#truncate(line, width)),
      "",
      "PgUp older page · PgDn newer page · Esc back",
    ];
  }

  #sharePageLines(): readonly string[] {
    const provider = this.#sharePageProvider;
    if (provider === null) return [];
    return provider.lines({
      innerWidth: menuInnerWidth(this.#local.cols),
      maxRows: Math.max(1, this.#local.rows - 2),
    });
  }

  #itemHint(id: string): string | null {
    if (id === "debug-log") return this.#logPageProvider === null ? null : "d";
    if (id === "share-qr") return this.#sharePageProvider === null ? null : "q";
    return null;
  }

  #truncate(line: string, width: number): string {
    return line.length > width ? line.slice(0, width) : line;
  }

  #handleOpenKey(key: SpecialKey): boolean {
    if (this.#logPage) {
      if (key === "esc") {
        this.#logPage = false;
        this.#logOffset = 0;
        return true;
      }
      if (key === "pgup") return this.#scrollLogPage(true);
      if (key === "pgdn") return this.#scrollLogPage(false);
      return false;
    }
    if (this.#sharePage) {
      if (key === "esc") {
        this.#sharePage = false;
        return true;
      }
      return false;
    }
    if (this.#editor !== null) {
      const editor = this.#editor;
      switch (key) {
        case "esc":
          this.#editor = null;
          return true;
        case "left":
          this.#clearHint();
          editor.cols = Math.max(1, editor.cols - 1);
          return true;
        case "right":
          this.#clearHint();
          editor.cols = Math.min(999, editor.cols + 1);
          return true;
        case "up":
          this.#clearHint();
          editor.rows = Math.min(999, editor.rows + 1);
          return true;
        case "down":
          this.#clearHint();
          editor.rows = Math.max(1, editor.rows - 1);
          return true;
        case "pgup":
          this.#clearHint();
          editor.rows = Math.min(999, editor.rows + 10);
          return true;
        case "pgdn":
          this.#clearHint();
          editor.rows = Math.max(1, editor.rows - 10);
          return true;
        default:
          return false;
      }
    }
    if (key === "esc") {
      this.#close();
      return true;
    }
    return false;
  }

  #scrollLogPage(older: boolean): boolean {
    const provider = this.#logPageProvider;
    if (provider === null) return false;
    const rows = this.#logPageRows();
    const maxOffset = Math.max(0, provider.total() - rows);
    const next = older
      ? Math.min(maxOffset, this.#logOffset + rows)
      : Math.max(0, this.#logOffset - rows);
    if (next === this.#logOffset) return false;
    this.#logOffset = next;
    return true;
  }

  #clearHint(): void {
    if (this.#resize !== null) this.#resize.hint = undefined;
  }

  #openLogPage(): boolean {
    if (this.#logPageProvider === null) return false;
    this.#logPage = true;
    this.#logOffset = 0;
    return true;
  }

  #openSharePage(): boolean {
    if (this.#sharePageProvider === null) return false;
    this.#sharePage = true;
    return true;
  }

  #handleOpenBytes(bytes: Uint8Array): boolean {
    let changed = false;
    for (const byte of bytes) {
      if (!this.#open) return changed;
      if (this.#logPage) {
        // The log page is read-only; plain bytes are consumed.
        continue;
      }
      if (this.#sharePage) {
        // The share page is modal: q/Q returns to the menu, everything else is
        // consumed and never reaches the hosted PTY.
        if (byte === LOWER_Q || byte === UPPER_Q) {
          this.#sharePage = false;
          changed = true;
        }
        continue;
      }
      if (this.#editor !== null) {
        const editor = this.#editor;
        if (byte === LOWER_A) {
          this.#clearHint();
          editor.cols = 80;
          editor.rows = 24;
          changed = true;
          continue;
        }
        if (byte === LOWER_B) {
          this.#clearHint();
          editor.cols = 120;
          editor.rows = 40;
          changed = true;
          continue;
        }
        if (byte === LOWER_C) {
          this.#clearHint();
          editor.cols = 160;
          editor.rows = 48;
          changed = true;
          continue;
        }
        if (byte === LOWER_M) {
          this.#clearHint();
          editor.cols = 60;
          editor.rows = 48;
          changed = true;
          continue;
        }
        if (byte === LOWER_L) {
          this.#clearHint();
          editor.cols = 120;
          editor.rows = 18;
          changed = true;
          continue;
        }
        if (byte === ENTER || byte === NEWLINE) {
          if (this.#resize?.fixed === true) {
            // A fixed host keeps the size page open so it can report the
            // result; the host applies the resize and writes the hint.
            this.#onAction({ type: "resize", cols: editor.cols, rows: editor.rows });
            changed = true;
            continue;
          }
          this.#editor = null;
          this.#close();
          this.#onAction({ type: "resize", cols: editor.cols, rows: editor.rows });
          return true;
        }
        if (byte === BACKSPACE || byte === DELETE) {
          this.#editor = null;
          return true;
        }
        continue;
      }
      if (byte === ESC || byte === CTRL_C) {
        this.#close();
        return true;
      }
      if (byte === LOWER_C || byte === UPPER_C) {
        this.#onAction({ type: "copy-config" });
        continue;
      }
      if (byte === LOWER_S || byte === UPPER_S) {
        this.#revealToken = !this.#revealToken;
        changed = true;
        continue;
      }
      if (byte === LOWER_D) {
        changed = this.#openLogPage() || changed;
        continue;
      }
      if (byte === LOWER_Q || byte === UPPER_Q) {
        changed = this.#openSharePage() || changed;
        continue;
      }
      if (byte >= 0x31 && byte <= 0x39) {
        const index = byte - 0x31;
        const model = this.#getModel({ revealToken: this.#revealToken });
        const item = model.items[index];
        if (item === undefined) continue;
        if (item.id === "show-token") {
          this.#revealToken = !this.#revealToken;
          changed = true;
          continue;
        }
        if (item.id === "resize") {
          const size = this.#resize;
          if (size !== null) {
            size.hint = undefined;
            this.#editor = { cols: size.cols, rows: size.rows };
            changed = true;
          }
          continue;
        }
        if (item.id === "debug-log") {
          changed = this.#openLogPage() || changed;
          continue;
        }
        if (item.id === "share-qr") {
          changed = this.#openSharePage() || changed;
          continue;
        }
        if (item.id === "status") continue;
        if (item.id === "copy-config") this.#onAction({ type: "copy-config" });
        else if (item.id === "copy-invite") this.#onAction({ type: "copy-invite" });
        else if (item.id === "reconnect") this.#onAction({ type: "reconnect" });
        else if (item.id === "disconnect") this.#onAction({ type: "disconnect" });
      }
    }
    return changed;
  }
}
