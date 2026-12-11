/**
 * Fetches package metadata and tarballs from npm registries.
 *
 * The engine depends only on the RegistryClient interface. HttpRegistryClient
 * is the real implementation; tests pass a fake that returns fixtures, so no
 * test touches the network.
 */

import { pipeline, Readable, type Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createGunzip, createZstdDecompress } from "node:zlib";

import { parseManifest, type Manifest } from "./manifest.ts";
import { parsePackument, type Packument } from "./packument.ts";
import { PackageJsonReader, type TarResult } from "./tar.ts";

/** The result of reading a tarball's package.json. */
export type TarballRead =
  /** The package.json npm installs was read; `bytesRead` is the size of the download. */
  | { readonly manifest: Manifest; readonly bytesRead: number }
  /**
   * The archive is built in a way normal publishing never produces, which can
   * make tools disagree about its package.json. `reasons` says how.
   */
  | { readonly ambiguous: readonly string[]; readonly bytesRead: number }
  /** It couldn't be read, for an expected reason worth reporting (not a failure of the registry). */
  | { readonly unreadable: string };

/** Something that can look up a package's registry metadata and read its tarball. */
export interface RegistryClient {
  /**
   * Fetches the packument for `name` from the registry at `registryUrl`.
   * Resolves to undefined if the registry has no such package.
   *
   * @throws RegistryError if the registry can't be reached or answers with an error.
   */
  packument(name: string, registryUrl: string): Promise<Packument | undefined>;

  /**
   * Reads the package.json that npm would install from the tarball at
   * `tarballUrl`. That takes the whole archive: a later copy of package.json
   * replaces an earlier one.
   *
   * @throws RegistryError if the registry can't be reached or answers with an error.
   */
  tarballManifest(tarballUrl: string): Promise<TarballRead>;
}

/**
 * A registry request failed. The message names the URL; `reason` says what
 * went wrong without it, such as "the registry answered HTTP 503", so
 * failures with the same cause can be reported together.
 */
export class RegistryError extends Error {
  override name = "RegistryError";
  readonly reason: string;

  constructor(reason: string, url: string, options?: ErrorOptions) {
    super(`${reason} (${url})`, options);
    this.reason = reason;
  }
}

export interface HttpRegistryOptions {
  /** The fetch implementation. Defaults to the global fetch; tests pass a fake. */
  readonly fetch?: typeof fetch;
  /** Most requests in flight at once. Defaults to 8, to be polite to the registry. */
  readonly concurrency?: number;
  /** Per-request timeout. Defaults to 30 seconds, since full packuments can be large. */
  readonly timeoutMs?: number;
  /** Wait before the single retry when the registry gives no Retry-After. Defaults to 1 second. */
  readonly retryDelayMs?: number;
  /**
   * Most bytes downloaded from one tarball. Defaults to MAX_TARBALL_BYTES;
   * a larger tarball is reported as unreadable rather than downloaded further.
   */
  readonly maxTarballBytes?: number;
}

/**
 * Most bytes downloaded from one tarball. The largest tarballs are
 * platform-specific native binaries, which measure up to 36 MB (313 measured
 * across eight popular projects, December 2026), so 50 MB reads all of them
 * while still bounding the download from any one tarball.
 */
export const MAX_TARBALL_BYTES = 50_000_000;

/** Longest Retry-After deplens honours, so a misbehaving server can't stall a scan. */
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * A RegistryClient that talks HTTP. It caps the number of concurrent
 * requests, and retries once when the registry is rate limiting (429) or
 * briefly failing (5xx).
 */
export class HttpRegistryClient implements RegistryClient {
  readonly #fetch: typeof fetch;
  readonly #limit: Limiter;
  readonly #timeoutMs: number;
  readonly #retryDelayMs: number;
  readonly #maxTarballBytes: number;

  constructor(options: HttpRegistryOptions = {}) {
    this.#fetch = options.fetch ?? fetch;
    this.#limit = createLimiter(options.concurrency ?? 8);
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#retryDelayMs = options.retryDelayMs ?? 1_000;
    this.#maxTarballBytes = options.maxTarballBytes ?? MAX_TARBALL_BYTES;
  }

  packument(name: string, registryUrl: string): Promise<Packument | undefined> {
    const url = packumentUrl(name, registryUrl);
    return this.#limit(async () => {
      const response = await this.#fetchWithRetry(url);
      if (response.status === 404) return undefined;
      if (!response.ok) throw new RegistryError(httpReason(response.status), url);

      let json: unknown;
      try {
        json = await response.json();
      } catch (error) {
        throw new RegistryError("the registry didn't return valid JSON", url, { cause: error });
      }
      const packument = parsePackument(json);
      if (packument === undefined) throw new RegistryError("the registry didn't return package metadata", url);
      return packument;
    });
  }

  tarballManifest(tarballUrl: string): Promise<TarballRead> {
    return this.#limit(() => this.#readTarball(tarballUrl));
  }

  /**
   * Streams a tarball through decompression into the tar reader, to the end
   * of the archive. Nothing but the package.json is kept in memory.
   */
  async #readTarball(url: string): Promise<TarballRead> {
    const stop = new AbortController();
    const response = await this.#fetchWithRetry(url, stop.signal);
    // A just-published version can take a few minutes to reach the
    // registry's download servers.
    if (response.status === 404) return { unreadable: "the registry has no tarball at this address yet (HTTP 404)" };
    if (!response.ok || response.body === null) throw new RegistryError(httpReason(response.status), url);

    const maxBytes = this.#maxTarballBytes;
    let bytesRead = 0;
    let downloadError: unknown;
    // The DOM and Node type definitions describe the same web stream differently.
    const body = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>);
    async function* download(): AsyncGenerator<Uint8Array> {
      try {
        for await (const chunk of body) {
          bytesRead += (chunk as Uint8Array).length;
          if (bytesRead > maxBytes) throw new Error("size limit");
          yield chunk as Uint8Array;
        }
      } catch (error) {
        downloadError = error;
        throw error;
      }
    }

    const reader = new PackageJsonReader();
    try {
      for await (const chunk of decompress(download())) {
        const result = reader.push(chunk);
        if (result.status !== "reading") return tarballRead(result, bytesRead);
      }
      return tarballRead(reader.end(), bytesRead);
    } catch (error) {
      if (bytesRead > maxBytes) return { unreadable: `the tarball is larger than ${formatBytes(maxBytes)}` };
      if (downloadError === undefined) return { unreadable: "its compressed data is corrupt" };
      throw new RegistryError(this.#failureReason(downloadError, "the download failed"), url, { cause: error });
    } finally {
      // Stop downloading once the archive has ended, or reading failed.
      stop.abort();
      body.destroy();
    }
  }

  /**
   * One request with a timeout, retried once after backing off when the
   * registry is rate limiting (429) or briefly failing (5xx).
   */
  async #fetchWithRetry(url: string, signal?: AbortSignal): Promise<Response> {
    let response = await this.#request(url, signal);
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      await sleep(retryDelay(response, this.#retryDelayMs));
      response = await this.#request(url, signal);
    }
    return response;
  }

  async #request(url: string, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    try {
      return await this.#fetch(url, {
        headers: { accept: "application/json", "user-agent": "deplens" },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      throw new RegistryError(this.#failureReason(error, "the registry couldn't be reached"), url, { cause: error });
    }
  }

  /** Why a request or download failed: the timeout, or the underlying error. */
  #failureReason(error: unknown, what: string): string {
    if ((error as Error).name === "TimeoutError") return `no answer within ${this.#timeoutMs / 1000} s`;
    return `${what}: ${(error as Error).message}`;
  }
}

/**
 * The reason for an HTTP error. A private registry that needs a login
 * answers 401 or 403, and deplens doesn't send credentials, so say so.
 */
function httpReason(status: number): string {
  const reason = `the registry answered HTTP ${status}`;
  return status === 401 || status === 403 ? `${reason}; deplens doesn't send registry credentials` : reason;
}

/**
 * The packument URL for a package. Scoped names keep their `@` and encode
 * the slash (`@scope%2Fname`), as npm itself does. The registry URL may have
 * a path, as private registries often do, and the name is appended to it.
 */
export function packumentUrl(name: string, registryUrl: string): string {
  const base = registryUrl.endsWith("/") ? registryUrl : `${registryUrl}/`;
  const encoded = name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  return new URL(encoded, base).toString();
}

/**
 * How long to wait before retrying: the server's Retry-After if it gives a
 * number of seconds, otherwise the fallback. (Retry-After can also be a
 * date, which is rare enough to treat as missing.)
 */
function retryDelay(response: Response, fallbackMs: number): number {
  const header = response.headers.get("retry-after");
  const seconds = header === null ? Number.NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_DELAY_MS) : fallbackMs;
}

const GZIP_MAGIC = [0x1f, 0x8b];
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

/**
 * The tar bytes of a download. Like npm's tar, it decides from the first
 * four bytes: gzip, zstd (which npm 10 and 11 accept), or otherwise an
 * uncompressed archive. (npm's tar can also read brotli, but only when told
 * to, and npm never tells it to for a package.)
 */
async function* decompress(download: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const chunks = download[Symbol.asyncIterator]();
  const head: Uint8Array[] = [];
  let headLength = 0;
  while (headLength < ZSTD_MAGIC.length) {
    const next = await chunks.next();
    if (next.done) break;
    head.push(next.value);
    headLength += next.value.length;
  }
  const start = Buffer.concat(head);
  const startsWith = (magic: number[]) => magic.every((byte, index) => start[index] === byte);
  const decompressor: Transform | undefined = startsWith(GZIP_MAGIC)
    ? createGunzip()
    : startsWith(ZSTD_MAGIC)
      ? createZstdDecompress()
      : undefined;

  async function* whole(): AsyncGenerator<Uint8Array> {
    yield start;
    yield* { [Symbol.asyncIterator]: () => chunks };
  }
  if (decompressor === undefined) {
    yield* whole();
    return;
  }
  // pipeline() passes a failed download on to the decompressor, and tears
  // both down if reading stops early.
  for await (const chunk of pipeline(Readable.from(whole()), decompressor, () => {})) yield chunk as Uint8Array;
}

/** The result of reading a tarball, from the tar reader's verdict. */
function tarballRead(result: TarResult, bytesRead: number): TarballRead {
  switch (result.status) {
    case "found": {
      const manifest = parseManifest(result.text);
      return manifest === undefined ? { unreadable: "its package.json isn't valid JSON" } : { manifest, bytesRead };
    }
    case "ambiguous":
      return { ambiguous: result.reasons, bytesRead };
    case "not-found":
      return { unreadable: result.reason };
    case "reading":
      return { unreadable: "the archive ended early" };
  }
}

/** 50000000 → "50 MB", 50000 → "50 KB". */
function formatBytes(bytes: number): string {
  return bytes >= 1_000_000 ? `${Math.round(bytes / 1_000_000)} MB` : `${Math.round(bytes / 1_000)} KB`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Runs async tasks with at most a fixed number in flight at once. */
type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

function createLimiter(max: number): Limiter {
  let active = 0;
  const waiting: Array<() => void> = [];

  return async (task) => {
    if (active < max) {
      active += 1;
    } else {
      // Wait for a finishing task to hand over its slot.
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      // Pass the slot straight to the next waiting task, if there is one.
      // Releasing it first would let a newly arriving task take it as well,
      // briefly exceeding the limit.
      const next = waiting.shift();
      if (next === undefined) active -= 1;
      else next();
    }
  };
}
