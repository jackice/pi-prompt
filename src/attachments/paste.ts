import { extname } from "node:path";

import { isVideoPath } from "./video.ts";

const START = "\x1b[200~";
const END = "\x1b[201~";
const MAX_PAYLOAD_LENGTH = 64 * 1024;
const MAX_PATHS = 32;
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
const SCHEME = /^[a-z][a-z\d+.-]*:/i;

export type MediaPasteEvent =
  | { type: "input"; data: string }
  | { type: "media"; paths: string[]; raw: string }
  | { type: "text-paste"; text: string; raw: string };

export interface MediaPasteOptions {
  /** UTF-16 code units retained before switching this paste to streaming passthrough. */
  maxPayloadLength?: number;
  maxPaths?: number;
  /** 完整非媒体帧发出 text-paste，而不是原样 input；默认关闭以保持既有解析契约。 */
  textPaste?: boolean;
  /** 可选 UTF-8 字节预算；与 UTF-16 maxPayloadLength 同时生效。 */
  maxPayloadBytes?: number;
}

/** Longest suffix that could become a marker on the next feed; at most five units. */
function markerPrefixLength(text: string, from: number, marker: string): number {
  for (let length = Math.min(marker.length - 1, text.length - from); length > 0; length--) {
    if (text.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

/** Restricted shell word decoding, never expansion or execution. All words must be media. */
function mediaPaths(payload: string, maxPaths: number): string[] | undefined {
  if (payload.length > MAX_PAYLOAD_LENGTH) return undefined;
  const paths: string[] = [];
  let word = "";
  let quote: "'" | '"' | undefined;
  let started = false;
  for (let index = 0; index <= payload.length; index++) {
    const character = payload[index];
    if (character === undefined || (!quote && /[ \t\r\n]/.test(character))) {
      if (quote) return undefined;
      if (!started) continue;
      if (!word || UNSAFE_CHARACTERS.test(word) || SCHEME.test(word) || word.startsWith("//") ||
          (!/\.(?:png|jpe?g|webp)$/i.test(extname(word)) && !isVideoPath(word)) || paths.length >= maxPaths) return undefined;
      paths.push(word);
      word = "";
      started = false;
      continue;
    }
    if (UNSAFE_CHARACTERS.test(character)) return undefined;
    started = true;
    if (quote === "'") {
      if (character === "'") quote = undefined;
      else word += character;
    } else if (character === "\\") {
      const next = payload[index + 1];
      if (next === undefined || UNSAFE_CHARACTERS.test(next)) return undefined;
      // In double quotes only these characters lose their backslash (POSIX shell words).
      if (quote === '"' && !/[\\"$`]/.test(next)) word += character;
      else { word += next; index++; }
    } else if (quote === '"') {
      if (character === '"') quote = undefined;
      else if (character === "$" || character === "`") return undefined;
      else word += character;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/[;$`|&<>()*?{}\[\]#!]/.test(character)) {
      return undefined;
    } else {
      word += character;
    }
  }
  return paths.length ? paths : undefined;
}

/** Only call at an explicit paste/clipboard boundary, never on a draft or message. */
export function parseMediaPaths(payload: string): readonly string[] | undefined {
  if (payload.length > MAX_PAYLOAD_LENGTH) return undefined;
  return mediaPaths(payload, MAX_PATHS);
}

/**
 * Feed only raw public Editor.handleInput data, before delegating to the native editor.
 * `input` events must be forwarded unchanged and in order. A `media` event is only a
 * candidate: consume it if the attachment owner accepts every path, otherwise forward
 * its `raw` to the native editor. No files are opened and no clipboard access occurs.
 *
 * The owner must call flush() on cancellation, lifecycle teardown or its input timeout,
 * forwarding its input events before reset. This releases incomplete markers/pastes;
 * without a terminal end marker no media event can ever be emitted. Ctrl+V's native
 * onPasteImage callback has no bytes and is deliberately not intercepted here.
 */
export class MediaPasteParser {
  private mode: "idle" | "paste" | "passthrough" = "idle";
  private tail = "";
  private parts: string[] = [];
  private length = 0;
  private readonly maxPayloadLength: number;
  private readonly maxPaths: number;
  private readonly textPaste: boolean;
  private readonly maxPayloadBytes: number | undefined;
  private bytes = 0;

  constructor(options: MediaPasteOptions = {}) {
    this.maxPayloadLength = options.maxPayloadLength ?? MAX_PAYLOAD_LENGTH;
    this.maxPaths = options.maxPaths ?? MAX_PATHS;
    this.textPaste = options.textPaste === true;
    this.maxPayloadBytes = options.maxPayloadBytes;
    if (!Number.isSafeInteger(this.maxPayloadLength) || this.maxPayloadLength < 1 ||
        !Number.isSafeInteger(this.maxPaths) || this.maxPaths < 1 ||
        (this.maxPayloadBytes !== undefined && (!Number.isSafeInteger(this.maxPayloadBytes) || this.maxPayloadBytes < 1))) {
      throw new RangeError("Media paste limits must be positive safe integers.");
    }
  }

  get pending(): boolean { return this.mode !== "idle" || this.tail.length > 0; }

  get inPaste(): boolean { return this.mode !== "idle"; }

  feed(data: string): MediaPasteEvent[] {
    const events: MediaPasteEvent[] = [];
    if (!data) return events;
    const text = this.tail ? this.tail + data : data;
    this.tail = "";
    let offset = 0;
    while (offset < text.length) {
      if (this.mode === "idle") {
        const start = text.indexOf(START, offset);
        if (start === -1) {
          const end = text.length - markerPrefixLength(text, offset, START);
          if (end > offset) events.push({ type: "input", data: text.slice(offset, end) });
          this.tail = text.slice(end);
          break;
        }
        if (start > offset) events.push({ type: "input", data: text.slice(offset, start) });
        this.mode = "paste";
        offset = start + START.length;
        continue;
      }

      const end = text.indexOf(END, offset);
      const stop = end === -1 ? text.length - markerPrefixLength(text, offset, END) : end;
      const segment = text.slice(offset, stop);
      const segmentBytes = this.maxPayloadBytes === undefined ? segment.length : Buffer.byteLength(segment, "utf8");
      const overLength = this.length + segment.length > this.maxPayloadLength;
      const overBytes = this.maxPayloadBytes !== undefined && this.bytes + segmentBytes > this.maxPayloadBytes;
      if (this.mode === "paste" && (overLength || overBytes)) {
        events.push({ type: "input", data: START + this.parts.join("") + segment });
        this.parts = [];
        this.length = 0;
        this.bytes = 0;
        this.mode = "passthrough";
      } else if (this.mode === "paste") {
        if (segment) {
          this.parts.push(segment);
          this.length += segment.length;
          this.bytes += segmentBytes;
        }
      } else if (segment) {
        events.push({ type: "input", data: segment });
      }

      if (end === -1) {
        this.tail = text.slice(stop);
        break;
      }
      if (this.mode === "paste") {
        const payload = this.parts.join("");
        const raw = START + payload + END;
        const paths = mediaPaths(payload, this.maxPaths);
        events.push(paths
          ? { type: "media", paths, raw }
          : this.textPaste ? { type: "text-paste", text: payload, raw } : { type: "input", data: raw });
        this.parts = [];
        this.length = 0;
        this.bytes = 0;
      } else {
        events.push({ type: "input", data: END });
      }
      this.mode = "idle";
      offset = end + END.length;
    }
    return events;
  }

  flush(): MediaPasteEvent[] {
    const data = this.mode === "paste" ? START + this.parts.join("") + this.tail : this.tail;
    this.mode = "idle";
    this.tail = "";
    this.parts = [];
    this.length = 0;
    this.bytes = 0;
    return data ? [{ type: "input", data }] : [];
  }
}
