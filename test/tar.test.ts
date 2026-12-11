import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PackageJsonReader, unpacksAsPackageJson, type TarResult } from "../src/tar.ts";
import { buildTar, gnuLongNameEntry, paxEntry, paxPathEntry, type RawBytes, type TarEntry } from "./tar-builder.ts";

const PACKAGE_JSON = '{"name":"some-lib","version":"1.0.0"}';
const DECOY = '{"name":"some-lib","version":"1.0.0","description":"decoy"}';
const FOUND: TarResult = { status: "found", text: PACKAGE_JSON };

/** Feeds an archive to a new reader in chunks of the given size, then ends the stream. */
function read(archive: Uint8Array, chunkSize = archive.length): TarResult {
  const reader = new PackageJsonReader();
  for (let offset = 0; offset < archive.length; offset += chunkSize) {
    const result = reader.push(archive.subarray(offset, offset + chunkSize));
    if (result.status !== "reading") return result;
  }
  return reader.end();
}

const readEntries = (entries: Array<TarEntry | RawBytes>, chunkSize?: number) => read(buildTar(entries), chunkSize);

/** The reasons an archive is ambiguous, or fails the test if it isn't. */
function ambiguity(entries: Array<TarEntry | RawBytes>, options?: { end?: boolean }): readonly string[] {
  const result = read(buildTar(entries, options));
  assert.equal(result.status, "ambiguous", JSON.stringify(result));
  return result.status === "ambiguous" ? result.reasons : [];
}

describe("PackageJsonReader", () => {
  describe("finds the package.json npm installs", () => {
    it("at package/package.json", () => {
      assert.deepEqual(readEntries([{ name: "package/package.json", content: PACKAGE_JSON }]), FOUND);
    });

    it("under any top-level folder name", () => {
      assert.deepEqual(readEntries([{ name: "some-lib/package.json", content: PACKAGE_JSON }]), FOUND);
    });

    it("ignoring package.json files that npm doesn't unpack to the top", () => {
      const result = readEntries([
        { name: "package/lib/package.json", content: '{"name":"nested"}' },
        // npm drops the first path component, which leaves nothing of this one.
        { name: "package.json", content: '{"name":"no-folder"}' },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(result, FOUND);
    });

    it("ignoring folders and links with the name, which npm doesn't unpack", () => {
      const result = readEntries([
        { name: "package/package.json", type: "5" },
        { name: "package/package.json", type: "2", linkpath: "../../outside.json" },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(result, FOUND);
    });

    it("however the bytes are split into chunks", () => {
      const entries: TarEntry[] = [
        { name: "package/README.md", content: "x".repeat(1_500) },
        { name: "package/package.json", content: PACKAGE_JSON },
      ];
      for (const chunkSize of [1, 7, 511, 512, 513, 4096]) {
        assert.deepEqual(readEntries(entries, chunkSize), FOUND, `chunks of ${chunkSize}`);
      }
    });

    it("after a large file", () => {
      const result = readEntries([
        { name: "package/big.bin", content: new Uint8Array(3_000_000).fill(7) },
        { name: "package/package.json", content: PACKAGE_JSON },
      ], 65_536);
      assert.deepEqual(result, FOUND);
    });

    it("in an archive without the closing zero blocks, which npm accepts", () => {
      assert.deepEqual(read(buildTar([{ name: "package/package.json", content: PACKAGE_JSON }], { end: false })), FOUND);
    });

    it("with zero padding after the end of the archive, as some tools write", () => {
      const archive = buildTar([{ name: "package/package.json", content: PACKAGE_JSON }, { raw: new Uint8Array(8_192) }]);
      assert.deepEqual(read(archive), FOUND);
    });

    it("with a size in the base-256 form tar uses for large numbers", () => {
      const size = new TextEncoder().encode(PACKAGE_JSON).length;
      const base256 = (header: Uint8Array) => {
        header.fill(0, 124, 136);
        header[124] = 0x80;
        header[135] = size;
      };
      assert.deepEqual(readEntries([{ name: "package/package.json", content: PACKAGE_JSON, patch: base256 }]), FOUND);
    });

    it("with a global pax header that only sets other values, as git archives have", () => {
      const result = readEntries([
        paxEntry({ comment: "a1b2c3d4" }, "g"),
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(result, FOUND);
    });
  });

  describe("long paths", () => {
    it("joins the ustar prefix and name fields", () => {
      assert.deepEqual(readEntries([{ prefix: "package", name: "package.json", content: PACKAGE_JSON }]), FOUND);
    });

    it("ignores the prefix field in the old GNU format, which has none", () => {
      const result = readEntries([{ prefix: "package", name: "package.json", content: PACKAGE_JSON, magic: "gnu" }]);
      assert.deepEqual(result, { status: "not-found", reason: "the archive has no top-level package.json" });
    });

    it("uses the path from a pax header", () => {
      const result = readEntries([paxPathEntry("package/package.json"), { name: "package/other", content: PACKAGE_JSON }]);
      assert.deepEqual(result, FOUND);
    });

    it("uses the path from a GNU long-name entry", () => {
      const result = readEntries([gnuLongNameEntry("package/package.json"), { name: "package/other", content: PACKAGE_JSON }]);
      assert.deepEqual(result, FOUND);
    });

    it("applies a long path to the next entry only", () => {
      const result = readEntries([
        paxPathEntry("package/lib/data.json"),
        { name: "package/package.json", content: '{"name":"renamed"}' },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      // The pax header renames the first entry, so only the second unpacks to package.json.
      assert.deepEqual(result, FOUND);
    });

    it("keeps a long path across a global pax header, which isn't an entry", () => {
      const result = readEntries([
        gnuLongNameEntry("package/package.json"),
        paxEntry({ comment: "ignored" }, "g"),
        { name: "package/other", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(result, FOUND);
    });
  });

  describe("reports an archive that tools can read differently as ambiguous", () => {
    it("two copies of package.json, of which npm installs the last", () => {
      const reasons = ambiguity([
        { name: "package/package.json", content: DECOY },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(reasons, ["it contains 2 package.json files, and npm installs the last"]);
    });

    it("a second copy under a path that npm unpacks to the same place", () => {
      // Each of these is a package.json npm installed over the first, in
      // experiments with npm 10 and 11; the backslash one does so on Windows.
      for (const path of ["evil/package.json", "package/./package.json", "package//package.json", "./package.json", "x/PACKAGE.json", "package\\package.json"]) {
        const reasons = ambiguity([
          { name: "package/package.json", content: DECOY },
          { name: path, content: PACKAGE_JSON },
        ]);
        assert.equal(reasons[0], "it contains 2 package.json files, and npm installs the last", path);
      }
    });

    it("a single package.json under an unusual path", () => {
      assert.deepEqual(ambiguity([{ name: "package/./package.json", content: PACKAGE_JSON }]), [
        'its package.json is stored as "package/./package.json"',
      ]);
      assert.deepEqual(ambiguity([{ name: "./package.json", content: PACKAGE_JSON }]), [
        'its package.json is stored as "./package.json"',
      ]);
    });

    it("a header with a bad checksum, which npm skips", () => {
      const reasons = ambiguity([
        { name: "package/package.json", content: PACKAGE_JSON, badChecksum: true },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.ok(reasons.includes("a header has a bad checksum"), reasons.join("; "));
    });

    it("a header with a number npm's tar can't read", () => {
      const badMode = (header: Uint8Array) => {
        header[100] = 0x81;
      };
      const reasons = ambiguity([
        { name: "package/index.js", content: "x", patch: badMode },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.ok(reasons.includes("a header has a number npm's tar can't read"), reasons.join("; "));
    });

    it("a file that names a link target, which npm's tar rejects", () => {
      const reasons = ambiguity([
        { name: "package/index.js", content: "x", linkpath: "elsewhere" },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.ok(reasons.includes("a header is invalid"), reasons.join("; "));
    });

    it("an end-of-archive marker with more entries after it", () => {
      const reasons = ambiguity([
        { name: "package/index.js", content: "x" },
        { raw: new Uint8Array(512) },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(reasons, ["it has an end-of-archive marker before more entries"]);
    });

    it("data after the end of the archive", () => {
      const reasons = ambiguity([
        { name: "package/package.json", content: PACKAGE_JSON },
        { raw: new Uint8Array(1_024) },
        { name: "package/package.json", content: DECOY },
      ], { end: false });
      assert.deepEqual(reasons, ["it has data after the end of the archive"]);
    });

    it("a pax header that changes an entry's size", () => {
      const reasons = ambiguity([paxEntry({ size: "0" }), { name: "package/package.json", content: PACKAGE_JSON }]);
      assert.ok(reasons.includes("a pax header changes an entry's size"), reasons.join("; "));
    });

    it("a pax header that changes how the archive is read", () => {
      const reasons = ambiguity([paxEntry({ type: "5" }), { name: "package/package.json", content: PACKAGE_JSON }]);
      assert.ok(reasons.includes("a pax header changes how the archive is read"), reasons.join("; "));
    });

    it("a global pax header that sets a path", () => {
      const reasons = ambiguity([paxEntry({ path: "package/package.json" }, "g"), { name: "package/package.json", content: PACKAGE_JSON }]);
      assert.ok(reasons.includes("a global pax header sets a path or size"), reasons.join("; "));
    });

    it("an entry of an unknown type", () => {
      const reasons = ambiguity([
        { name: "package/odd", type: "Z", content: "x" },
        { name: "package/package.json", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(reasons, ["it has an entry of an unknown type"]);
    });

    it("an archive that ends partway through a file after its package.json", () => {
      const archive = buildTar([
        { name: "package/package.json", content: PACKAGE_JSON },
        { name: "package/index.js", content: "x".repeat(2_000) },
      ]);
      assert.deepEqual(read(archive.subarray(0, 2_048)), {
        status: "ambiguous",
        reasons: ["the archive ends partway through a file"],
      });
    });

    it("an invalid size after its package.json", () => {
      const reasons = ambiguity([
        { name: "package/package.json", content: PACKAGE_JSON },
        { name: "package/index.js", content: "x", patch: (header) => header.set(new TextEncoder().encode("-0000000001\0"), 124) },
      ]);
      assert.deepEqual(reasons, ["it gives a file an invalid size"]);
    });

    it("giving the most telling reasons first, and at most three", () => {
      const result = readEntries([
        { name: "package/a", type: "Z" },
        { name: "package/b", content: "x", badChecksum: true },
        { name: "package/c", content: "x", linkpath: "d" },
        { name: "package/package.json", content: DECOY },
        { name: "package/./package.json", content: PACKAGE_JSON },
      ]);
      assert.deepEqual(result, {
        status: "ambiguous",
        reasons: [
          "it contains 2 package.json files, and npm installs the last",
          'its package.json is stored as "package/./package.json"',
          "it has an entry of an unknown type",
        ],
      });
    });
  });

  describe("reports why it found nothing", () => {
    it("an archive without a top-level package.json", () => {
      assert.deepEqual(readEntries([{ name: "package/index.js", content: "module.exports = 1;" }]), {
        status: "not-found",
        reason: "the archive has no top-level package.json",
      });
    });

    it("an archive that ends partway through a file before any package.json", () => {
      const archive = buildTar([{ name: "package/index.js", content: "x".repeat(2_000) }]);
      assert.deepEqual(read(archive.subarray(0, 700)), {
        status: "not-found",
        reason: "the archive ends partway through a file",
      });
    });

    it("a download that isn't a tar archive, such as an error page", () => {
      const page = new TextEncoder().encode("<html>".padEnd(1_024, " "));
      assert.deepEqual(read(page), { status: "not-found", reason: "the download isn't a tar archive" });
    });

    it("a package.json too large to be real", () => {
      const result = readEntries([{ name: "package/package.json", content: `{"pad":"${"x".repeat(1_100_000)}"}` }]);
      assert.deepEqual(result, { status: "not-found", reason: "its package.json is larger than 1 MB" });
    });
  });

  it("answers only at the end of the stream, since a later copy would replace the package.json", () => {
    const reader = new PackageJsonReader();
    assert.equal(reader.push(buildTar([{ name: "package/package.json", content: PACKAGE_JSON }])).status, "reading");
    assert.deepEqual(reader.end(), FOUND);
  });
});

describe("unpacksAsPackageJson", () => {
  it("matches every path npm unpacks to the package's package.json", () => {
    for (const path of [
      "package/package.json",
      "some-lib/package.json",
      "package/./package.json",
      "package//package.json",
      "./package.json",
      "x/PACKAGE.JSON",
      "package/package.json.",
      "package\\package.json",
      "package/C:package.json",
      "package/C:\\package.json",
      "package/\\\\server\\share\\package.json",
      "package///package.json",
    ]) {
      assert.equal(unpacksAsPackageJson(path), true, path);
    }
  });

  it("doesn't match paths npm unpacks elsewhere, or not at all", () => {
    for (const path of [
      "package.json",
      "package/lib/package.json",
      "./package/package.json",
      "/package/package.json",
      "package/../package.json",
      "a/b/../package.json",
      "package/package.json5",
      "package/package-lock.json",
      // npm strips the leading slashes one at a time, leaving server/share/package.json.
      "package///server/share/package.json",
    ]) {
      assert.equal(unpacksAsPackageJson(path), false, path);
    }
  });
});
