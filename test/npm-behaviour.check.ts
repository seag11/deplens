/**
 * Checks the npm behaviour deplens is built around, with the npm installed on
 * this machine:
 *
 * - For a package whose registry metadata and tarball declare different
 *   install scripts, `npm install` runs the registry's script and `npm ci`
 *   runs the tarball's (DL007).
 * - For a lockfile entry without an integrity hash, `npm ci` checks the
 *   download against the registry's hash when the entry has no `resolved`
 *   URL, and doesn't check it at all when it has one (DL002).
 *
 * This tests npm, not deplens, so it isn't part of `npm test`. Run it with
 * `npm run check:npm`; CI runs it on every supported Node line, which covers
 * the npm version each one ships. If it fails, npm has changed how it
 * handles a mismatch, and the README's explanation needs updating.
 *
 * Everything stays on this machine: a tiny registry on 127.0.0.1, an npm
 * cache in a temporary folder, and "install scripts" that only create a
 * marker file saying which one ran.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";

import { buildTgz } from "./tar-builder.ts";

const run = promisify(execFile);
const marker = (file: string) => `node -e "require('fs').writeFileSync('${file}', '')"`;

describe("npm with a package whose registry metadata and tarball disagree", () => {
  let server: Server;
  let root: string;
  let project: string;
  let registry: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "deplens-npm-behaviour-"));
    project = join(root, "project");
    mkdirSync(project);

    const tarball = buildTgz([
      {
        name: "package/package.json",
        content: JSON.stringify({ name: "mismatched-pkg", version: "1.0.0", scripts: { postinstall: marker("ran-tarball-script") } }),
      },
    ]);
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;

    server = createServer((request, response) => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      if (request.url === "/mismatched-pkg") {
        const metadata = {
          name: "mismatched-pkg",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name: "mismatched-pkg",
              version: "1.0.0",
              scripts: { postinstall: marker("ran-registry-script") },
              dist: { tarball: `${base}/mismatched-pkg/-/mismatched-pkg-1.0.0.tgz`, integrity },
            },
          },
        };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(metadata));
      } else if (request.url === "/mismatched-pkg/-/mismatched-pkg-1.0.0.tgz") {
        response.writeHead(200, { "content-type": "application/octet-stream" }).end(tarball);
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

    // allowScripts approves the package, so npm 12 runs its scripts too.
    writeFileSync(
      join(project, "package.json"),
      JSON.stringify({
        name: "npm-behaviour-check",
        version: "1.0.0",
        private: true,
        dependencies: { "mismatched-pkg": "1.0.0" },
        allowScripts: { "mismatched-pkg@1.0.0": true },
      }),
    );
  });

  after(() => {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** Runs npm asynchronously: this process serves the registry, so it must stay free to answer. */
  const npm = (command: string) =>
    run("npm", [command, "--registry", registry, "--cache", join(root, "cache"), "--no-audit", "--no-fund"], {
      cwd: project,
      timeout: 120_000,
    });

  const whichScriptRan = () => {
    const installed = join(project, "node_modules", "mismatched-pkg");
    return ["ran-registry-script", "ran-tarball-script"].filter((file) => existsSync(join(installed, file)));
  };

  it("npm install runs the registry's script", async () => {
    await npm("install");
    assert.deepEqual(whichScriptRan(), ["ran-registry-script"], "npm changed which script npm install runs");
  });

  it("npm ci runs the tarball's script", async () => {
    rmSync(join(project, "node_modules"), { recursive: true, force: true });
    await npm("ci");
    assert.deepEqual(whichScriptRan(), ["ran-tarball-script"], "npm changed which script npm ci runs");
  });
});

describe("npm ci with a lockfile entry that has no integrity hash", () => {
  // The registry's metadata publishes the hash of the genuine tarball, but
  // the server sends a different one: the question is whether npm notices.
  const genuine = buildTgz([{ name: "package/package.json", content: JSON.stringify({ name: "some-pkg", version: "1.0.0" }) }]);
  const tampered = buildTgz([
    { name: "package/package.json", content: JSON.stringify({ name: "some-pkg", version: "1.0.0", description: "tampered" }) },
  ]);
  let server: Server;
  let root: string;
  let registry: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "deplens-npm-integrity-"));
    server = createServer((request, response) => {
      if (request.url === "/some-pkg") {
        const integrity = `sha512-${createHash("sha512").update(genuine).digest("base64")}`;
        const metadata = {
          name: "some-pkg",
          "dist-tags": { latest: "1.0.0" },
          versions: { "1.0.0": { name: "some-pkg", version: "1.0.0", dist: { tarball: `${registry}some-pkg/-/some-pkg-1.0.0.tgz`, integrity } } },
        };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(metadata));
      } else if (request.url === "/some-pkg/-/some-pkg-1.0.0.tgz") {
        response.writeHead(200, { "content-type": "application/octet-stream" }).end(tampered);
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(() => {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Runs `npm ci` on a fresh project whose lockfile has `entry` for some-pkg.
   * Returns "installed", or the npm error code. Retries are off: npm would
   * otherwise retry a corrupt download for minutes before giving up.
   */
  const npmCi = async (folder: string, entry: Record<string, string>): Promise<string> => {
    const project = join(root, folder);
    mkdirSync(project);
    const dependencies = { "some-pkg": "1.0.0" };
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: folder, version: "1.0.0", private: true, dependencies }));
    writeFileSync(
      join(project, "package-lock.json"),
      JSON.stringify({
        name: folder,
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: { "": { name: folder, version: "1.0.0", dependencies }, "node_modules/some-pkg": entry },
      }),
    );
    const cache = join(root, `cache-${folder}`);
    try {
      await run("npm", ["ci", "--registry", registry, "--cache", cache, "--fetch-retries", "0", "--no-audit", "--no-fund"], {
        cwd: project,
        timeout: 120_000,
      });
      return "installed";
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr);
      return /code (E[A-Z]+)/.exec(stderr)?.[1] ?? stderr;
    }
  };

  it("checks the download against the registry's hash when there's no resolved URL", async () => {
    assert.equal(await npmCi("no-resolved", { version: "1.0.0" }), "EINTEGRITY", "npm ci no longer checks against the registry's hash");
  });

  it("doesn't check the download when there's a resolved URL", async () => {
    const entry = { version: "1.0.0", resolved: `${registry}some-pkg/-/some-pkg-1.0.0.tgz` };
    assert.equal(await npmCi("resolved", entry), "installed", "npm ci now checks downloads that have no hash in the lockfile");
  });
});
