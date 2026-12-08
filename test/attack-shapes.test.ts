/**
 * End-to-end scenarios: one per attack shape seen in real npm compromises,
 * plus legitimate changes that must stay quiet.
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
}): Promise<Outcome> {
  const report = await analyze({
    lockfile: lockfileText(options.lockfile),
    registry: fakeRegistry(options.packuments ?? [], [], options.tarballs).client,
    now: NOW,
  });
  return {
    findings: report.findings.map((f) => `${f.ruleId} ${f.severity} ${f.package.name}`).sort(),
    failsAtHigh: report.findings.some((f) => isAtLeast(f.severity, "high")),
    failsAtMedium: report.findings.some((f) => isAtLeast(f.severity, "medium")),
  };
}

const postinstall = { installScripts: { postinstall: "node setup.js" } };

describe("attack shapes", () => {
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
    // with the version before. (DL007 will also name the disguise itself.)
    const outcome = await scenario({
      lockfile: { "node_modules/helper-lib": registryEntry("helper-lib", "1.0.2") },
      packuments: [packumentOf("helper-lib", [version("1.0.1"), version("1.0.2", { publishedAt: daysAgo(10) })])],
      tarballs: { "helper-lib@1.0.2": tarballWith("helper-lib", "1.0.2", { postinstall: "node dropper.js" }) },
    });
    assert.deepEqual(outcome, { findings: ["DL001 high helper-lib"], failsAtHigh: true, failsAtMedium: true });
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
