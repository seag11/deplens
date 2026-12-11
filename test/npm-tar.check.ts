/**
 * Checks deplens's tar reader against the tar library of the npm installed on
 * this machine, the one that unpacks every package npm installs.
 *
 * It builds thousands of archives from the structures crafted archives use
 * (duplicate and disguised package.json entries, bad checksums, stray zero
 * blocks, pax and GNU headers, links, unknown types, truncation), unpacks
 * each with npm's tar using the options npm uses for packages, and compares
 * the package.json npm leaves on disk with deplens's answer. deplens may call
 * an archive ambiguous (DL009) where npm reads it fine; it must never answer
 * with a different package.json from npm's, or with none when npm installs
 * one. It also compares deplens's path rules with npm's own path functions.
 *
 * Like npm-behaviour.check.ts, this tests deplens against npm, so it runs
 * with `npm run check:npm`, not `npm test`. The archives come from a seeded
 * generator, so a failure is reproducible.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { PackageJsonReader, unpacksAsPackageJson } from "../src/tar.ts";
import { buildTar, gnuLongNameEntry, paxEntry, type RawBytes, type TarEntry } from "./tar-builder.ts";

/** npm's bundled tar library, loaded from the npm on PATH. */
interface NpmTar {
  x(options: Record<string, unknown>): void;
}

/**
 * The folder of the npm that runs this check: `npm run` sets npm_execpath to
 * its own bin/npm-cli.js. Run directly with node, it's the global npm.
 */
const npmFolder = process.env["npm_execpath"]?.endsWith("npm-cli.js")
  ? path.dirname(path.dirname(process.env["npm_execpath"]))
  : path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8", shell: process.platform === "win32" }).trim(), "npm");
const require = createRequire(path.join(npmFolder, "package.json"));
const tarFolder = path.dirname(require.resolve("tar/package.json"));
const tar = require("tar") as NpmTar;
// Not one of the package's public entry points, so loaded by its path.
const { stripAbsolutePath } = require(path.join(tarFolder, "dist", "commonjs", "strip-absolute-path.js")) as {
  stripAbsolutePath(path: string): [string, string];
};

/** A small seeded generator (mulberry32), so every run builds the same archives. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("deplens's tar reader agrees with npm's tar", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(path.join(tmpdir(), "deplens-npm-tar-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("never answers with a different package.json from the one npm unpacks", () => {
    const next = random(1);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    let serial = 0;
    const packageJson = () => `{"name":"p","version":"1.0.${serial++}"}`;
    const paths = [
      "package/package.json",
      "package/package.json",
      "x/package.json",
      "package/./package.json",
      "./package.json",
      "package//package.json",
      "package.json",
      "package/lib/package.json",
      "./package/package.json",
      "x/PACKAGE.json",
      "package/index.js",
    ];
    const base256Size = (header: Uint8Array) => {
      header.fill(0, 124, 136);
      header[124] = 0x80;
      header[135] = 30;
    };
    const parts: Array<() => Array<TarEntry | RawBytes>> = [
      () => [{ name: pick(paths), content: packageJson() }],
      () => [{ name: pick(paths), content: packageJson(), badChecksum: true }],
      () => [{ raw: new Uint8Array(512) }],
      () => [paxEntry({ path: pick(paths) }), { name: pick(paths), content: packageJson() }],
      () => [paxEntry({ size: String(Math.floor(next() * 1_200)) }), { name: pick(paths), content: packageJson() }],
      () => [paxEntry({ size: "40" }, "g")],
      () => [gnuLongNameEntry(pick(paths)), { name: pick(paths), content: packageJson() }],
      () => [{ name: pick(paths), type: pick(["5", "1", "2", "Z", "7", "", "6", "x", "L"]), content: packageJson(), ...(next() < 0.5 ? { linkpath: "t" } : {}) }],
      () => [{ name: pick(paths), content: packageJson(), linkpath: "t" }],
      () => [{ name: "package/big", content: "y".repeat(Math.floor(next() * 3_000)) }],
      () => [{ prefix: pick(["package", "x", "", "a/b"]), name: pick(["package.json", "package/package.json"]), content: packageJson(), magic: pick(["ustar", "gnu"] as const) }],
      () => [{ name: pick(paths), content: packageJson(), patch: base256Size }],
    ];

    const outcomes: Record<string, number> = {};
    for (let i = 0; i < 2_000; i++) {
      const entries = Array.from({ length: 1 + Math.floor(next() * 5) }, () => pick(parts)()).flat();
      let archive: Uint8Array = buildTar(entries, { end: next() < 0.8 });
      if (next() < 0.1) archive = archive.subarray(0, Math.floor(next() * archive.length));
      if (next() < 0.1) archive = Buffer.concat([archive, buildTar([{ name: "package/package.json", content: packageJson() }])]);

      const reader = new PackageJsonReader();
      for (let offset = 0; offset < archive.length; offset += 700) reader.push(archive.subarray(offset, offset + 700));
      const ours = reader.end();

      const file = path.join(root, `${i}.tar`);
      const folder = path.join(root, String(i));
      writeFileSync(file, archive);
      mkdirSync(folder);
      try {
        // The options npm (through pacote) uses to unpack a package.
        tar.x({
          file,
          cwd: folder,
          sync: true,
          strip: 1,
          noChmod: true,
          noMtime: true,
          preserveOwner: false,
          filter: (_path: string, entry: { type: string }) => (/Link$/.test(entry.type) ? false : /File$/.test(entry.type) ? true : undefined),
        });
      } catch {
        // npm fails the install, but may already have unpacked a package.json.
      }
      let npm: string | undefined;
      try {
        npm = readFileSync(path.join(folder, "package.json"), "utf8");
      } catch {
        npm = undefined;
      }
      rmSync(folder, { recursive: true, force: true });
      rmSync(file);

      outcomes[ours.status] = (outcomes[ours.status] ?? 0) + 1;
      if (ours.status === "found") assert.equal(ours.text, npm, `archive ${i}: deplens and npm read different package.json files`);
      if (ours.status === "not-found") assert.equal(npm, undefined, `archive ${i}: npm unpacks a package.json that deplens didn't find`);
    }
    // The generator must exercise all three answers, or the check proves little.
    assert.ok((outcomes["found"] ?? 0) > 50 && (outcomes["ambiguous"] ?? 0) > 50 && (outcomes["not-found"] ?? 0) > 50, JSON.stringify(outcomes));
  });

  it("matches npm's path rules for which entries unpack to package.json", () => {
    const next = random(2);
    const tokens = ["package", "x", ".", "..", "", "package.json", "PACKAGE.JSON", "package.json.", "package.json ", "C:", "c:\\", "\\", "\\\\srv\\sh\\", "//?/C:/", "/", "//", "a\\..\\", "srv", "sh"];
    for (let i = 0; i < 100_000; i++) {
      const count = 1 + Math.floor(next() * 5);
      let candidate = "";
      for (let j = 0; j < count; j++) candidate += (j > 0 && next() < 0.8 ? "/" : "") + tokens[Math.floor(next() * tokens.length)];
      const npm = npmUnpacksAsPackageJson(candidate, path.posix) || npmUnpacksAsPackageJson(candidate, path.win32);
      assert.equal(unpacksAsPackageJson(candidate), npm, JSON.stringify(candidate));
    }
  });

  /**
   * npm's unpacking of one path, with one platform's path rules: drop the
   * first component, strip absolute roots, refuse "..", resolve the rest. On
   * macOS and Windows the file system ignores case, and Windows drops
   * trailing dots and spaces from a name.
   */
  function npmUnpacksAsPackageJson(entryPath: string, platform: typeof path.posix): boolean {
    const windows = platform === path.win32;
    const parts = (windows ? entryPath.replaceAll("\\", "/") : entryPath).split("/");
    parts.splice(0, 1);
    if (parts.join("/") === "") return false;
    const [, stripped] = stripAbsolutePath(parts.join("/"));
    if ((windows ? stripped.replaceAll("\\", "/") : stripped).split("/").includes("..")) return false;
    const cwd = windows ? "C:\\project\\package" : "/project/package";
    const target = platform.resolve(cwd, stripped);
    const name = windows ? target.replace(/[. ]+$/, "") : target;
    return name.toLowerCase() === platform.join(cwd, "package.json").toLowerCase();
  }
});
