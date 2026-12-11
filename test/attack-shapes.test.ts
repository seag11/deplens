/**
 * End-to-end scenarios: one per attack shape deplens is meant to catch,
 * from real npm compromises and from published proofs of concept, plus
 * legitimate changes that must stay quiet.
 *
 * Each scenario records which rules fire and whether CI fails at the default
 * threshold (`--fail-on high`) and at the threshold recommended for pull
 * requests (`--fail-on medium`). Together they document what deplens catches
 * and, just as importantly, what it doesn't. Scenarios that nothing catches
 * yet stay here on purpose, so the gaps are written down rather than assumed
 * away.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { analyze } from "../src/analyze.ts";
import type { Packument } from "../src/packument.ts";
import { isAtLeast } from "../src/severity.ts";
import type { TarballRead } from "../src/registry.ts";
import {
  daysAgo,
  fakeRegistry,
  hoursAgo,
  lockfileText,
  NOW,
  packumentOf,
  registryEntry,
  tarballWith,
  version,
} from "./helpers.ts";

interface Outcome {
  /** "RULE severity package", sorted. */
  readonly findings: string[];
  readonly failsAtHigh: boolean;
  readonly failsAtMedium: boolean;
}

async function scenario(options: {
  lockfile: Record<string, unknown>;
  packuments?: Packument[];
  /** Tarballs whose package.json differs from the registry metadata, by name@version. */
  tarballs?: Record<string, TarballRead>;
  /** The project's npm 12 install-script approvals. */
  allowScripts?: Record<string, boolean>;
}): Promise<Outcome> {
  const report = await analyze({
    lockfile: lockfileText(options.lockfile),
    registry: fakeRegistry(options.packuments ?? [], [], options.tarballs).client,
    now: NOW,
    ...(options.allowScripts ? { packageJson: JSON.stringify({ name: "my-app", allowScripts: options.allowScripts }) } : {}),
  });
  return {
    findings: report.findings.map((f) => `${f.ruleId} ${f.severity} ${f.package.name}`).sort(),
    failsAtHigh: report.findings.some((f) => isAtLeast(f.severity, "high")),
    failsAtMedium: report.findings.some((f) => isAtLeast(f.severity, "medium")),
  };
}

const postinstall = { installScripts: { postinstall: "node setup.js" } };

const nativeBuild = { installScripts: { install: "node-gyp rebuild" }, buildsNativeAddon: true };

describe("attack shapes", () => {
  it("an approved native addon whose tarball runs a dropper behind its familiar build script", async () => {
    // The main case: the package legitimately needs an install script, so the
    // project approves it. The new version's registry metadata still shows the
    // familiar node-gyp build, which is what the person renewing the approval
    // sees. Its tarball runs a dropper instead, and npm ci runs the tarball's.
    const outcome = await scenario({
      lockfile: { "node_modules/native-addon": registryEntry("native-addon", "3.2.0", { hasInstallScript: true }) },
      packuments: [
        packumentOf("native-addon", [
          version("3.1.0", { ...nativeBuild, publishedAt: daysAgo(60) }),
          version("3.2.0", { ...nativeBuild, publishedAt: daysAgo(20) }),
        ]),
      ],
      tarballs: { "native-addon@3.2.0": tarballWith("native-addon", "3.2.0", { install: "node setup.js" }) },
      allowScripts: { "native-addon@3.2.0": true },
    });
    // DL001 stays low: from outside, an install script on an older, familiar
    // package looks normal. Only the comparison exposes it.
    assert.deepEqual(outcome, {
      findings: ["DL001 low native-addon", "DL007 high native-addon"],
      failsAtHigh: true,
      failsAtMedium: true,
    });
  });

  it("an approved native addon whose tarball hides a second package.json behind one that matches the registry", async () => {
    // A tool that reads the first package.json in the tarball sees the
    // familiar build script, matching the registry. npm unpacks both and
    // installs the second, which runs a dropper.
    const outcome = await scenario({
      lockfile: { "node_modules/native-addon": registryEntry("native-addon", "3.2.0", { hasInstallScript: true }) },
      packuments: [
        packumentOf("native-addon", [
          version("3.1.0", { ...nativeBuild, publishedAt: daysAgo(60) }),
          version("3.2.0", { ...nativeBuild, publishedAt: daysAgo(20) }),
        ]),
      ],
      tarballs: {
        "native-addon@3.2.0": { ambiguous: ["it contains 2 package.json files, and npm installs the last"], bytesRead: 0 },
      },
      allowScripts: { "native-addon@3.2.0": true },
    });
    assert.deepEqual(outcome, {
      findings: ["DL001 low native-addon", "DL009 high native-addon"],
      failsAtHigh: true,
      failsAtMedium: true,
    });
  });

  it("a release that hides a dependency and an executable from the registry", async () => {
    const outcome = await scenario({
      lockfile: { "node_modules/some-lib": registryEntry("some-lib", "2.0.1") },
      packuments: [packumentOf("some-lib", [version("2.0.0"), version("2.0.1", { publishedAt: daysAgo(10) })])],
      tarballs: {
        "some-lib@2.0.1": tarballWith("some-lib", "2.0.1", {}, {
          dependencies: { dependencies: { helper: "*" }, optionalDependencies: {}, peerDependencies: {} },
          bin: { node: "bin/node.js" },
        }),
      },
    });
    assert.deepEqual(outcome, { findings: ["DL008 medium some-lib"], failsAtHigh: false, failsAtMedium: true });
  });

  it("a stolen token publishes a patch that adds an install script", async () => {
    // The script is new in this version and the version is hours old.
    const outcome = await scenario({
      lockfile: { "node_modules/some-lib": registryEntry("some-lib", "1.4.2", { hasInstallScript: true }) },
      packuments: [
        packumentOf("some-lib", [
          version("1.4.1", { publishedAt: daysAgo(30) }),
          version("1.4.2", { ...postinstall, publishedAt: hoursAgo(5) }),
        ]),
      ],
    });
    assert.deepEqual(outcome, { findings: ["DL001 high some-lib"], failsAtHigh: true, failsAtMedium: true });
  });

  it("a hijacked CI workflow publishes a new install script with valid provenance", async () => {
    // Provenance can't help: the release really did come from the project's
    // CI. The new script on a fresh version still stands out.
    const outcome = await scenario({
      lockfile: { "node_modules/some-lib": registryEntry("some-lib", "3.2.1", { hasInstallScript: true }) },
      packuments: [
        packumentOf("some-lib", [
          version("3.2.0", { publishedAt: daysAgo(20) }),
          version("3.2.1", { ...postinstall, publishedAt: hoursAgo(2) }),
        ]),
      ],
    });
    assert.deepEqual(outcome, { findings: ["DL001 high some-lib"], failsAtHigh: true, failsAtMedium: true });
  });

  it("an install script hidden from the registry metadata", async () => {
    // The registry shows no install script, so npm records none in the
    // lockfile. The tarball's package.json has one, and npm ci runs it.
    // DL001 reads the tarball, so it sees the script, and it's new compared
    // with the version before. DL007 names the disguise itself.
    const outcome = await scenario({
      lockfile: { "node_modules/helper-lib": registryEntry("helper-lib", "1.0.2") },
      packuments: [packumentOf("helper-lib", [version("1.0.1"), version("1.0.2", { publishedAt: daysAgo(10) })])],
      tarballs: { "helper-lib@1.0.2": tarballWith("helper-lib", "1.0.2", { postinstall: "node dropper.js" }) },
    });
    assert.deepEqual(outcome, {
      findings: ["DL001 high helper-lib", "DL007 high helper-lib"],
      failsAtHigh: true,
      failsAtMedium: true,
    });
  });

  it("a dependency is installed from a git repository", async () => {
    const outcome = await scenario({
      lockfile: { "node_modules/forked-lib": { version: "1.0.0", resolved: "github:someone/forked-lib#4f2c1e9" } },
    });
    assert.deepEqual(outcome, { findings: ["DL002 medium forked-lib"], failsAtHigh: false, failsAtMedium: true });
  });

  describe("not caught yet", () => {
    it("a payload hidden in the library code, with no install script", async () => {
      // Nothing runs at install, so no install-script check can see it.
      // Reviewing what changed in a package's code is on the plan, under "Later".
      const outcome = await scenario({
        lockfile: { "node_modules/some-lib": registryEntry("some-lib", "4.0.1") },
        packuments: [
          packumentOf("some-lib", [
            version("4.0.0", { publishedAt: daysAgo(200) }),
            version("4.0.1", { publishedAt: hoursAgo(4) }),
          ]),
        ],
      });
      assert.deepEqual(outcome, { findings: [], failsAtHigh: false, failsAtMedium: false });
    });

  });
});

describe("legitimate changes that must stay quiet", () => {
  it("a native addon whose registry metadata carries npm's added build script, counted as checked", async () => {
    const report = await analyze({
      lockfile: lockfileText({ "node_modules/native-addon": registryEntry("native-addon", "2.1.0", { hasInstallScript: true }) }),
      registry: fakeRegistry([
        packumentOf("native-addon", [
          version("2.0.0", { ...nativeBuild, publishedAt: daysAgo(90) }),
          version("2.1.0", { ...nativeBuild, publishedAt: daysAgo(14) }),
        ]),
      ], [], {
        // The tarball's own package.json doesn't declare the build script.
        "native-addon@2.1.0": tarballWith("native-addon", "2.1.0", {}),
      }).client,
      now: NOW,
    });
    assert.deepEqual(
      report.findings.map((f) => `${f.ruleId} ${f.severity}`),
      ["DL001 low"],
    );
    assert.equal(report.tarballsRead, 1);
  });

  it("a native addon releases an update with the same install script", async () => {
    const outcome = await scenario({
      lockfile: { "node_modules/native-addon": registryEntry("native-addon", "2.1.0", { hasInstallScript: true }) },
      packuments: [
        packumentOf("native-addon", [
          version("2.0.0", { ...postinstall, publishedAt: daysAgo(90) }),
          version("2.1.0", { ...postinstall, publishedAt: daysAgo(14) }),
        ]),
      ],
    });
    assert.deepEqual(outcome, { findings: ["DL001 low native-addon"], failsAtHigh: false, failsAtMedium: false });
  });

  it("an ordinary update with no install script", async () => {
    const outcome = await scenario({
      lockfile: { "node_modules/some-lib": registryEntry("some-lib", "5.1.0") },
      packuments: [packumentOf("some-lib", [version("5.0.0", { publishedAt: daysAgo(90) }), version("5.1.0")])],
    });
    assert.deepEqual(outcome, { findings: [], failsAtHigh: false, failsAtMedium: false });
  });
});
