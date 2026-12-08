import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Manifest } from "../../src/manifest.ts";
import { manifestMismatch } from "../../src/rules/manifest-mismatch.ts";
import { defaultContext, manifestOf, NO_DEPENDENCIES, packumentOf, pkg, version, withPackument } from "../helpers.ts";

/** Checks some-lib@1.0.0 (no dependencies or executables in the registry) against the given tarball. */
const check = (tarball: Partial<Manifest>) =>
  manifestMismatch.check(pkg(), {
    ...withPackument(packumentOf("some-lib", [version("1.0.0")])),
    tarballManifest: manifestOf(tarball),
  });

describe("DL008 manifest-mismatch", () => {
  it("flags a hidden dependency, as medium", () => {
    const match = check({ dependencies: { ...NO_DEPENDENCIES, dependencies: { sleepover: "*" } } });
    assert.equal(match?.severity, "medium");
    assert.equal(match?.message, "The tarball lists sleepover * in dependencies, which the registry doesn't show");
  });

  it("flags a hidden executable", () => {
    assert.equal(
      check({ bin: { node: "bin/fake-node.js" } })?.message,
      "The tarball installs the command node (bin/fake-node.js), which the registry doesn't show",
    );
  });

  it("flags a different name or version, and lists every difference", () => {
    const match = check({ name: "express", version: "3.0.0" });
    assert.equal(
      match?.message,
      'The tarball gives its name as "express" where the registry has "some-lib"; ' +
        'the tarball gives its version as "3.0.0" where the registry has "1.0.0"',
    );
    assert.equal(match?.evidence["differences"], 2);
  });

  it("stays quiet when the tarball matches, and without the registry metadata or the tarball", () => {
    assert.equal(check({}), undefined);
    assert.equal(manifestMismatch.check(pkg(), defaultContext), undefined);
  });
});
