import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PackageJsonFinder, type TarSearch } from "../src/tar.ts";
import { buildTar, gnuLongNameEntry, paxPathEntry, type TarEntry } from "./tar-builder.ts";

const PACKAGE_JSON = '{"name":"some-lib","version":"1.0.0"}';

/** Feeds an archive to a new finder in chunks of the given size, then ends the stream. */
function search(archive: Uint8Array, chunkSize = archive.length): { result: TarSearch; bytesFed: number } {
  const finder = new PackageJsonFinder();
  let bytesFed = 0;
  for (let offset = 0; offset < archive.length; offset += chunkSize) {
    const chunk = archive.subarray(offset, offset + chunkSize);
    bytesFed += chunk.length;
    const result = finder.push(chunk);
    if (result.status !== "searching") return { result, bytesFed };
  }
  return { result: finder.end(), bytesFed };
}

const find = (entries: TarEntry[], chunkSize?: number) => search(buildTar(entries), chunkSize).result;

describe("PackageJsonFinder", () => {
  it("finds package/package.json", () => {
    assert.deepEqual(find([{ name: "package/package.json", content: PACKAGE_JSON }]), {
      status: "found",
      text: PACKAGE_JSON,
    });
  });

  it("finds it under any top-level folder name, or with a leading ./", () => {
    assert.equal(find([{ name: "some-lib/package.json", content: PACKAGE_JSON }]).status, "found");
    assert.equal(find([{ name: "./package/package.json", content: PACKAGE_JSON }]).status, "found");
  });

  it("ignores package.json files that aren't one folder deep", () => {
    const result = find([
      { name: "package/lib/package.json", content: '{"name":"nested"}' },
      { name: "package.json", content: '{"name":"no-folder"}' },
      { name: "package/package.json", content: PACKAGE_JSON },
    ]);
    assert.deepEqual(result, { status: "found", text: PACKAGE_JSON });
  });

  it("ignores folders and other non-file entries with the right name", () => {
    const result = find([
      { name: "package/package.json", type: "5" },
      { name: "package/package.json", content: PACKAGE_JSON },
    ]);
    assert.deepEqual(result, { status: "found", text: PACKAGE_JSON });
  });

  it("gives the same answer however the bytes are split into chunks", () => {
    const entries: TarEntry[] = [
      { name: "package/README.md", content: "x".repeat(1_500) },
      { name: "package/package.json", content: PACKAGE_JSON },
    ];
    for (const chunkSize of [1, 7, 511, 512, 513, 4096]) {
      assert.deepEqual(find(entries, chunkSize), { status: "found", text: PACKAGE_JSON }, `chunks of ${chunkSize}`);
    }
  });

  it("answers as soon as package.json has been read, without needing the rest", () => {
    const archive = buildTar([
      { name: "package/package.json", content: PACKAGE_JSON },
      { name: "package/big.bin", content: new Uint8Array(1_000_000) },
    ]);
    const { result, bytesFed } = search(archive, 512);
    assert.equal(result.status, "found");
    assert.ok(bytesFed < 2_048, `read ${bytesFed} of ${archive.length} bytes`);
  });

  it("skips a large file before package.json", () => {
    const result = find([
      { name: "package/big.bin", content: new Uint8Array(3_000_000).fill(7) },
      { name: "package/package.json", content: PACKAGE_JSON },
    ], 65_536);
    assert.deepEqual(result, { status: "found", text: PACKAGE_JSON });
  });

  describe("long paths", () => {
    it("joins the ustar prefix and name fields", () => {
      assert.equal(find([{ prefix: "package", name: "package.json", content: PACKAGE_JSON }]).status, "found");
    });

    it("uses the path from a pax extended header", () => {
      const result = find([paxPathEntry("package/package.json"), { name: "decoy-name", content: PACKAGE_JSON }]);
      assert.deepEqual(result, { status: "found", text: PACKAGE_JSON });
    });

    it("uses the path from a GNU long-name entry", () => {
      const result = find([gnuLongNameEntry("package/package.json"), { name: "decoy-name", content: PACKAGE_JSON }]);
      assert.deepEqual(result, { status: "found", text: PACKAGE_JSON });
    });

    it("applies a long path to the next entry only", () => {
      const result = find([
        paxPathEntry("package/lib/not-this.json"),
        { name: "package/package.json", content: '{"name":"wrong"}' },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      // The first package.json entry is renamed by the pax header; the second is the real one.
      assert.deepEqual(result, { status: "found", text: PACKAGE_JSON });
    });

    it("doesn't let a global pax header take the next entry's path", () => {
      const result = find([
        gnuLongNameEntry("package/package.json"),
        { name: "PaxHeader/global", type: "g", content: "20 comment=ignored\n" },
        { name: "decoy-name", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(result, { status: "found", text: PACKAGE_JSON });
    });
  });

  describe("reports why it found nothing", () => {
    it("an archive without a top-level package.json", () => {
      assert.deepEqual(find([{ name: "package/index.js", content: "module.exports = 1;" }]), {
        status: "not-found",
        reason: "the archive has no top-level package.json",
      });
    });

    it("a stream that ends early", () => {
      const archive = buildTar([{ name: "package/index.js", content: "x".repeat(2_000) }]);
      assert.deepEqual(search(archive.subarray(0, 700)).result, {
        status: "not-found",
        reason: "the archive ended before a top-level package.json",
      });
    });

    it("bytes that aren't a tar archive", () => {
      const notTar = new TextEncoder().encode("<html>".padEnd(1_024, " "));
      assert.deepEqual(search(notTar).result, { status: "not-found", reason: "the tarball isn't a valid tar archive" });
    });

    it("a package.json too large to be real", () => {
      const result = find([{ name: "package/package.json", content: `{"pad":"${"x".repeat(1_100_000)}"}` }]);
      assert.deepEqual(result, { status: "not-found", reason: "its package.json is larger than 1 MB" });
    });
  });

  it("keeps returning its answer after it has one", () => {
    const finder = new PackageJsonFinder();
    const archive = buildTar([{ name: "package/package.json", content: PACKAGE_JSON }]);
    assert.equal(finder.push(archive).status, "found");
    assert.equal(finder.push(new Uint8Array(512)).status, "found");
    assert.equal(finder.end().status, "found");
  });
});
