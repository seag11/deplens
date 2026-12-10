import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { compareInstallScripts, compareManifests } from "../src/compare.ts";
import { parseManifest } from "../src/manifest.ts";
import { parsePackument } from "../src/packument.ts";
import { manifestOf, NO_DEPENDENCIES, version } from "./helpers.ts";

describe("compareInstallScripts", () => {
  it("finds nothing when both sides declare the same scripts", () => {
    const scripts = { postinstall: "node install.js" };
    assert.deepEqual(compareInstallScripts(version("1.0.0", { installScripts: scripts }), manifestOf({ installScripts: scripts })), []);
  });

  it("reports a script only the tarball declares", () => {
    assert.deepEqual(compareInstallScripts(version("1.0.0"), manifestOf({ installScripts: { postinstall: "node x.js" } })), [
      { script: "postinstall", registry: undefined, tarball: "node x.js" },
    ]);
  });

  it("reports a script only the registry declares, since npm install would run it", () => {
    assert.deepEqual(compareInstallScripts(version("1.0.0", { installScripts: { preinstall: "node x.js" } }), manifestOf()), [
      { script: "preinstall", registry: "node x.js", tarball: undefined },
    ]);
  });

  it("reports the same script with a different command", () => {
    const registry = version("1.0.0", { installScripts: { install: "node-gyp rebuild" }, buildsNativeAddon: true });
    assert.deepEqual(compareInstallScripts(registry, manifestOf({ installScripts: { install: "node setup.js" } })), [
      { script: "install", registry: "node-gyp rebuild", tarball: "node setup.js" },
    ]);
  });

  it("accepts the node-gyp install script npm adds for native addons", () => {
    const registry = version("1.0.0", { installScripts: { install: "node-gyp rebuild" }, buildsNativeAddon: true });
    assert.deepEqual(compareInstallScripts(registry, manifestOf()), []);
    // Only for a native addon: without binding.gyp the same script is a real difference.
    const notNative = version("1.0.0", { installScripts: { install: "node-gyp rebuild" } });
    assert.equal(compareInstallScripts(notNative, manifestOf()).length, 1);
  });
});

describe("compareManifests", () => {
  const deps = (field: "dependencies" | "optionalDependencies" | "peerDependencies", entries: Record<string, string>) => ({
    ...NO_DEPENDENCIES,
    [field]: entries,
  });

  it("finds nothing when the tarball matches the registry", () => {
    const shared = { dependencies: deps("dependencies", { a: "^1.0.0" }), bin: { cli: "bin/cli.js" } };
    assert.deepEqual(compareManifests("some-lib", version("1.0.0", shared), manifestOf(shared)), []);
  });

  describe("reports", () => {
    it("a different name or version in the tarball", () => {
      const differences = compareManifests("some-lib", version("1.0.0"), manifestOf({ name: "other-lib", version: "3.0.0" }));
      assert.deepEqual(differences, [
        { kind: "identity", field: "name", registry: "some-lib", tarball: "other-lib" },
        { kind: "identity", field: "version", registry: "1.0.0", tarball: "3.0.0" },
      ]);
    });

    it("a dependency the registry doesn't list in any field", () => {
      const differences = compareManifests("some-lib", version("1.0.0"), manifestOf({ dependencies: deps("dependencies", { sleepover: "*" }) }));
      assert.deepEqual(differences, [{ kind: "dependency", field: "dependencies", name: "sleepover", registry: undefined, tarball: "*" }]);
    });

    it("the same dependency with a different range in the same field", () => {
      const registry = version("1.0.0", { dependencies: deps("dependencies", { a: "^1.0.0" }) });
      const differences = compareManifests("some-lib", registry, manifestOf({ dependencies: deps("dependencies", { a: "^2.0.0" }) }));
      assert.deepEqual(differences, [{ kind: "dependency", field: "dependencies", name: "a", registry: "^1.0.0", tarball: "^2.0.0" }]);
    });

    it("an executable the registry doesn't show, or that points at another file", () => {
      const registry = version("1.0.0", { bin: { cli: "bin/cli.js" } });
      const differences = compareManifests(
        "some-lib",
        registry,
        manifestOf({ bin: { cli: "bin/other.js", node: "bin/fake-node.js" } }),
      );
      assert.deepEqual(differences, [
        { kind: "bin", command: "cli", registry: "bin/cli.js", tarball: "bin/other.js" },
        { kind: "bin", command: "node", registry: undefined, tarball: "bin/fake-node.js" },
      ]);
    });
  });

  describe("accepts the harmless differences measured on real packages", () => {
    it("optional dependencies the registry copied into dependencies (older publishing tools)", () => {
      const registry = version("1.0.0", {
        dependencies: { ...NO_DEPENDENCIES, dependencies: { "@x/linux": "1.0.0" }, optionalDependencies: { "@x/linux": "1.0.0" } },
      });
      const tarball = manifestOf({ dependencies: deps("optionalDependencies", { "@x/linux": "1.0.0" }) });
      assert.deepEqual(compareManifests("some-lib", registry, tarball), []);
    });

    it("the same dependency in two fields with different ranges", () => {
      const both = { ...NO_DEPENDENCIES, dependencies: { "markdown-it": "^14.3.0" }, peerDependencies: { "markdown-it": "^14.0.0" } };
      assert.deepEqual(compareManifests("some-lib", version("1.0.0", { dependencies: both }), manifestOf({ dependencies: both })), []);
    });

    it("a dependency listed only by the registry (every client installs the registry's list)", () => {
      const registry = version("1.0.0", { dependencies: deps("dependencies", { a: "^1.0.0" }) });
      assert.deepEqual(compareManifests("some-lib", registry, manifestOf()), []);
    });

    it("bin written as a string, an object or with ./", () => {
      const registry = parsePackument({ name: "some-lib", versions: { "1.0.0": { bin: { "some-lib": "cli.js" } } } })!.versions[0]!;
      for (const bin of ['"./cli.js"', '"cli.js"', '{"some-lib":"./cli.js"}']) {
        const tarball = parseManifest(`{"name":"some-lib","version":"1.0.0","bin":${bin}}`)!;
        assert.deepEqual(compareManifests("some-lib", registry, tarball), [], bin);
      }
    });

    it("executables listed through directories.bin, which can't be compared", () => {
      const tarball = parseManifest('{"name":"some-lib","version":"1.0.0","directories":{"bin":"./bin"}}')!;
      assert.equal(tarball.bin, undefined);
      assert.deepEqual(compareManifests("some-lib", version("1.0.0", { bin: { cli: "bin/cli.js" } }), tarball), []);
    });

    it("a byte-order mark at the start of the tarball's package.json", () => {
      const tarball = parseManifest('\uFEFF{"name":"some-lib","version":"1.0.0"}')!;
      assert.deepEqual(compareManifests("some-lib", version("1.0.0"), tarball), []);
    });
  });
});
