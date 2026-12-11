import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { analyze } from "../src/analyze.ts";
import { RegistryError, type RegistryClient } from "../src/registry.ts";
import type { Rule } from "../src/types.ts";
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

/** The warnings without the notes every offline run carries. */
const withoutOfflineNotes = (warnings: readonly string[]) => warnings.filter((w) => !w.startsWith("Offline:"));

describe("analyze", () => {
  it("attaches the rule, package and dependency path to each finding", async () => {
    const text = lockfileText({
      "": { name: "my-app", dependencies: { a: "^1" } },
      "node_modules/a": registryEntry("a", "1.0.0", { dependencies: { b: "^1" } }),
      "node_modules/b": registryEntry("b", "1.0.0", { hasInstallScript: true }),
    });

    const report = await analyze({ lockfile: text });
    assert.equal(report.packageCount, 2);
    assert.deepEqual(report.findings, [
      {
        ruleId: "DL001",
        ruleName: "install-script",
        severity: "low",
        package: { name: "b", version: "1.0.0" },
        message: "Runs a script when it is installed",
        evidence: { hasInstallScript: true },
        via: ["my-app", "a@1.0.0", "b@1.0.0"],
      },
    ]);
  });

  it("orders findings by severity, then rule, then package", async () => {
    const text = lockfileText({
      "node_modules/z-script": registryEntry("z-script", "1.0.0", { hasInstallScript: true }),
      "node_modules/a-script": registryEntry("a-script", "1.0.0", { hasInstallScript: true }),
      "node_modules/git-lib": { version: "1.0.0", resolved: "github:user/git-lib#abc" },
      "node_modules/no-hash": { version: "1.0.0", resolved: "https://registry.npmjs.org/no-hash/-/no-hash-1.0.0.tgz" },
    });

    const { findings } = await analyze({ lockfile: text });
    assert.deepEqual(
      findings.map((f) => `${f.severity} ${f.ruleId} ${f.package.name}`),
      ["high DL002 no-hash", "medium DL002 git-lib", "low DL001 a-script", "low DL001 z-script"],
    );
  });

  it("trusts only the registries it is given", async () => {
    const text = lockfileText({ "node_modules/a": registryEntry("a", "1.0.0") });
    const report = await analyze({ lockfile: text, registries: ["https://npm.internal.example/"] });
    assert.equal(report.findings[0]?.evidence["source"], "other-host");
  });

  it("moves accepted findings to the ignored list", async () => {
    const text = lockfileText({
      "node_modules/a": registryEntry("a", "1.0.0", { hasInstallScript: true }),
      "node_modules/b": registryEntry("b", "1.0.0", { hasInstallScript: true }),
    });
    const report = await analyze({
      lockfile: text,
      ignore: [{ rule: "DL001", package: "a", reason: "Reviewed its build script" }],
    });
    assert.deepEqual(
      report.findings.map((f) => f.package.name),
      ["b"],
    );
    assert.deepEqual(
      report.ignored.map((f) => `${f.ruleId} ${f.package.name}: ${f.ignoreReason}`),
      ["DL001 a: Reviewed its build script"],
    );
  });

  it("warns about ignore rules that match no package in the lockfile", async () => {
    const text = lockfileText({ "node_modules/native-addon": registryEntry("native-addon", "3.1.0") });
    const report = await analyze({
      lockfile: text,
      rules: [],
      ignore: [
        { rule: "DL002", package: "intenal-lib", reason: "typo in the name" },
        { rule: "DL001", package: "native-addon", version: "3.0.9", reason: "stale pin" },
        { rule: "DL001", package: "native-addon", version: "3.1.0", reason: "current pin" },
      ],
    });
    assert.deepEqual(withoutOfflineNotes(report.warnings), [
      "The ignore rule for DL002 intenal-lib matches no package in the lockfile; check the package name.",
      "The ignore rule for DL001 native-addon@3.0.9 matches no package in the lockfile; check the package name and version.",
    ]);
  });

  it("checks ignore rules against the whole lockfile when only changes are checked", async () => {
    // native-addon didn't change, but the rule still names a real package.
    const text = lockfileText({ "node_modules/native-addon": registryEntry("native-addon", "3.1.0") });
    const report = await analyze({
      lockfile: text,
      base: { lockfile: text },
      rules: [],
      ignore: [{ rule: "DL001", package: "native-addon", version: "3.1.0", reason: "reviewed" }],
    });
    assert.equal(report.changedCount, 0);
    assert.deepEqual(withoutOfflineNotes(report.warnings), []);
  });

  it("runs only the rules it is given", async () => {
    const flagsEverything: Rule = {
      id: "TEST",
      name: "flags-everything",
      needsRegistry: false,
      why: "",
      fix: "",
      check: () => ({ severity: "medium", message: "flagged", evidence: {} }),
    };
    const text = lockfileText({ "node_modules/a": registryEntry("a", "1.0.0", { hasInstallScript: true }) });

    const { findings } = await analyze({ lockfile: text, rules: [flagsEverything] });
    assert.deepEqual(
      findings.map((f) => f.ruleId),
      ["TEST"],
    );
  });

  describe("against a base", () => {
    const base = lockfileText({
      "node_modules/kept": registryEntry("kept", "1.0.0", { hasInstallScript: true }),
      "node_modules/bumped": registryEntry("bumped", "1.0.0"),
    });
    const head = lockfileText({
      "node_modules/kept": registryEntry("kept", "1.0.0", { hasInstallScript: true }),
      "node_modules/bumped": registryEntry("bumped", "1.1.0", { hasInstallScript: true }),
    });

    it("checks only new and changed packages", async () => {
      const report = await analyze({ lockfile: head, base: { lockfile: base } });
      assert.equal(report.packageCount, 2);
      assert.equal(report.changedCount, 1);
      // kept's install script was already there, so only bumped is reported.
      assert.deepEqual(
        report.findings.map((f) => `${f.ruleId} ${f.package.name}@${f.package.version}`),
        ["DL001 bumped@1.1.0"],
      );
    });

    it("fetches registry metadata only for changed packages", async () => {
      const { client, requests } = fakeRegistry([]);
      await analyze({ lockfile: head, base: { lockfile: base }, registry: client, now: NOW });
      assert.deepEqual(
        requests.map((r) => r.name),
        ["bumped"],
      );
    });

    it("treats every package as new when the base had no lockfile, and says so", async () => {
      const report = await analyze({ lockfile: head, base: { lockfile: undefined } });
      assert.equal(report.changedCount, 2);
      assert.match(report.warnings[0] ?? "", /base had no lockfile/);
    });

    it("says which lockfile is at fault when the base can't be read", async () => {
      await assert.rejects(analyze({ lockfile: head, base: { lockfile: "{ nope" } }), /The base lockfile can't be read/);
    });

    it("leaves changedCount out of a full scan", async () => {
      assert.equal((await analyze({ lockfile: head })).changedCount, undefined);
    });
  });

  describe("offline", () => {
    const needsRegistry: Rule = {
      id: "TEST",
      name: "needs-registry",
      needsRegistry: true,
      why: "",
      fix: "",
      check: () => undefined,
    };

    it("warns which rules that need the registry were skipped", async () => {
      const report = await analyze({ lockfile: lockfileText({}), rules: [needsRegistry] });
      assert.deepEqual(report.warnings, ["Offline: skipped TEST needs-registry.", "Offline: package tarballs weren't read, so install scripts come from the lockfile only."]);
    });

    it("says which checks were skipped and that tarballs weren't read", async () => {
      // DL001 and DL002 still run offline; DL001 just can't read the tarball or escalate.
      const report = await analyze({ lockfile: lockfileText({}) });
      assert.deepEqual(report.warnings, [
        "Offline: skipped DL007 hidden-install-script, DL008 manifest-mismatch, DL009 ambiguous-tarball.",
        "Offline: package tarballs weren't read, so install scripts come from the lockfile only.",
      ]);
      assert.equal(report.tarballsRead, undefined);
    });
  });

  describe("online", () => {
    const text = lockfileText({
      "node_modules/fresh-lib": registryEntry("fresh-lib", "2.0.0", { hasInstallScript: true }),
      "node_modules/git-lib": { version: "1.0.0", resolved: "github:user/git-lib#abc" },
      "node_modules/fresh-lib/node_modules/inner": { version: "1.0.0", inBundle: true },
    });
    const postinstall = { installScripts: { postinstall: "node setup.js" } };
    const freshLib = packumentOf("fresh-lib", [
      version("1.0.0", postinstall),
      version("2.0.0", { ...postinstall, publishedAt: hoursAgo(5) }),
    ]);

    it("passes each package's metadata to the rules", async () => {
      const { client } = fakeRegistry([freshLib]);
      const { findings, warnings } = await analyze({ lockfile: text, registry: client, now: NOW });
      // The metadata lets DL001 show the script and see that the version is fresh.
      assert.deepEqual(
        findings.filter((f) => f.ruleId === "DL001").map((f) => `${f.severity} ${f.package.name} ${f.message}`),
        ['high fresh-lib Runs postinstall "node setup.js"; this version was published 5 hours ago'],
      );
      assert.deepEqual(warnings, []);
    });

    it("fetches only registry packages, once per name", async () => {
      const { client, requests } = fakeRegistry([freshLib]);
      await analyze({ lockfile: text, registry: client, now: NOW });
      // Not git-lib (from git) and not inner (bundled inside fresh-lib).
      assert.deepEqual(requests, [{ name: "fresh-lib", registryUrl: "https://registry.npmjs.org/" }]);
    });

    it("fetches each package from the registry it was downloaded from", async () => {
      const mixed = lockfileText({
        "node_modules/public-lib": registryEntry("public-lib", "1.0.0"),
        "node_modules/@corp/internal": {
          version: "1.0.0",
          resolved: "https://npm.corp.example/repo/@corp/internal/-/internal-1.0.0.tgz",
          integrity: "sha512-AAAA",
        },
      });
      const { client, requests } = fakeRegistry([]);
      await analyze({
        lockfile: mixed,
        registries: ["https://registry.npmjs.org/", "https://npm.corp.example/repo/"],
        registry: client,
        now: NOW,
      });
      assert.deepEqual(
        requests.map((r) => `${r.name} ${r.registryUrl}`).sort(),
        ["@corp/internal https://npm.corp.example/repo/", "public-lib https://registry.npmjs.org/"],
      );
    });

    it("keeps going when metadata is missing, and says which packages were affected", async () => {
      const twoPackages = lockfileText({
        "node_modules/unreachable": registryEntry("unreachable", "1.0.0", { hasInstallScript: true }),
        "node_modules/unknown": registryEntry("unknown", "1.0.0"),
      });
      const { client } = fakeRegistry([], ["unreachable"]);
      const report = await analyze({ lockfile: twoPackages, registry: client, now: NOW });

      // The offline checks still ran.
      assert.deepEqual(
        report.findings.map((f) => `${f.ruleId} ${f.package.name}`),
        ["DL001 unreachable"],
      );
      // One warning per reason, each listing its packages.
      assert.deepEqual(report.warnings, [
        "Couldn't get registry metadata for 1 package, so the checks that need it were skipped " +
          "(the registry doesn't have it, or doesn't show it without a login, which deplens doesn't send): unknown.",
        "Couldn't get registry metadata for 1 package, so the checks that need it were skipped " +
          "(the registry couldn't be reached: fetch failed): unreachable.",
      ]);
    });

    describe("tarballs", () => {
      it("reads each registry package's tarball once, from the lockfile's address, and counts them", async () => {
        const registry = fakeRegistry([freshLib]);
        const report = await analyze({ lockfile: text, registry: registry.client, now: NOW });
        // Not git-lib (from git) and not inner (bundled inside fresh-lib).
        assert.deepEqual(registry.tarballRequests, ["https://registry.npmjs.org/fresh-lib/-/fresh-lib-2.0.0.tgz"]);
        assert.equal(report.tarballsRead, 1);
      });

      it("uses the registry's tarball address when the lockfile leaves it out", async () => {
        const noResolved = lockfileText({ "node_modules/some-lib": { version: "1.0.0", integrity: "sha512-AAAA" } });
        const tarballUrl = "https://registry.npmjs.org/some-lib/-/some-lib-1.0.0.tgz";
        const registry = fakeRegistry([packumentOf("some-lib", [version("1.0.0", { tarballUrl })])]);
        await analyze({ lockfile: noResolved, registry: registry.client, now: NOW });
        assert.deepEqual(registry.tarballRequests, [tarballUrl]);
      });

      it("reports tarballs it couldn't read, and checks the rest", async () => {
        const two = lockfileText({
          "node_modules/fresh-lib": registryEntry("fresh-lib", "2.0.0"),
          "node_modules/big-lib": registryEntry("big-lib", "1.0.0"),
        });
        const registry = fakeRegistry([freshLib, packumentOf("big-lib", [version("1.0.0")])], [], {
          "big-lib@1.0.0": { unreadable: "the tarball is larger than 50 MB" },
        });
        const report = await analyze({ lockfile: two, registry: registry.client, now: NOW });
        assert.equal(report.tarballsRead, 1);
        assert.deepEqual(report.warnings, [
          "Couldn't read the tarball of 1 package, so its install scripts weren't checked against the registry " +
            "(the tarball is larger than 50 MB): big-lib@1.0.0.",
        ]);
      });

      it("passes an ambiguous tarball to the rules, and counts it as read", async () => {
        const reasons = ["it contains 2 package.json files, and npm installs the last"];
        const registry = fakeRegistry([freshLib], [], { "fresh-lib@2.0.0": { ambiguous: reasons, bytesRead: 0 } });
        const report = await analyze({
          lockfile: lockfileText({ "node_modules/fresh-lib": registryEntry("fresh-lib", "2.0.0") }),
          registry: registry.client,
          now: NOW,
        });
        assert.equal(report.tarballsRead, 1);
        assert.deepEqual(report.warnings, []);
        assert.deepEqual(
          report.findings.map((f) => `${f.ruleId} ${f.severity} ${f.package.name}`),
          ["DL009 high fresh-lib"],
        );
      });

      it("groups packages that couldn't be read for the same reason into one warning", async () => {
        const many = Object.fromEntries(
          Array.from({ length: 7 }, (_, i) => [`node_modules/bin-${i}`, registryEntry(`bin-${i}`, "1.0.0")]),
        );
        const packuments = Array.from({ length: 7 }, (_, i) => packumentOf(`bin-${i}`, [version("1.0.0")]));
        const tooLarge = { unreadable: "the tarball is larger than 50 MB" };
        const tarballs = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`bin-${i}@1.0.0`, tooLarge]));
        const report = await analyze({
          lockfile: lockfileText(many),
          registry: fakeRegistry(packuments, [], tarballs).client,
          now: NOW,
        });
        assert.deepEqual(report.warnings, [
          "Couldn't read the tarballs of 7 packages, so their install scripts weren't checked against the registry " +
            "(the tarball is larger than 50 MB): bin-0@1.0.0, bin-1@1.0.0, bin-2@1.0.0, bin-3@1.0.0, " +
            "bin-4@1.0.0 and 2 more.",
        ]);
      });

      it("groups failed downloads by their cause, without each URL", async () => {
        const two = lockfileText({
          "node_modules/fresh-lib": registryEntry("fresh-lib", "2.0.0"),
          "node_modules/big-lib": registryEntry("big-lib", "1.0.0"),
        });
        const { client } = fakeRegistry([freshLib, packumentOf("big-lib", [version("1.0.0")])]);
        const failingDownloads: RegistryClient = {
          packument: client.packument,
          tarballManifest: async (url) => {
            throw new RegistryError("the registry answered HTTP 503", url);
          },
        };
        const report = await analyze({ lockfile: two, registry: failingDownloads, now: NOW });
        assert.deepEqual(report.warnings, [
          "Couldn't read the tarballs of 2 packages, so their install scripts weren't checked against the registry " +
            "(the registry answered HTTP 503): big-lib@1.0.0, fresh-lib@2.0.0.",
        ]);
      });

      it("doesn't request a tarball when the registry metadata is missing", async () => {
        const registry = fakeRegistry([], ["fresh-lib"]);
        await analyze({ lockfile: text, registry: registry.client, now: NOW });
        assert.deepEqual(registry.tarballRequests, []);
      });

      it("passes the tarball's package.json to the rules", async () => {
        // The lockfile records no install script, because the registry metadata shows none.
        const hidden = lockfileText({ "node_modules/helper-lib": registryEntry("helper-lib", "1.0.2") });
        const registry = fakeRegistry(
          [packumentOf("helper-lib", [version("1.0.1", { publishedAt: daysAgo(40) }), version("1.0.2")])],
          [],
          { "helper-lib@1.0.2": tarballWith("helper-lib", "1.0.2", { postinstall: "node dropper.js" }) },
        );
        const { findings } = await analyze({ lockfile: hidden, registry: registry.client, now: NOW });
        assert.deepEqual(
          findings.map((f) => `${f.ruleId} ${f.severity} ${f.message}`),
          [
            'DL001 high Runs postinstall "node dropper.js"; 1.0.1 didn\'t have one',
            'DL007 high The tarball runs postinstall "node dropper.js", which the registry doesn\'t show',
          ],
        );
      });
    });
  });
});
