/**
 * Fetches package metadata and tarballs from npm registries.
 *
 * The engine depends only on the RegistryClient interface. HttpRegistryClient
 * is the real implementation; tests pass a fake that returns fixtures, so no
 * test touches the network.
 */

import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createGunzip } from "node:zlib";

import { parseManifest, type Manifest } from "./manifest.ts";
import { parsePackument, type Packument } from "./packument.ts";
import { PackageJsonFinder } from "./tar.ts";

/** The result of reading a tarball's package.json. */
export type TarballRead =
  /** The package.json was read; `bytesRead` is how much of the tarball was downloaded. */
  | { readonly manifest: Manifest; readonly bytesRead: number }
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
   * Reads the package.json inside the tarball at `tarballUrl`, downloading
   * only as much of the tarball as that takes.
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
   * Most compressed bytes downloaded from one tarball while looking for its
   * package.json. Defaults to MAX_TARBALL_BYTES; past that the tarball is
   * reported as unreadable rather than downloaded further.
   */
  readonly maxTarballBytes?: number;
}

/**
 * Most compressed bytes read from one tarball while looking for its
 * package.json. Reading stops as soon as it's found, usually within the first
 * few kilobytes, so the limit only matters for tarballs that put it after a
 * large file. Platform-specific native binaries do, and measure up to 36 MB
 * (313 measured across eight popular projects, December 2026), so 50 MB
 * reads all of them while still bounding the download from any one tarball.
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
   * Streams a tarball through gzip decompression into the tar reader, and
   * stops downloading as soon as the package.json has been read.
   *
   * This uses Node's zlib streams, not the web DecompressionStream: in
   * Node, DecompressionStream pulls in the whole download before producing
   * its first output, which would defeat stopping early. Node streams apply
   * back-pressure, so only a little more than the start of the tarball is
   * downloaded (measured: 9 of 123 chunks of a 2 MB tarball).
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
    // The DOM and Node type definitions describe the same web stream differently.
    const source = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>);
    const gunzip = source.pipe(createGunzip());
    source.on("data", (chunk: Uint8Array) => {
      bytesRead += chunk.length;
      if (bytesRead > maxBytes) source.destroy(new Error("size limit"));
    });
    // pipe() doesn't pass errors on, so a failed or cancelled download must
    // end the decompression too, or the loop below would wait forever.
    source.on("error", (error) => gunzip.destroy(error));

    const finder = new PackageJsonFinder();
    try {
      for await (const chunk of gunzip) {
        const state = finder.push(chunk as Uint8Array);
        if (state.status === "found") return manifestRead(state.text, bytesRead);
        if (state.status === "not-found") return { unreadable: state.reason };
      }
      const state = finder.end();
      if (state.status === "found") return manifestRead(state.text, bytesRead);
      return { unreadable: state.status === "not-found" ? state.reason : "the archive ended early" };
    } catch (error) {
      if (bytesRead > maxBytes) return { unreadable: `its package.json isn't within the first ${formatBytes(maxBytes)}` };
      const notGzip = (error as NodeJS.ErrnoException).code === "Z_DATA_ERROR";
      const reason = notGzip ? "the download isn't a gzip-compressed tarball" : this.#failureReason(error, "the download failed");
      throw new RegistryError(reason, url, { cause: error });
    } finally {
      // Stop the download; most of the tarball is never needed.
      stop.abort();
      source.destroy();
      gunzip.destroy();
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

/** The result for a package.json that was found: parsed, or unreadable if it isn't valid JSON. */
function manifestRead(text: string, bytesRead: number): TarballRead {
  const manifest = parseManifest(text);
  return manifest === undefined ? { unreadable: "its package.json isn't valid JSON" } : { manifest, bytesRead };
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
