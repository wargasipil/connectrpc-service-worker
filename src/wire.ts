// The messages a call sends over its port. Each call opens its own port, so
// messages carry no call id. Chrome serializes port messages as JSON unless
// the extension opts into structured clone, so bytes travel as base64 text by
// default (see Payload). docs/protocol.md describes the exchange.

import { base64Decode, base64Encode } from "@bufbuild/protobuf/wire";

/** Version of the message exchange; sent in "call" and "accept". */
export const protocolVersion = 1;

/** Port name used when none is given. Both ends must use the same name. */
export const defaultPortName = "connectrpc-service-worker";

/** Bytes per "data" message, before base64. Chrome refuses messages over 64 MiB. */
export const defaultMaxChunkBytes = 1024 * 1024;

/**
 * Bytes in a message: base64 text, or a Uint8Array when the extension
 * uses structured clone. Receivers accept both.
 */
export type Payload = string | Uint8Array;

/** Headers as name/value pairs; Headers objects don't survive serialization. */
export type HeaderList = [string, string][];

/**
 * How bytes are put into messages:
 * - "auto": raw Uint8Array when the extension's manifest sets
 *   `"message_serialization": "structured_clone"`, base64 otherwise.
 *   Web pages can't read the manifest, so they always send base64.
 * - "base64": always base64 text. Works everywhere.
 * - "raw": always Uint8Array. Only for structured clone extensions.
 */
export type PayloadEncoding = "auto" | "base64" | "raw";

/** Messages from the caller to the service worker. */
export type ClientMessage =
  | { t: "call"; v: number; path: string; header: HeaderList }
  | { t: "data"; d: Payload }
  | { t: "close" }
  | { t: "ping" };

/** Messages from the service worker to the caller. */
export type ServerMessage =
  | { t: "accept"; v: number }
  | { t: "head"; status: number; header: HeaderList }
  | { t: "data"; d: Payload }
  | { t: "end"; trailer: HeaderList }
  | { t: "error"; code: string; message: string };

/** Reads a message from the caller; undefined if it is malformed. */
export function parseClientMessage(m: unknown): ClientMessage | undefined {
  if (!isObject(m)) return undefined;
  switch (m.t) {
    case "call":
      return typeof m.v === "number" && typeof m.path === "string" && isHeaderList(m.header)
        ? { t: "call", v: m.v, path: m.path, header: m.header }
        : undefined;
    case "data":
      return isPayload(m.d) ? { t: "data", d: m.d } : undefined;
    case "close":
      return { t: "close" };
    case "ping":
      return { t: "ping" };
    default:
      return undefined;
  }
}

/** Reads a message from the service worker; undefined if it is malformed. */
export function parseServerMessage(m: unknown): ServerMessage | undefined {
  if (!isObject(m)) return undefined;
  switch (m.t) {
    case "accept":
      return typeof m.v === "number" ? { t: "accept", v: m.v } : undefined;
    case "head":
      return typeof m.status === "number" && isHeaderList(m.header)
        ? { t: "head", status: m.status, header: m.header }
        : undefined;
    case "data":
      return isPayload(m.d) ? { t: "data", d: m.d } : undefined;
    case "end":
      return isHeaderList(m.trailer) ? { t: "end", trailer: m.trailer } : undefined;
    case "error":
      return typeof m.code === "string" && typeof m.message === "string"
        ? { t: "error", code: m.code, message: m.message }
        : undefined;
    default:
      return undefined;
  }
}

export function headersToList(header: Headers | undefined): HeaderList {
  const list: HeaderList = [];
  header?.forEach((value, name) => list.push([name, value]));
  return list;
}

/** Throws a TypeError for invalid header names or values. */
export function listToHeaders(list: HeaderList): Headers {
  return new Headers(list);
}

/** Puts bytes into a message, as raw bytes or base64 text. */
export function encodePayload(bytes: Uint8Array, raw: boolean): Payload {
  if (!raw) return base64Encode(bytes, "std");
  // Structured clone copies a view's whole buffer, so send a tight copy
  // when the view is a slice of something bigger.
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
}

/** Reads bytes from a message. Throws on invalid base64. */
export function decodePayload(payload: Payload): Uint8Array {
  if (typeof payload === "string") return base64Decode(payload);
  if (payload instanceof Uint8Array) return payload;
  const view = payload as ArrayBufferView;
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

/** Splits bytes into pieces of at most max bytes. */
export function* chunks(bytes: Uint8Array, max: number): Generator<Uint8Array> {
  if (bytes.byteLength <= max) {
    yield bytes;
    return;
  }
  for (let i = 0; i < bytes.byteLength; i += max) {
    yield bytes.subarray(i, Math.min(i + max, bytes.byteLength));
  }
}

/** Resolves "auto" against what the extension uses. */
export function rawPayloads(encoding: PayloadEncoding, structuredClone: boolean): boolean {
  return encoding === "raw" || (encoding === "auto" && structuredClone);
}

/** Checks a non-negative number option; undefined keeps the default. */
export function checkNumberOption(name: string, value: number | undefined, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new TypeError(`@wargasipil/connectrpc-service-worker: ${name} must be a number >= ${min}, got ${String(value)}`);
  }
  return value;
}

function isObject(m: unknown): m is Record<string, unknown> {
  return typeof m === "object" && m !== null;
}

function isHeaderList(v: unknown): v is HeaderList {
  return (
    Array.isArray(v) &&
    v.every((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string")
  );
}

function isPayload(v: unknown): v is Payload {
  return typeof v === "string" || ArrayBuffer.isView(v);
}
