import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { EXIT_ERROR, EXIT_FINDINGS, EXIT_OK, main, type Environment } from "../src/cli.ts";
import type { RegistryClient } from "../src/registry.ts";
import { daysAgo, fakeRegistry, hoursAgo, NOW, packumentOf, tarballWith, version } from "./helpers.ts";
import { tempRepo, type TempRepo } from "./temp-repo.ts";

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

/**
 * The risky-app fixture contains one finding at each severity:
 *   high    old-mirror-lib  downloaded over http
 *   medium  forked-lib      installed from git
 *   low     native-addon    install script
 */
const RISKY = fixture("risky-app");
const CLEAN = fixture("clean-app");
/** One package with an install script, which is a low finding. */
const SCRIPT_ONLY = fixture("script-only-app");

/**
 * Registry metadata for the registry packages in the fixtures. Everything is
 * old and unremarkable, so the registry rules stay quiet unless a test says
 * otherwise.
 */
const postinstall = { postinstall: "node build.js" };
const quietRegistry = fakeRegistry([
  packumentOf("some-lib", [version("1.0.0", { publishedAt: daysAgo(90) }), version("2.0.0")]),
  packumentOf("native-addon", [
    version("3.0.0", { publishedAt: daysAgo(90), installScripts: postinstall }),
    version("3.1.0", { installScripts: postinstall }),
  ]),
]).client;

/** Runs the CLI against a fake registry and a fixed clock, capturing its output. */
async function run(argv: string[], registry: RegistryClient = quietRegistry) {
  let stdout = "";
  let stderr = "";
  let registryCreated = false;
  const env: Environment = {
    createRegistry: () => {
      registryCreated = true;
      return registry;
    },
    now: () => NOW,
  };
  const code = await main(argv, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) }, env);
  return { code, stdout, stderr, registryCreated };
}

describe("deplens scan", () => {
  it("exits 0 when nothing is found", async () => {
    const { code, stdout } = await run(["scan", CLEAN]);
    assert.equal(code, EXIT_OK);
    // A quiet report still says what it checked.
    assert.equal(
      stdout,
      "deplens: no findings in 1 package\n\n" +
        "note  The tarball of 1 package was checked against its registry metadata\n" +
        "      (install scripts, dependencies, executables).\n",
    );
  });

  it("reports every finding with its dependency path", async () => {
    const { stdout } = await run(["scan", RISKY]);
    assert.match(stdout, /^deplens: 3 findings in 4 packages \(1 high, 1 medium, 1 low\)$/m);
    assert.match(stdout, /via risky-app > some-lib@2\.0\.0 > old-mirror-lib@0\.9\.0/);
    assert.match(stdout, /Runs postinstall "node build\.js"/);
  });

  describe("--fail-on", () => {
    it("defaults to high", async () => {
      assert.equal((await run(["scan", RISKY])).code, EXIT_FINDINGS);
    });

    it("exits 0 when every finding is below the threshold", async () => {
      // An old install script, present in earlier versions too, is low.
      const { code, stdout } = await run(["scan", SCRIPT_ONLY]);
      assert.match(stdout, /1 finding/);
      assert.equal(code, EXIT_OK);
    });

    it("exits 1 when a finding reaches a lower threshold", async () => {
      assert.equal((await run(["scan", SCRIPT_ONLY, "--fail-on", "low"])).code, EXIT_FINDINGS);
    });

    it("rejects an unknown severity", async () => {
      const { code, stderr } = await run(["scan", RISKY, "--fail-on", "critical"]);
      assert.equal(code, EXIT_ERROR);
      assert.match(stderr, /--fail-on must be one of low, medium, high/);
    });
  });

  it("uses registry metadata: an install script on a fresh version fails the default threshold", async () => {
    const fresh = fakeRegistry([
      packumentOf("native-addon", [
        version("3.0.0", { publishedAt: daysAgo(90), installScripts: postinstall }),
        version("3.1.0", { publishedAt: hoursAgo(2), installScripts: postinstall }),
      ]),
    ]).client;
    const { code, stdout } = await run(["scan", SCRIPT_ONLY], fresh);
    assert.match(stdout, /HIGH {4}native-addon@3\.1\.0/);
    // The message wraps, so allow a line break inside it.
    assert.match(stdout, /this version was published 2 hours\s+ago/);
    assert.equal(code, EXIT_FINDINGS);
  });

  it("with --offline, doesn't contact the registry and still runs the offline checks", async () => {
    const { stdout, registryCreated } = await run(["scan", SCRIPT_ONLY, "--offline", "--fail-on", "low"]);
    assert.equal(registryCreated, false);
    // Without metadata DL001 can't show the script or escalate, so it's low.
    assert.match(stdout, /LOW {5}native-addon@3\.1\.0\n {10}Runs a script when it is installed/);
  });

  describe("--base", () => {
    let repo: TempRepo;
    const lockfileOf = (name: string) => readFileSync(join(fixture(name), "package-lock.json"), "utf8");

    // Base commit: the clean app (some-lib only). Head: the script-only app's
    // lockfile, which swaps some-lib for native-addon, committed on top.
    before(() => {
      repo = tempRepo();
      repo.write("package-lock.json", lockfileOf("clean-app"));
      repo.commit("base");
      repo.write("package-lock.json", lockfileOf("script-only-app"));
      repo.commit("head");
    });
    after(() => repo.remove());

    it("checks only packages changed since the ref", async () => {
      const { code, stdout } = await run(["scan", repo.dir, "--base", "HEAD~1", "--fail-on", "low"]);
      assert.match(stdout, /^deplens: 1 finding in 1 changed package of 1 \(1 low\)$/m);
      assert.match(stdout, /native-addon@3\.1\.0/);
      assert.equal(code, EXIT_FINDINGS);
    });

    it("finds nothing to check against the current commit", async () => {
      const { code, stdout } = await run(["scan", repo.dir, "--base", "HEAD", "--fail-on", "low"]);
      assert.equal(stdout, "deplens: no packages changed since the base (1 in total)\n");
      assert.equal(code, EXIT_OK);
    });

    it("explains a ref that doesn't exist", async () => {
      const { code, stderr } = await run(["scan", repo.dir, "--base", "origin/main"]);
      assert.equal(code, EXIT_ERROR);
      assert.match(stderr, /"origin\/main" isn't a commit in this repository/);
    });
  });

  it("reads install-script approvals from the project's package.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deplens-approvals-"));
    try {
      copyFileSync(join(SCRIPT_ONLY, "package-lock.json"), join(dir, "package-lock.json"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "my-app", allowScripts: { "native-addon@3.1.0": true } }));
      // The registry shows native-addon's usual script; its tarball runs another.
      const registry = fakeRegistry(
        [packumentOf("native-addon", [version("3.0.0", { installScripts: postinstall }), version("3.1.0", { installScripts: postinstall })])],
        [],
        { "native-addon@3.1.0": tarballWith("native-addon", "3.1.0", { postinstall: "node setup.js" }) },
      ).client;
      const { code, stdout } = await run(["scan", dir], registry);
      assert.match(stdout, /DL007 hidden-install-script/);
      assert.match(stdout, /Approved in allowScripts, but the tarball runs postinstall/);
      assert.equal(code, EXIT_FINDINGS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe(".deplens.json", () => {
    it("accepts the listed findings: they're shown with reasons but don't fail the run", async () => {
      // ignoring-app is risky-app plus a .deplens.json accepting both DL002 findings.
      const { code, stdout } = await run(["scan", fixture("ignoring-app")]);
      assert.match(stdout, /^deplens: 1 finding in 4 packages \(1 low\)$/m);
      assert.match(stdout, /^ignored {2}DL002 old-mirror-lib@0\.9\.0: Served by our internal mirror/m);
      assert.match(stdout, /^ignored {2}DL002 forked-lib@1\.4\.0: Our fork, pinned to a reviewed commit$/m);
      assert.equal(code, EXIT_OK);
    });

    it("stops with a clear error when the file is invalid", async () => {
      const dir = mkdtempSync(join(tmpdir(), "deplens-config-"));
      try {
        copyFileSync(join(CLEAN, "package-lock.json"), join(dir, "package-lock.json"));
        writeFileSync(join(dir, ".deplens.json"), JSON.stringify({ ignore: [{ rule: "DL002", package: "a" }] }));
        const { code, stderr } = await run(["scan", dir]);
        assert.equal(code, EXIT_ERROR);
        assert.match(stderr, /ignore\[0\]\.reason in \.deplens\.json must be a non-empty string/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("--markdown-file", () => {
    it("writes the report as Markdown, alongside the normal output", async () => {
      const dir = mkdtempSync(join(tmpdir(), "deplens-markdown-"));
      try {
        const path = join(dir, "summary.md");
        const { code, stdout } = await run(["scan", RISKY, "--markdown-file", path]);
        assert.match(stdout, /^deplens: 3 findings/);
        assert.match(readFileSync(path, "utf8"), /^### deplens\n\n3 findings in 4 packages \(1 high, 1 medium, 1 low\)\n/);
        // Writing the file doesn't change the exit code.
        assert.equal(code, EXIT_FINDINGS);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("stops with a clear error when the file can't be written", async () => {
      const { code, stderr } = await run(["scan", CLEAN, "--markdown-file", fixture("no-such-folder/summary.md")]);
      assert.equal(code, EXIT_ERROR);
      assert.match(stderr, /Couldn't write the Markdown report to/);
    });
  });

  it("prints JSON with --json", async () => {
    const output = JSON.parse((await run(["scan", RISKY, "--json"])).stdout);
    assert.deepEqual(output.summary, { low: 1, medium: 1, high: 1 });
  });

  it("rejects an invalid --registry", async () => {
    const { code, stderr } = await run(["scan", RISKY, "--registry", "not a url"]);
    assert.equal(code, EXIT_ERROR);
    assert.match(stderr, /isn't a valid URL/);
  });

  it("explains a missing lockfile", async () => {
    const { code, stderr } = await run(["scan", fixture("does-not-exist")]);
    assert.equal(code, EXIT_ERROR);
    assert.match(stderr, /No package-lock\.json/);
  });
});

describe("deplens", () => {
  it("prints usage on --help", async () => {
    const { code, stdout } = await run(["--help"]);
    assert.equal(code, EXIT_OK);
    assert.match(stdout, /^Usage: deplens scan/);
  });

  it("prints its version", async () => {
    assert.match((await run(["--version"])).stdout, /^\d+\.\d+\.\d+\n$/);
  });

  it("rejects a missing or unknown command, and unknown options", async () => {
    for (const argv of [[], ["audit"], ["scan", "--nope"], ["scan", "a", "b"]]) {
      const { code, stderr } = await run(argv);
      assert.equal(code, EXIT_ERROR, `argv: ${argv.join(" ")}`);
      assert.match(stderr, /Usage:/);
    }
  });
});
