import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { randomBytes } from "node:crypto";
import { gzipSync, zstdCompressSync } from "node:zlib";

import { HttpRegistryClient, MAX_TARBALL_BYTES, packumentUrl, RegistryError } from "../src/registry.ts";
import { buildTar, buildTgz, streamedResponse, type TarEntry } from "./tar-builder.ts";

const PACKUMENT = { name: "some-lib", versions: { "1.0.0": {} }, time: { "1.0.0": "2026-01-01T00:00:00Z" } };

/**
 * A fake fetch that answers from a queue of responses, one per call, and
 * records the URLs it was asked for.
 */
function fakeFetch(...responses: Array<Response | Error>) {
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected extra request");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof globalThis.fetch;
  return { fetch, urls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A client that retries immediately, so tests don't wait. */
const client = (fetch: typeof globalThis.fetch) => new HttpRegistryClient({ fetch, retryDelayMs: 0 });

describe("packumentUrl", () => {
  it("encodes scoped names the way npm does", () => {
    assert.equal(packumentUrl("@scope/pkg", "https://registry.npmjs.org/"), "https://registry.npmjs.org/@scope%2Fpkg");
  });

  it("keeps a registry's path, with or without a trailing slash", () => {
    for (const registry of ["https://npm.corp.example/api/npm/", "https://npm.corp.example/api/npm"]) {
      assert.equal(packumentUrl("some-lib", registry), "https://npm.corp.example/api/npm/some-lib");
    }
  });
});

describe("HttpRegistryClient", () => {
  it("fetches and parses a packument", async () => {
    const { fetch, urls } = fakeFetch(json(PACKUMENT));
    const packument = await client(fetch).packument("some-lib", "https://registry.npmjs.org/");
    assert.equal(packument?.versions[0]?.version, "1.0.0");
    assert.deepEqual(urls, ["https://registry.npmjs.org/some-lib"]);
  });

  it("resolves to undefined for a package the registry doesn't have", async () => {
    const { fetch } = fakeFetch(json({ error: "Not found" }, 404));
    assert.equal(await client(fetch).packument("missing", "https://registry.npmjs.org/"), undefined);
  });

  it("retries once when rate limited, honouring Retry-After", async () => {
    const { fetch, urls } = fakeFetch(json({}, 429, { "retry-after": "0" }), json(PACKUMENT));
    const packument = await client(fetch).packument("some-lib", "https://registry.npmjs.org/");
    assert.ok(packument);
    assert.equal(urls.length, 2);
  });

  it("gives up after the retry", async () => {
    const { fetch } = fakeFetch(json({}, 503), json({}, 503));
    await assert.rejects(client(fetch).packument("some-lib", "https://registry.npmjs.org/"), RegistryError);
  });

  it("doesn't retry other errors", async () => {
    const { fetch, urls } = fakeFetch(json({}, 401));
    await assert.rejects(client(fetch).packument("private", "https://registry.npmjs.org/"), {
      reason: "the registry answered HTTP 401; deplens doesn't send registry credentials",
    });
    assert.equal(urls.length, 1);
  });

  it("reports network failures and unusable responses as RegistryError", async () => {
    const offline = fakeFetch(new TypeError("fetch failed"));
    await assert.rejects(client(offline.fetch).packument("a", "https://registry.npmjs.org/"), {
      name: "RegistryError",
      reason: "the registry couldn't be reached: fetch failed",
      message: "the registry couldn't be reached: fetch failed (https://registry.npmjs.org/a)",
    });

    const notJson = fakeFetch(new Response("<html>", { status: 200 }));
    await assert.rejects(client(notJson.fetch).packument("a", "https://registry.npmjs.org/"), /valid JSON/);

    const notPackument = fakeFetch(json({ hello: "world" }));
    await assert.rejects(client(notPackument.fetch).packument("a", "https://registry.npmjs.org/"), /package metadata/);
  });

  it("keeps at most `concurrency` requests in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    const fetch = (async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return json(PACKUMENT);
    }) as typeof globalThis.fetch;

    const limited = new HttpRegistryClient({ fetch, concurrency: 3 });
    const names = Array.from({ length: 12 }, (_, i) => `pkg-${i}`);
    await Promise.all(names.map((name) => limited.packument(name, "https://registry.npmjs.org/")));
    assert.equal(peak, 3);
  });
});

describe("HttpRegistryClient.tarballManifest", () => {
  const URL_ = "https://registry.npmjs.org/some-lib/-/some-lib-1.0.0.tgz";
  const PACKAGE_JSON = JSON.stringify({ name: "some-lib", version: "1.0.0", scripts: { postinstall: "node x.js" } });
  const tgz = (entries: TarEntry[]) => streamedResponse(buildTgz(entries));

  it("reads the install scripts from the tarball's package.json", async () => {
    const { fetch } = fakeFetch(tgz([{ name: "package/package.json", content: PACKAGE_JSON }]));
    const read = await client(fetch).tarballManifest(URL_);
    assert.ok("manifest" in read);
    assert.deepEqual(read.manifest.installScripts, { postinstall: "node x.js" });
    assert.equal(read.manifest.name, "some-lib");
  });

  it("reads to the end of the archive, where a later package.json would replace the first", async () => {
    // Random bytes can't be compressed away, so the tarball really is large.
    const archive = buildTgz([
      { name: "package/package.json", content: PACKAGE_JSON },
      { name: "package/blob.bin", content: randomBytes(2_000_000) },
    ]);
    const { fetch } = fakeFetch(streamedResponse(archive));
    const read = await client(fetch).tarballManifest(URL_);
    assert.ok("manifest" in read);
    assert.equal(read.bytesRead, archive.length);
  });

  it("reports a tarball with two package.json files as ambiguous", async () => {
    const decoy = JSON.stringify({ name: "some-lib", version: "1.0.0" });
    const { fetch } = fakeFetch(
      tgz([
        { name: "package/package.json", content: decoy },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]),
    );
    const read = await client(fetch).tarballManifest(URL_);
    assert.ok("ambiguous" in read, JSON.stringify(read));
    assert.deepEqual(read.ambiguous, ["it contains 2 package.json files, and npm installs the last"]);
  });

  it("reads zstd-compressed and uncompressed tarballs, as npm does", async () => {
    const tar = buildTar([{ name: "package/package.json", content: PACKAGE_JSON }]);
    for (const [format, bytes] of [["zstd", zstdCompressSync(tar)], ["uncompressed", tar]] as const) {
      const { fetch } = fakeFetch(streamedResponse(new Uint8Array(bytes), 7));
      const read = await client(fetch).tarballManifest(URL_);
      assert.ok("manifest" in read, `${format}: ${JSON.stringify(read)}`);
      assert.deepEqual(read.manifest.installScripts, { postinstall: "node x.js" });
    }
  });

  it("reports a tarball beyond the size limit as unreadable", async () => {
    const archive = buildTgz([
      { name: "package/package.json", content: PACKAGE_JSON },
      { name: "package/blob.bin", content: randomBytes(200_000) },
    ]);
    const { fetch } = fakeFetch(streamedResponse(archive));
    const limited = new HttpRegistryClient({ fetch, retryDelayMs: 0, maxTarballBytes: 50_000 });
    assert.deepEqual(await limited.tarballManifest(URL_), { unreadable: "the tarball is larger than 50 KB" });
  });

  it("by default reads a tarball with a large binary in it, as platform packages have", async () => {
    // Random bytes don't compress, so this is a 6 MB download: over the old 5 MB limit.
    const archive = buildTgz([
      { name: "package/bin/tool", content: randomBytes(6_000_000) },
      { name: "package/package.json", content: PACKAGE_JSON },
    ]);
    const { fetch } = fakeFetch(streamedResponse(archive));
    const read = await client(fetch).tarballManifest(URL_);
    assert.ok("manifest" in read, JSON.stringify(read));
    assert.ok(read.bytesRead > 6_000_000 && read.bytesRead <= MAX_TARBALL_BYTES);
  });

  it("reports a tarball that isn't there yet, without treating it as a failure", async () => {
    const { fetch } = fakeFetch(new Response("Not found", { status: 404 }));
    const read = await client(fetch).tarballManifest(URL_);
    assert.deepEqual(read, { unreadable: "the registry has no tarball at this address yet (HTTP 404)" });
  });

  it("reports a package.json that isn't valid JSON", async () => {
    const { fetch } = fakeFetch(tgz([{ name: "package/package.json", content: "{ nope" }]));
    assert.deepEqual(await client(fetch).tarballManifest(URL_), { unreadable: "its package.json isn't valid JSON" });
  });

  it("reports an archive without a top-level package.json", async () => {
    const { fetch } = fakeFetch(tgz([{ name: "package/index.js", content: "module.exports = 1;" }]));
    assert.deepEqual(await client(fetch).tarballManifest(URL_), { unreadable: "the archive has no top-level package.json" });
  });

  it("reports a download that isn't a tarball, such as an error page", async () => {
    const { fetch } = fakeFetch(new Response(`<html>${" ".repeat(1_000)}</html>`, { status: 200 }));
    assert.deepEqual(await client(fetch).tarballManifest(URL_), { unreadable: "the download isn't a tar archive" });
  });

  it("reports corrupt compressed data", async () => {
    const archive = new Uint8Array(gzipSync(buildTar([{ name: "package/package.json", content: PACKAGE_JSON }])));
    archive.fill(0xff, 20, 60);
    const { fetch } = fakeFetch(streamedResponse(archive));
    assert.deepEqual(await client(fetch).tarballManifest(URL_), { unreadable: "its compressed data is corrupt" });
  });

  it("treats a download that fails partway as a registry error", async () => {
    const archive = buildTgz([{ name: "package/blob.bin", content: randomBytes(100_000) }]);
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error("connection reset"));
        controller.enqueue(archive.slice(0, 30_000));
        sent = true;
      },
    });
    const { fetch } = fakeFetch(new Response(body, { status: 200 }));
    await assert.rejects(client(fetch).tarballManifest(URL_), {
      name: "RegistryError",
      reason: "the download failed: connection reset",
    });
  });

  it("says when a request times out", async () => {
    // A fetch that never answers, until the client's timeout aborts it. A real
    // request's open socket keeps Node running until then; the timeout's own
    // timer doesn't, so this fake holds a timer open in its place. Without it,
    // Node 22's test runner sees nothing left to wait for and cancels the test.
    const fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const open = setInterval(() => {}, 1_000);
        init?.signal?.addEventListener("abort", () => {
          clearInterval(open);
          reject(init.signal?.reason);
        });
      })) as typeof globalThis.fetch;
    const impatient = new HttpRegistryClient({ fetch, timeoutMs: 20 });
    await assert.rejects(impatient.tarballManifest(URL_), { reason: "no answer within 0.02 s" });
  });

  it("retries once when rate limited", async () => {
    const { fetch, urls } = fakeFetch(
      new Response("slow down", { status: 429, headers: { "retry-after": "0" } }),
      tgz([{ name: "package/package.json", content: PACKAGE_JSON }]),
    );
    assert.ok("manifest" in (await client(fetch).tarballManifest(URL_)));
    assert.equal(urls.length, 2);
  });
});
