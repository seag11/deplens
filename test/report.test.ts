import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatJson } from "../src/report/json.ts";
import { formatText } from "../src/report/text.ts";
import { installScript } from "../src/rules/install-script.ts";
import type { Finding, Report } from "../src/types.ts";

const scriptFinding: Finding = {
  ruleId: "DL001",
  ruleName: "install-script",
  severity: "low",
  package: { name: "native-addon", version: "3.1.0" },
  message: "Runs a script when it is installed",
  evidence: { hasInstallScript: true },
  via: ["my-app", "some-lib@2.0.0", "native-addon@3.1.0"],
};

const gitFinding: Finding = {
  ruleId: "DL002",
  ruleName: "unusual-source",
  severity: "medium",
  package: { name: "forked-lib", version: "1.4.0" },
  message: "Installed from a git repository: github:someone/forked-lib#4f2c1e9",
  evidence: { source: "git", resolved: "github:someone/forked-lib#4f2c1e9", integrity: "missing" },
  via: ["my-app", "forked-lib@1.4.0"],
};

const report: Report = { packageCount: 1204, findings: [gitFinding, scriptFinding], ignored: [], warnings: [] };

describe("formatText", () => {
  it("says so when there are no findings", () => {
    assert.equal(formatText({ packageCount: 1, findings: [], ignored: [], warnings: [] }), "deplens: no findings in 1 package\n");
  });

  it("summarises counts by severity, most severe first", () => {
    const firstLine = formatText(report).split("\n")[0];
    assert.equal(firstLine, "deplens: 2 findings in 1,204 packages (1 medium, 1 low)");
  });

  it("prints each rule's explanation once, followed by its findings", () => {
    const text = formatText({ packageCount: 2, findings: [scriptFinding, { ...scriptFinding, package: { name: "other", version: "1.0.0" } }], ignored: [], warnings: [] });
    assert.equal(text.match(/^ {2}why {2}/gm)?.length, 1);
    assert.match(text, /^ {2}LOW {5}native-addon@3\.1\.0$/m);
    assert.match(text, /^ {10}via my-app > some-lib@2\.0\.0 > native-addon@3\.1\.0$/m);
    assert.match(text, /^ {2}LOW {5}other@1\.0\.0$/m);
  });

  it("orders rule groups by their most severe finding", () => {
    const text = formatText(report);
    assert.ok(text.indexOf("DL002 unusual-source") < text.indexOf("DL001 install-script"));
  });

  it("wraps prose to 80 columns", () => {
    for (const line of formatText(report).split("\n")) {
      // A single word longer than the line, such as a URL, can't be wrapped.
      const isOneWord = !line.trim().includes(" ");
      assert.ok(line.length <= 80 || isOneWord, `line too long: ${line}`);
    }
  });

  it("says how many packages changed when comparing against a base", () => {
    const firstLine = (changedCount: number, findings: Finding[] = []) =>
      formatText({ packageCount: 1204, changedCount, findings, ignored: [], warnings: [] }).split("\n")[0];
    assert.equal(firstLine(14, [gitFinding]), "deplens: 1 finding in 14 changed packages of 1,204 (1 medium)");
    assert.equal(firstLine(1), "deplens: no findings in 1 changed package of 1,204");
    assert.equal(firstLine(0), "deplens: no packages changed since the base (1,204 in total)");
  });

  it("ends with warnings, so a quiet report isn't mistaken for a complete one", () => {
    const text = formatText({ packageCount: 1, findings: [], ignored: [], warnings: ["Couldn't get registry metadata for 1 package (some-lib); registry checks were skipped for them."] });
    assert.equal(text, "deplens: no findings in 1 package\n\n" +
        "note  Couldn't get registry metadata for 1 package (some-lib); registry checks\n" +
        "      were skipped for them.\n");
  });

  it("says how many tarballs were read, before any warnings, so a quiet report shows what it checked", () => {
    const text = formatText({ packageCount: 14, findings: [], ignored: [], tarballsRead: 14, warnings: ["A warning."] });
    assert.equal(
      text,
      "deplens: no findings in 14 packages\n\n" +
        "note  The tarballs of 14 packages were checked against their registry metadata\n" +
        "      (install scripts, dependencies, executables).\n" +
        "note  A warning.\n",
    );
    // Nothing to say when no tarball was read.
    assert.doesNotMatch(formatText({ ...report, tarballsRead: 0 }), /tarballs of/);
  });

  it("lists ignored findings with their reasons, without counting them", () => {
    const text = formatText({
      packageCount: 1,
      findings: [],
      ignored: [{ ...gitFinding, ignoreReason: "Our fork, pinned to a reviewed commit" }],
      warnings: [],
    });
    assert.equal(
      text,
      "deplens: no findings in 1 package\n\n" +
        "ignored  DL002 forked-lib@1.4.0: Our fork, pinned to a reviewed commit\n",
    );
  });
});

describe("formatJson", () => {
  it("includes counts, findings, each rule's explanation and warnings", () => {
    const output = JSON.parse(formatJson({ ...report, ignored: [], warnings: ["a warning"] }));
    assert.equal(output.schemaVersion, 1);
    assert.equal(output.packageCount, 1204);
    assert.deepEqual(output.summary, { low: 1, medium: 1, high: 0 });
    assert.deepEqual(output.findings[1], { ...scriptFinding, why: installScript.why, fix: installScript.fix });
    assert.deepEqual(output.warnings, ["a warning"]);
    // A full scan has no changedCount.
    assert.equal("changedCount" in output, false);
  });

  it("includes changedCount when comparing against a base", () => {
    assert.equal(JSON.parse(formatJson({ ...report, changedCount: 3 })).changedCount, 3);
  });

  it("includes how many tarballs were read, when online", () => {
    assert.equal(JSON.parse(formatJson({ ...report, tarballsRead: 5 })).tarballsRead, 5);
    assert.equal("tarballsRead" in JSON.parse(formatJson(report)), false);
  });

  it("includes ignored findings with their reasons", () => {
    const ignored = [{ ...gitFinding, ignoreReason: "Our fork" }];
    assert.deepEqual(JSON.parse(formatJson({ ...report, ignored })).ignored, ignored);
  });
});
