/**
 * Finds the top-level `package.json` in an npm package tarball, reading the
 * archive as a stream.
 *
 * Pure: the caller downloads and decompresses the `.tgz`, and pushes the
 * decompressed tar bytes in as they arrive. The finder answers as soon as it
 * has read `package.json`, so the caller can stop downloading; most packages
 * put it near the start. Files before it are skipped without being kept in
 * memory, however large they are.
 *
 * "Top-level" means `<folder>/package.json`, one folder deep, whatever the
 * folder is called (usually `package/`). npm drops that first folder when it
 * unpacks a package, so this is the file that ends up as the installed
 * package's `package.json`.
 *
 * Tar format, briefly: a series of entries, each a 512-byte header followed by
 * the file's data padded to a multiple of 512 bytes, ending with zero-filled
 * blocks. Long file names are stored in one of three ways, all handled here:
 * a "prefix" field in the header (ustar), a preceding extended header (pax),
 * or a preceding long-name entry (GNU).
 */

const BLOCK = 512;

/** A `package.json` larger than this is treated as unreadable. */
const MAX_PACKAGE_JSON_BYTES = 1_000_000;

export type TarSearch =
  | { readonly status: "searching" }
  | { readonly status: "found"; readonly text: string }
  | { readonly status: "not-found"; readonly reason: string };

/** What to do with the data of the entry currently being read. */
type DataTarget =
  | { readonly kind: "skip" }
  | { readonly kind: "package-json" }
  | { readonly kind: "pax-header" }
  | { readonly kind: "gnu-long-name" };

export class PackageJsonFinder {
  /** Bytes received but not yet consumed. */
  #pending: Uint8Array = new Uint8Array(0);
  /** The entry whose data is being read, if any. */
  #data: { target: DataTarget; size: number; read: number; chunks: Uint8Array[] } | undefined;
  /** Bytes of padding still to skip after the current entry's data. */
  #padding = 0;
  /** A path set by a preceding pax or GNU long-name entry, for the next entry. */
  #nextPath: string | undefined;
  #result: TarSearch = { status: "searching" };

  /** Feeds the next chunk of decompressed tar bytes. */
  push(chunk: Uint8Array): TarSearch {
    if (this.#result.status !== "searching") return this.#result;
    this.#pending = this.#pending.length === 0 ? chunk : concat(this.#pending, chunk);
    this.#consume();
    return this.#result;
  }

  /** Signals the end of the stream. */
  end(): TarSearch {
    if (this.#result.status === "searching") {
      this.#result = { status: "not-found", reason: "the archive ended before a top-level package.json" };
    }
    return this.#result;
  }

  #consume(): void {
    while (this.#result.status === "searching") {
      if (this.#data !== undefined) {
        if (!this.#readData()) return;
      } else if (this.#padding > 0) {
        const skipped = Math.min(this.#padding, this.#pending.length);
        this.#padding -= skipped;
        this.#pending = this.#pending.subarray(skipped);
        if (this.#padding > 0) return;
      } else {
        if (this.#pending.length < BLOCK) return;
        const header = this.#pending.subarray(0, BLOCK);
        this.#pending = this.#pending.subarray(BLOCK);
        this.#readHeader(header);
      }
    }
  }

  /** Reads a header block and decides what to do with the entry's data. */
  #readHeader(header: Uint8Array): void {
    if (header.every((byte) => byte === 0)) {
      this.#result = { status: "not-found", reason: "the archive has no top-level package.json" };
      return;
    }
    if (!checksumMatches(header)) {
      this.#result = { status: "not-found", reason: "the tarball isn't a valid tar archive" };
      return;
    }

    const size = readNumber(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] ?? 0);
    const name = readString(header.subarray(0, 100));
    const isUstar = readString(header.subarray(257, 262)) === "ustar";
    const prefix = isUstar ? readString(header.subarray(345, 500)) : "";

    let target: DataTarget;
    if (type === "x") {
      target = { kind: "pax-header" };
    } else if (type === "L") {
      target = { kind: "gnu-long-name" };
    } else if (type === "g") {
      // A global pax header applies to the whole archive, not the next entry.
      target = { kind: "skip" };
    } else {
      // Any other entry uses (and clears) a path set by a preceding long-name entry.
      const path = this.#nextPath ?? (prefix ? `${prefix}/${name}` : name);
      this.#nextPath = undefined;
      const isFile = type === "0" || type === "\0" || type === "7";
      if (isFile && isTopLevelPackageJson(path)) {
        if (size > MAX_PACKAGE_JSON_BYTES) {
          this.#result = { status: "not-found", reason: "its package.json is larger than 1 MB" };
          return;
        }
        target = { kind: "package-json" };
      } else {
        target = { kind: "skip" };
      }
    }

    this.#data = { target, size, read: 0, chunks: [] };
    this.#padding = (BLOCK - (size % BLOCK)) % BLOCK;
  }

  /** Reads (or skips) the current entry's data. Returns false when more bytes are needed. */
  #readData(): boolean {
    const data = this.#data!;
    const take = Math.min(data.size - data.read, this.#pending.length);
    if (data.target.kind !== "skip") data.chunks.push(this.#pending.subarray(0, take));
    data.read += take;
    this.#pending = this.#pending.subarray(take);
    if (data.read < data.size) return false;

    this.#data = undefined;
    const bytes = data.target.kind === "skip" ? new Uint8Array(0) : concat(...data.chunks);
    switch (data.target.kind) {
      case "package-json":
        this.#result = { status: "found", text: new TextDecoder().decode(bytes) };
        break;
      case "pax-header":
        this.#nextPath = paxPath(bytes) ?? this.#nextPath;
        break;
      case "gnu-long-name":
        this.#nextPath = readString(bytes);
        break;
      case "skip":
        break;
    }
    return true;
  }
}

/** `package/package.json` (or `./package/package.json`), but not `package/lib/package.json`. */
function isTopLevelPackageJson(path: string): boolean {
  return /^[^/]+\/package\.json$/.test(path.replace(/^\.\//, ""));
}

/** The `path` record of a pax extended header (`<length> path=<value>\n`). */
function paxPath(bytes: Uint8Array): string | undefined {
  return new TextDecoder().decode(bytes).match(/(?:^|\n)\d+ path=([^\n]*)\n/)?.[1];
}

/** A NUL-terminated string field. */
function readString(field: Uint8Array): string {
  const end = field.indexOf(0);
  return new TextDecoder().decode(end === -1 ? field : field.subarray(0, end));
}

/**
 * A numeric header field: octal text, or for very large values the base-256
 * form (first byte has its high bit set, the rest is a big-endian number).
 */
function readNumber(field: Uint8Array): number {
  if (((field[0] ?? 0) & 0x80) !== 0) {
    let value = (field[0] ?? 0) & 0x7f;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const text = readString(field).trim();
  return text === "" ? 0 : parseInt(text, 8);
}

/** The header's checksum: the sum of its bytes, counting the checksum field itself as spaces. */
function checksumMatches(header: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  return sum === readNumber(header.subarray(148, 156));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
