import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { InstallScripts } from "../../src/manifest.ts";
import { hiddenInstallScript } from "../../src/rules/hidden-install-script.ts";
import type { RuleContext } from "../../src/types.ts";
import { defaultContext, manifestOf, packumentOf, pkg, version, withPackument } from "../helpers.ts";

/** Checks some-lib@1.0.0 whose registry metadata and tarball declare the given scripts. */
function check(registry: InstallScripts, tarball: InstallScripts, extra: Partial<RuleContext> = {}) {
  return hiddenInstallScript.check(pkg(), {
    ...withPackument(packumentOf("some-lib", [version("1.0.0", { installScripts: registry })])),
    tarballManifest: manifestOf({ installScripts: tarball }),
    ...extra,
  });
}

describe("DL007 hidden-install-script", () => {
  it("flags a script only the tarball declares, as high", () => {
    const match = check({}, { postinstall: "node setup.js" });
    assert.equal(match?.severity, "high");
    assert.equal(match?.message, 'The tarball runs postinstall "node setup.js", which the registry doesn\'t show');
    assert.deepEqual(match?.evidence, {
      tarballScripts: 'postinstall "node setup.js"',
      registryScripts: "(none)",
      approved: "allowScripts not used",
    });
  });

  it("flags a different command, and a script only the registry shows", () => {
    assert.equal(
      check({ postinstall: "node build.js" }, { postinstall: "node setup.js" })?.message,
      'The tarball runs postinstall "node setup.js" where the registry shows "node build.js"',
    );
    assert.equal(
      check({ preinstall: "node check.js" }, {})?.message,
      'The registry shows preinstall "node check.js", which the tarball doesn\'t have',
    );
  });

  it("leads with the approval when the project approves the package's scripts", () => {
    const match = check({ postinstall: "node build.js" }, { postinstall: "node setup.js" }, { approved: true });
    assert.equal(match?.message, 'Approved in allowScripts, but the tarball runs postinstall "node setup.js" where the registry shows "node build.js"');
    assert.equal(match?.evidence["approved"], true);
  });

  it("is still high when the project uses approvals but hasn't approved this package", () => {
    const match = check({}, { postinstall: "node setup.js" }, { approved: false });
    assert.equal(match?.severity, "high");
    assert.equal(match?.evidence["approved"], false);
  });

  it("stays quiet when the two agree, or for npm's native-addon build script", () => {
    assert.equal(check({ postinstall: "node x.js" }, { postinstall: "node x.js" }), undefined);
    const native = hiddenInstallScript.check(pkg(), {
      ...withPackument(
        packumentOf("some-lib", [version("1.0.0", { installScripts: { install: "node-gyp rebuild" }, buildsNativeAddon: true })]),
      ),
      tarballManifest: manifestOf(),
    });
    assert.equal(native, undefined);
  });

  it("stays quiet without the registry metadata or the tarball", () => {
    assert.equal(hiddenInstallScript.check(pkg(), defaultContext), undefined);
    assert.equal(hiddenInstallScript.check(pkg(), withPackument(packumentOf("some-lib", [version("1.0.0")]))), undefined);
  });
});
