import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describeInstallScripts, parseManifest } from "../src/manifest.ts";

describe("parseManifest", () => {
  it("reads the name, version and install scripts, and only the install scripts", () => {
    const manifest = parseManifest(
      JSON.stringify({
        name: "some-lib",
        version: "1.0.0",
        scripts: { test: "node --test", preinstall: "node pre.js", postinstall: "node post.js" },
      }),
    );
    assert.deepEqual(manifest?.installScripts, { preinstall: "node pre.js", postinstall: "node post.js" });
    assert.equal(manifest?.name, "some-lib");
    assert.equal(manifest?.version, "1.0.0");
  });

  it("ignores a leading byte-order mark, as npm does", () => {
    assert.equal(parseManifest('\uFEFF{"name":"some-lib"}')?.name, "some-lib");
  });

  it("returns undefined for anything that isn't a JSON object", () => {
    for (const text of ["{ nope", "[]", '"text"', "null"]) assert.equal(parseManifest(text), undefined, text);
  });

  it("treats fields of the wrong type as missing", () => {
    assert.deepEqual(
      parseManifest(JSON.stringify({ name: 1, version: [], scripts: { install: 2 }, dependencies: { a: 1, b: "^1" }, bin: 3 })),
      {
        name: undefined,
        version: undefined,
        installScripts: {},
        dependencies: { dependencies: { b: "^1" }, optionalDependencies: {}, peerDependencies: {} },
        bin: {},
      },
    );
  });
});

describe("describeInstallScripts", () => {
  it("lists scripts in the order npm runs them", () => {
    assert.equal(
      describeInstallScripts({ postinstall: "node b.js", preinstall: "node a.js" }),
      'preinstall "node a.js", postinstall "node b.js"',
    );
    assert.equal(describeInstallScripts({}), "");
  });
});
