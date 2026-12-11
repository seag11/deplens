/**
 * Builds tar archives in memory for tests, so each test can lay out exactly
 * the entries it needs: long names in each of the three formats, large files
 * before package.json, duplicate and disguised entries, broken headers.
 */

import { gzipSync } from "node:zlib";

export interface TarEntry {
  /** The path stored in the header's name field (at most 100 bytes). */
  readonly name: string;
  readonly content?: string | Uint8Array;
  /** The type flag: "0" for a file (default), "5" for a folder, "x", "g", "L"... */
  readonly type?: string;
  /** The ustar prefix field, for paths split across prefix and name. */
  readonly prefix?: string;
  /** The link target field, which only links should use. */
  readonly linkpath?: string;
  /** The format magic: POSIX ustar (default) or old GNU, which has no prefix field. */
  readonly magic?: "ustar" | "gnu";
  /** Changes the header block before its checksum is computed, to write fields a test needs. */
  readonly patch?: (header: Uint8Array) => void;
  /** Writes a wrong checksum. */
  readonly badChecksum?: boolean;
}

/** Bytes written into the archive as they are, such as a lone zero block. */
export interface RawBytes {
  readonly raw: Uint8Array;
}

const BLOCK = 512;
const encoder = new TextEncoder();

/**
 * A tar archive with the given entries, followed by the two zero blocks that
 * end an archive unless `end` is false.
 */
export function buildTar(entries: ReadonlyArray<TarEntry | RawBytes>, { end = true } = {}): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    if ("raw" in entry) {
      parts.push(entry.raw);
      continue;
    }
    const data = typeof entry.content === "string" ? encoder.encode(entry.content) : (entry.content ?? new Uint8Array(0));
    parts.push(header(entry, data.length), data, new Uint8Array((BLOCK - (data.length % BLOCK)) % BLOCK));
  }
  if (end) parts.push(new Uint8Array(BLOCK * 2));
  return concat(parts);
}

/** The same archive, gzipped, as registry tarballs are. */
export function buildTgz(entries: ReadonlyArray<TarEntry | RawBytes>, options?: { end?: boolean }): Uint8Array<ArrayBuffer> {
  return new Uint8Array(gzipSync(buildTar(entries, options)));
}

/**
 * A response whose body arrives in chunks, produced only when the reader asks
 * for them, as a real download does. A Response built straight from bytes
 * delivers everything at once, which would hide whether reading stops early.
 */
export function streamedResponse(bytes: Uint8Array<ArrayBuffer>, chunkSize = 16_384): Response {
  let offset = 0;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
  return new Response(body, { status: 200 });
}

/** A pax extended header entry that sets the next entry's path. */
export function paxPathEntry(path: string): TarEntry {
  return paxEntry({ path });
}

/** A pax header: type "x" for the next entry, "g" for every entry after it. */
export function paxEntry(values: Readonly<Record<string, string>>, type: "x" | "g" = "x"): TarEntry {
  const content = Object.entries(values)
    .map(([key, value]) => {
      const record = (length: number) => `${length} ${key}=${value}\n`;
      // The length prefix counts itself, so settle on a length that's consistent.
      let length = encoder.encode(record(0)).length;
      while (encoder.encode(record(length)).length !== length) length = encoder.encode(record(length)).length;
      return record(length);
    })
    .join("");
  return { name: type === "g" ? "pax_global_header" : "PaxHeader/entry", type, content };
}

/** A GNU long-name entry that sets the next entry's path. */
export function gnuLongNameEntry(path: string): TarEntry {
  return { name: "././@LongLink", type: "L", content: `${path}\0` };
}

function header(entry: TarEntry, size: number): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const write = (offset: number, text: string) => block.set(encoder.encode(text), offset);
  write(0, entry.name);
  write(100, "0000644\0");
  write(108, "0000000\0");
  write(116, "0000000\0");
  write(124, `${size.toString(8).padStart(11, "0")}\0`);
  write(136, "00000000000\0");
  write(156, entry.type ?? "0");
  if (entry.linkpath) write(157, entry.linkpath);
  write(257, entry.magic === "gnu" ? "ustar  \0" : "ustar\u000000");
  if (entry.prefix) write(345, entry.prefix);
  entry.patch?.(block);
  // Checksum: the sum of all bytes with the checksum field counted as spaces.
  write(148, "        ");
  const sum = block.reduce((total, byte) => total + byte, 0) + (entry.badChecksum ? 1 : 0);
  write(148, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
