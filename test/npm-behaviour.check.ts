/**
 * Checks the npm behaviour deplens is built around, with the npm installed on
 * this machine: for a package whose registry metadata and tarball declare
 * different install scripts, `npm install` runs the registry's script and
 * `npm ci` runs the tarball's.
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
