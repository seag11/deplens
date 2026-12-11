/**
 * Finds the `package.json` that npm installs from a package tarball, reading
 * the archive as a stream.
 *
 * Pure: the caller downloads and decompresses the tarball, and pushes the tar
 * bytes in as they arrive. Files other than package.json are skipped without
 * being kept in memory, however large they are.
 *
 * The answer has to match npm's, because that's the package.json whose install
 * scripts run. A tar archive can hold several entries that unpack to the same
 * place, and npm unpacks every one, so the last wins: reading only stops at the
 * end of the archive. The rules below follow npm's own tar library (as npm 10
 * and 11 use it), checked against its source and by unpacking crafted
 * archives with it:
 *
 *   - Unpacking drops the first path component, whatever it's called (usually
 *     `package/`), strips any absolute root, refuses `..`, and resolves `.`
 *     and empty segments. So `x/./package.json` and `./package.json` become
 *     the installed package.json, while `./package/package.json` is nested.
 *   - Only regular file entries are unpacked: links, folders and other types
 *     are skipped.
 *   - The archive ends at two zero blocks in a row; a single one is skipped.
 *   - A header with a bad checksum is skipped, and the next block is read as a
 *     header.
 *   - pax headers set the next entry's path and size, and a global pax header
 *     the size of every entry after it; GNU long-name entries set the next
 *     entry's path. The ustar prefix field counts only with the exact
 *     `ustar\0` + `00` magic.
 *
 * Normal publishing produces one plain `package/package.json` and none of the
 * unusual structures above. Rather than trusting that every reader of a
 * crafted archive agrees, the reader reports an archive that has them as
 * ambiguous: a second package.json, a skipped header, a stray zero block,
 * data after the end, a pax header that changes how an entry is read, a
 * package.json under an unusual path. Those exist only in archives built by
 * hand, and they are exactly how an archive shows one package.json to some
 * tools and installs another. An archive with no package.json at all is
 * reported as not found instead: npm installs none from it either, and a
 * download that isn't a tar archive (such as an error page) looks like that.
 */

const BLOCK = 512;

/** A `package.json` larger than this can't be checked. */
const MAX_PACKAGE_JSON_BYTES = 1_000_000;

/** npm's tar ignores metadata entries (pax and long-name) larger than this. */
const MAX_META_BYTES = 1024 * 1024;

/** At most this many ambiguities are described; one is enough to report. */
const MAX_AMBIGUITIES = 3;

export type TarResult =
  /** Still reading: the answer depends on the rest of the archive. */
  | { readonly status: "reading" }
  /** The one package.json npm installs. */
  | { readonly status: "found"; readonly text: string }
  /**
   * The archive is built in a way normal publishing never produces, which
   * can make tools disagree about its package.json. `reasons` says how.
   */
  | { readonly status: "ambiguous"; readonly reasons: readonly string[] }
  | { readonly status: "not-found"; readonly reason: string };

/** What to do with the data of the entry currently being read. */
type DataTarget =
  | { readonly kind: "skip" }
  | { readonly kind: "package-json" }
  | { readonly kind: "meta"; readonly type: string };

/** Values from pax or long-name entries, by key. */
type Extended = Readonly<Record<string, string | number>>;

/** Type flags npm's tar recognises. */
const KNOWN_TYPES = new Set(["0", "", "1", "2", "3", "4", "5", "6", "7", "g", "x", "A", "D", "I", "K", "L", "M", "N", "S", "V", "X"]);
/** Regular files, the only entries npm unpacks. */
const FILE_TYPES = new Set(["0", "7"]);
/** Entries that describe the next entry rather than being one. */
const META_TYPES = new Set(["x", "X", "g", "L", "N", "K"]);
/** pax keys that npm's tar copies onto a header and that change how the archive is read. */
const PARSE_CHANGING_KEYS = ["type", "cksum", "nullBlock"];

export class PackageJsonReader {
  /** Bytes received but not yet consumed. */
  #pending: Uint8Array = new Uint8Array(0);
  /** The entry whose data is being read, if any. */
  #data: { target: DataTarget; size: number; read: number; chunks: Uint8Array[] } | undefined;
  /** Bytes of padding still to skip after the current entry's data. */
  #padding = 0;
  /** pax or long-name values for the next entry. */
  #extended: Extended | undefined;
  /** Global pax values, for every entry after them. */
  #global: Extended = {};
  /** Whether the previous block was a zero block: two in a row end the archive. */
  #sawZeroBlock = false;
  /** Whether the end-of-archive marker has been read. npm ignores anything after it. */
  #ended = false;
  /** Why reading stopped before the end of the archive, if it did. */
  #failure: string | undefined;
  /** Headers read that npm's tar accepts, to tell a damaged archive from something else entirely. */
  #validHeaders = 0;
  /** Every entry that unpacks to package.json, in order; the last is the one npm installs. */
  #copies: Array<{ path: string; text: string | undefined }> = [];
  #ambiguities: string[] = [];

  /**
   * Feeds the next chunk of decompressed tar bytes. The answer is known only
   * at the end of the stream, so this returns "reading" until then, unless
   * reading has failed.
   */
  push(chunk: Uint8Array): TarResult {
    if (this.#failure !== undefined) return this.#verdict();
    if (this.#ended) {
      // Tools that read past zero blocks would find whatever follows them.
      if (chunk.some((byte) => byte !== 0)) this.#ambiguous("it has data after the end of the archive");
      return { status: "reading" };
    }
    this.#pending = this.#pending.length === 0 ? chunk : concat(this.#pending, chunk);
    this.#consume();
    if (this.#ended) {
      const after = this.#pending;
      this.#pending = new Uint8Array(0);
      return this.push(after);
    }
    return this.#failure === undefined ? { status: "reading" } : this.#verdict();
  }

  /** Signals the end of the stream, and gives the answer. */
  end(): TarResult {
    // npm's tar accepts an archive that stops after an entry without the
    // closing zero blocks, but not one that stops partway through an entry.
    const partway = this.#data !== undefined || this.#padding > 0 || this.#pending.length > 0;
    if (!this.#ended && this.#failure === undefined && partway) this.#failure = "the archive ends partway through a file";
    this.#ended = true;
    return this.#verdict();
  }

  #verdict(): TarResult {
    const last = this.#copies.at(-1);
    if (last === undefined) {
      const reason =
        this.#validHeaders === 0 ? "the download isn't a tar archive" : (this.#failure ?? "the archive has no top-level package.json");
      return { status: "not-found", reason };
    }
    // The most telling reasons first.
    const reasons = [
      ...(this.#copies.length > 1 ? [`it contains ${this.#copies.length} package.json files, and npm installs the last`] : []),
      ...(isPlainPackageJsonPath(last.path) ? [] : [`its package.json is stored as "${last.path}"`]),
      // An archive that can't be read to its end might hold another copy where reading stopped.
      ...(this.#failure === undefined ? [] : [this.#failure]),
      ...this.#ambiguities,
    ];
    if (reasons.length > 0) return { status: "ambiguous", reasons: reasons.slice(0, MAX_AMBIGUITIES) };
    if (last.text === undefined) return { status: "not-found", reason: "its package.json is larger than 1 MB" };
    return { status: "found", text: last.text };
  }

  /** Notes something unusual about the archive, once. */
  #ambiguous(reason: string): void {
    if (!this.#ambiguities.includes(reason)) this.#ambiguities.push(reason);
  }

  #consume(): void {
    while (!this.#ended && this.#failure === undefined) {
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
  #readHeader(block: Uint8Array): void {
    const header = decodeHeader(block, this.#extended, this.#global);

    if (header !== "invalid" && header.isZeroBlock) {
      if (this.#sawZeroBlock) this.#ended = true;
      this.#sawZeroBlock = true;
      return;
    }
    // One zero block followed by more of the archive: npm reads on, other tools stop.
    if (this.#sawZeroBlock) this.#ambiguous("it has an end-of-archive marker before more entries");
    this.#sawZeroBlock = false;

    // npm's tar skips a header it rejects, and reads the next block as a
    // header; tools that don't can see different files.
    if (header === "invalid") return this.#ambiguous("a header has a number npm's tar can't read");
    if (!header.checksumValid) return this.#ambiguous("a header has a bad checksum");
    const isLink = header.type === "1" || header.type === "2";
    if (header.path === "" || (isLink && header.linkpath === "") || (!isLink && header.type !== "x" && header.type !== "g" && header.linkpath !== "")) {
      return this.#ambiguous("a header is invalid");
    }
    if (typeof header.size !== "number" || header.size < 0) {
      this.#failure = "it gives a file an invalid size";
      return;
    }
    this.#validHeaders += 1;
    if (header.sizeOverridden) this.#ambiguous("a pax header changes an entry's size");
    const size = header.size;

    let target: DataTarget = { kind: "skip" };
    if (META_TYPES.has(header.type)) {
      if (size > MAX_META_BYTES) this.#ambiguous("it has an extended header too large for npm's tar to read");
      else target = { kind: "meta", type: header.type };
    } else {
      // A real entry uses up the values set for it.
      this.#extended = undefined;
      if (header.type === "unsupported") this.#ambiguous("it has an entry of an unknown type");
      if (FILE_TYPES.has(header.type) && unpacksAsPackageJson(header.path)) {
        const tooLarge = size > MAX_PACKAGE_JSON_BYTES;
        this.#copies.push({ path: header.path, text: undefined });
        if (!tooLarge) target = { kind: "package-json" };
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
    if (data.target.kind === "skip") return true;
    const text = new TextDecoder().decode(concat(...data.chunks));
    if (data.target.kind === "package-json") {
      const last = this.#copies.at(-1);
      if (last !== undefined) last.text = text;
      return true;
    }

    const type = data.target.type;
    if (type === "L" || type === "N") {
      this.#extended = { ...this.#extended, path: cutAtNul(text) };
    } else if (type === "x" || type === "X" || type === "g") {
      const values = parsePax(text);
      if (PARSE_CHANGING_KEYS.some((key) => key in values)) this.#ambiguous("a pax header changes how the archive is read");
      if (type === "g") {
        if ("path" in values || "size" in values) this.#ambiguous("a global pax header sets a path or size");
        this.#global = { ...this.#global, ...values };
      } else {
        this.#extended = { ...this.#extended, ...values };
      }
    }
    return true;
  }
}

interface Header {
  readonly isZeroBlock: boolean;
  readonly checksumValid: boolean;
  readonly path: string;
  readonly linkpath: string;
  readonly type: string;
  readonly size: number | string | undefined;
  /** True when a pax value replaced a different size in the header itself. */
  readonly sizeOverridden: boolean;
}

/**
 * Decodes a header block as npm's tar does, applying pending pax and global
 * values. "invalid" when npm's tar would reject it: a numeric field it reads
 * holds a base-256 value it can't decode.
 */
function decodeHeader(block: Uint8Array, extended: Extended | undefined, global: Extended): Header | "invalid" {
  const isSet = (key: string) => extended?.[key] !== undefined || global[key] !== undefined;
  const isUstar = readString(block.subarray(257, 265), false) === "ustar\u000000";

  // npm's tar decodes these numeric fields unless a pax value replaces them,
  // and rejects the header if one of them can't be decoded.
  const numericFields: Array<[string, number, number]> = [
    ["mode", 100, 8], ["uid", 108, 8], ["gid", 116, 8], ["size", 124, 12], ["mtime", 136, 12],
    ...(isUstar ? ([["devmaj", 329, 8], ["devmin", 337, 8]] as Array<[string, number, number]>) : []),
    ...(isUstar && block[475] === 0 ? ([["atime", 476, 12], ["ctime", 488, 12]] as Array<[string, number, number]>) : []),
  ];
  for (const [key, offset, length] of numericFields) {
    if (!isSet(key) && readNumber(block.subarray(offset, offset + length)) === "invalid") return "invalid";
  }
  const checksum = readNumber(block.subarray(148, 160));
  if (checksum === "invalid") return "invalid";
  const headerSize = readNumber(block.subarray(124, 136)) as number | undefined;

  let path = (extended?.["path"] as string | undefined) ?? readString(block.subarray(0, 100));
  const paxSize = extended?.["size"] ?? global["size"];
  let size = paxSize ?? headerSize;
  const flag = readString(block.subarray(156, 157));
  let type = KNOWN_TYPES.has(flag) ? flag || "0" : "unsupported";
  // Old archives marked folders as files ending in "/". Folders have no data.
  if (type === "0" && path.endsWith("/")) type = "5";
  if (type === "5") size = 0;

  if (isUstar) {
    if (block[475] !== 0) {
      path = `${readString(block.subarray(345, 500))}/${path}`;
    } else {
      const prefix = readString(block.subarray(345, 475));
      if (prefix !== "") path = `${prefix}/${path}`;
    }
  }

  let sum = 8 * 0x20;
  for (let i = 0; i < BLOCK; i++) if (i < 148 || i >= 156) sum += block[i] ?? 0;

  return {
    isZeroBlock: checksum === undefined && sum === 8 * 0x20,
    checksumValid: sum === checksum,
    path,
    linkpath: readString(block.subarray(157, 257)),
    type,
    size,
    sizeOverridden: paxSize !== undefined && paxSize !== headerSize && type !== "5",
  };
}

/**
 * Whether npm would unpack a file entry at this path to the package's own
 * package.json, on any operating system. npm drops the first path component,
 * strips absolute roots and refuses `..`; the file system then resolves `.`
 * and empty segments, and on macOS and Windows ignores letter case.
 */
export function unpacksAsPackageJson(path: string): boolean {
  // On Windows, npm's tar treats backslashes as separators, and the file
  // system drops trailing dots and spaces from a name; elsewhere both are
  // ordinary characters. Either reading counts.
  return unpacksAs(path, /^package\.json$/i) || unpacksAs(path.replaceAll("\\", "/"), /^package\.json[. ]*$/i);
}

function unpacksAs(path: string, name: RegExp): boolean {
  const rest = stripRoots(path.split("/").slice(1).join("/"));
  if (rest.split("/").includes("..")) return false;
  const segments = rest.split("/").filter((segment) => segment !== "" && segment !== ".");
  return segments.length === 1 && name.test(segments[0] ?? "");
}

/** `<folder>/package.json`, as normal publishing writes it. */
function isPlainPackageJsonPath(path: string): boolean {
  return /^[^/\\.][^/\\]*\/package\.json$/.test(path);
}

/**
 * Removes any absolute root, as npm's tar does with Windows path rules on every
 * system: a leading slash (one at a time), a drive (`C:`, `C:\`), a network
 * share (`\\server\share\`) or a device path (`//?/C:/`).
 */
function stripRoots(path: string): string {
  let rest = path;
  for (;;) {
    const root = rest.startsWith("/") && !rest.startsWith("//?/") ? "/" : windowsRoot(rest);
    if (root === "") return rest;
    rest = rest.slice(root.length);
  }
}

/** The root of a path under Windows rules, as Node's `path.win32.parse` gives it, or "". */
function windowsRoot(path: string): string {
  return /^(?:[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]?|[a-zA-Z]:[\\/]?|[\\/])/.exec(path)?.[0] ?? "";
}

/** The records of a pax extended header (`<length> key=value\n` each), as npm's tar reads them. */
function parsePax(text: string): Extended {
  const values: Record<string, string | number> = {};
  for (const line of text.replace(/\n$/, "").split("\n")) {
    // Each record starts with its own length in bytes, which npm's tar checks.
    const length = parseInt(line, 10);
    if (length !== new TextEncoder().encode(line).length + 1) continue;
    const [key, ...value] = line.slice(`${length} `.length).split("=");
    if (!key) continue;
    const text = value.join("=");
    values[key.replace(/^SCHILY\.(dev|ino|nlink)/, "$1")] = /^[0-9]+$/.test(text) ? Number(text) : text;
  }
  return values;
}

/** A string field, cut at the first NUL as npm's tar does. */
function readString(field: Uint8Array, cut = true): string {
  const text = new TextDecoder().decode(field);
  return cut ? cutAtNul(text) : text;
}

/** npm's tar cuts a string at its first NUL (up to the next line break). */
function cutAtNul(text: string): string {
  return text.replace(/\0.*/, "");
}

/**
 * A numeric field: octal text, or the base-256 form for large values (first
 * byte 0x80 for positive, 0xff for negative). Undefined when the text isn't a
 * number, and "invalid" where npm's tar would reject the header.
 */
function readNumber(field: Uint8Array): number | undefined | "invalid" {
  const first = field[0] ?? 0;
  if ((first & 0x80) !== 0) {
    if (first !== 0x80 && first !== 0xff) return "invalid";
    // Two's complement for negatives: invert, add one, negate.
    const negative = first === 0xff;
    let value = 0;
    for (const byte of negative ? field : field.subarray(1)) value = value * 256 + (negative ? 0xff - byte : byte);
    if (negative) value = -(value + 1);
    return Number.isSafeInteger(value) ? value : "invalid";
  }
  const text = new TextDecoder().decode(field).replace(/\0.*$/, "").trim();
  const value = parseInt(text, 8);
  return Number.isNaN(value) ? undefined : value;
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
