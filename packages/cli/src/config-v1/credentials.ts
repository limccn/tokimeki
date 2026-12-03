/**
 * Line-oriented host credential store (`~/.tokimeki/credentials`).
 *
 * One tab-separated line per credential:
 *   namespace<TAB>token<TAB>relayUrl[<TAB>alias]
 *
 * The parser never logs token values. Errors carry the path and line number.
 */

import {
  ConfigError,
  HOST_NAMESPACE_PATTERN,
  MAX_HOST_TOKEN_LENGTH,
  normalizeRelayBaseUrl,
} from "../config.js";

export const CREDENTIALS_FILE_NAME = "credentials";
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const MAX_CREDENTIALS_BYTES = 64 * 1024;

export interface CredentialEntry {
  readonly namespace: string;
  readonly token: string;
  readonly relayUrl: string;
  readonly alias: string | null;
  /** Alias when present, otherwise namespace. */
  readonly selector: string;
  /** Original line number for diagnostics; 0 for generated entries. */
  readonly line: number;
}

export type CredentialLine =
  | { readonly kind: "entry"; readonly entry: CredentialEntry }
  | { readonly kind: "text"; readonly text: string };

export interface CredentialDocument {
  readonly lines: readonly CredentialLine[];
  readonly entries: readonly CredentialEntry[];
}

function lineError(path: string, line: number, message: string): ConfigError {
  return new ConfigError(`${path}: line ${line}: ${message}`);
}

function validateToken(path: string, line: number, token: string): string {
  if (token.length === 0 || token.length > MAX_HOST_TOKEN_LENGTH) {
    throw lineError(path, line, `token must be 1..${MAX_HOST_TOKEN_LENGTH} characters`);
  }
  for (const char of token) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) {
      throw lineError(path, line, "token must not contain whitespace or control characters");
    }
  }
  return token;
}

function validateAlias(path: string, line: number, alias: string): string {
  if (!ALIAS_PATTERN.test(alias)) {
    throw lineError(path, line, "alias must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$");
  }
  return alias;
}

function parseEntry(path: string, line: number, raw: string): CredentialEntry {
  const columns = raw.split("\t");
  if (columns.length !== 3 && columns.length !== 4) {
    throw lineError(path, line, "expected 3 or 4 tab-separated columns");
  }
  const namespaceRaw = columns[0] ?? "";
  const tokenRaw = columns[1] ?? "";
  const relayRaw = columns[2] ?? "";
  const aliasRaw = columns[3];
  const namespace = namespaceRaw.trim();
  if (!HOST_NAMESPACE_PATTERN.test(namespace)) {
    throw lineError(path, line, "namespace must match ^[a-z0-9][a-z0-9_-]{0,31}$");
  }
  const token = validateToken(path, line, tokenRaw);
  let relayUrl: string;
  try {
    relayUrl = normalizeRelayBaseUrl(relayRaw.trim());
  } catch (error) {
    throw lineError(path, line, error instanceof Error ? error.message : "relay URL is invalid");
  }
  let alias: string | null = null;
  if (aliasRaw !== undefined) {
    const trimmed = aliasRaw.trim();
    if (trimmed.length === 0) throw lineError(path, line, "alias must not be empty");
    alias = validateAlias(path, line, trimmed);
  }
  return {
    namespace,
    token,
    relayUrl,
    alias,
    selector: alias ?? namespace,
    line,
  };
}

/**
 * Parse the text file. Blank lines and lines whose first non-space character
 * is `#` are preserved as text. A leading BOM is stripped.
 */
export function parseCredentialsDocument(text: string, path = "credentials"): CredentialDocument {
  if (Buffer.byteLength(text, "utf8") > MAX_CREDENTIALS_BYTES) {
    throw new ConfigError(`${path} is larger than ${MAX_CREDENTIALS_BYTES} bytes`);
  }
  const normalized = text.startsWith("﻿") ? text.slice(1) : text;
  const rawLines = normalized.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const lines: CredentialLine[] = [];
  const entries: CredentialEntry[] = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index] ?? "";
    const line = index + 1;
    if (raw.trim().length === 0 || raw.trimStart().startsWith("#")) {
      lines.push({ kind: "text", text: raw });
      continue;
    }
    const entry = parseEntry(path, line, raw);
    lines.push({ kind: "entry", entry });
    entries.push(entry);
  }
  validateEntries(path, entries);
  return { lines, entries };
}

function validateEntries(path: string, entries: readonly CredentialEntry[]): void {
  const namespaces = new Set(entries.map((entry) => entry.namespace));
  const aliases = new Set<string>();
  const selectors = new Set<string>();
  const relayNamespace = new Set<string>();
  for (const entry of entries) {
    if (entry.alias !== null) {
      if (entry.alias !== entry.namespace && namespaces.has(entry.alias)) {
        throw lineError(path, entry.line, `alias "${entry.alias}" collides with a namespace`);
      }
      if (aliases.has(entry.alias)) {
        throw lineError(path, entry.line, `duplicate alias "${entry.alias}"`);
      }
      aliases.add(entry.alias);
    }
    if (selectors.has(entry.selector)) {
      throw lineError(path, entry.line, `duplicate selector "${entry.selector}"`);
    }
    selectors.add(entry.selector);
    const key = `${entry.relayUrl}\u0000${entry.namespace}`;
    if (relayNamespace.has(key)) {
      throw lineError(
        path,
        entry.line,
        `duplicate credential for ${entry.relayUrl} namespace ${entry.namespace}`,
      );
    }
    relayNamespace.add(key);
  }
}

export function formatCredentialEntry(entry: CredentialEntry): string {
  return [
    entry.namespace,
    entry.token,
    entry.relayUrl,
    ...(entry.alias === null ? [] : [entry.alias]),
  ].join("\t");
}

export function serializeCredentialsDocument(document: CredentialDocument): string {
  if (document.lines.length === 0) return "";
  const lines = document.lines.map((line) =>
    line.kind === "entry" ? formatCredentialEntry(line.entry) : line.text,
  );
  return `${lines.join("\n")}\n`;
}

export function findCredential(
  entries: readonly CredentialEntry[],
  selector: string,
): CredentialEntry | undefined {
  const exact = entries.find((entry) => entry.selector === selector);
  if (exact !== undefined) return exact;
  // Alias first, then a unique namespace. validateEntries rejects an alias
  // that collides with another namespace, so this cannot be ambiguous.
  const byNamespace = entries.filter((entry) => entry.namespace === selector);
  return byNamespace.length === 1 ? byNamespace[0] : undefined;
}

export function findCredentialByRelayNamespace(
  entries: readonly CredentialEntry[],
  relayUrl: string,
  namespace: string,
): CredentialEntry | undefined {
  return entries.find((entry) => entry.relayUrl === relayUrl && entry.namespace === namespace);
}

export interface UpsertCredentialInput {
  readonly namespace: string;
  readonly token: string;
  readonly relayUrl: string;
  readonly alias?: string | null;
}

/**
 * Insert or replace a credential (dedupe by relay+namespace). Existing
 * comments/blank lines and unrelated lines are preserved. The new entry is
 * appended when no matching line exists.
 */
export function upsertCredential(
  document: CredentialDocument,
  input: UpsertCredentialInput,
): CredentialDocument {
  const namespace = input.namespace.trim();
  if (!HOST_NAMESPACE_PATTERN.test(namespace)) {
    throw new ConfigError("credentials: namespace must match ^[a-z0-9][a-z0-9_-]{0,31}$");
  }
  const token = validateToken("credentials", 0, input.token);
  let relayUrl: string;
  try {
    relayUrl = normalizeRelayBaseUrl(input.relayUrl.trim());
  } catch (error) {
    throw new ConfigError(
      `credentials: ${error instanceof Error ? error.message : "relay URL is invalid"}`,
    );
  }
  const existing = document.entries.find(
    (candidate) => candidate.relayUrl === relayUrl && candidate.namespace === namespace,
  );
  // Omitting `alias` preserves an existing one; `null` explicitly removes it.
  const alias =
    input.alias === undefined
      ? (existing?.alias ?? null)
      : input.alias === null
        ? null
        : validateAlias("credentials", 0, input.alias.trim());
  const entry: CredentialEntry = {
    namespace,
    token,
    relayUrl,
    alias,
    selector: alias ?? namespace,
    line: 0,
  };
  const lines = [...document.lines];
  const index = lines.findIndex(
    (line) =>
      line.kind === "entry" &&
      line.entry.relayUrl === entry.relayUrl &&
      line.entry.namespace === entry.namespace,
  );
  if (index >= 0) {
    lines[index] = { kind: "entry", entry };
  } else {
    lines.push({ kind: "entry", entry });
  }
  const entries = lines
    .filter((line): line is { kind: "entry"; entry: CredentialEntry } => line.kind === "entry")
    .map((line) => line.entry);
  validateEntries("credentials", entries);
  return { lines, entries };
}

export function removeCredential(
  document: CredentialDocument,
  selector: string,
): CredentialDocument {
  const lines = document.lines.filter(
    (line) => !(line.kind === "entry" && line.entry.selector === selector),
  );
  const entries = lines
    .filter((line): line is { kind: "entry"; entry: CredentialEntry } => line.kind === "entry")
    .map((line) => line.entry);
  return { lines, entries };
}

/** Replace all entries while preserving comments/blank lines. */
export function replaceCredentialEntries(
  document: CredentialDocument,
  entries: readonly UpsertCredentialInput[],
): CredentialDocument {
  const textLines = document.lines.filter((line) => line.kind === "text");
  let next: CredentialDocument = { lines: textLines, entries: [] };
  for (const entry of entries) {
    next = upsertCredential(next, entry);
  }
  return next;
}

export const CREDENTIALS_MAX_BYTES = MAX_CREDENTIALS_BYTES;
