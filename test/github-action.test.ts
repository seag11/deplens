/**
 * Tests for the GitHub Action's script (integrations/github/run.sh), run
 * here with bash and the same DEPLENS_* environment variables action.yml
 * sets. The Action itself is exercised on GitHub by the CI workflow.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { tempRepo, type TempRepo } from "./temp-repo.ts";

const SCRIPT = fileURLToPath(new URL("../integrations/github/run.sh", import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

/** Runs the Action's script offline, with a job summary file, and captures the result. */
function runAction(env: Record<string, string>, path = process.env["PATH"] ?? "") {
  const scratch = mkdtempSync(join(tmpdir(), "deplens-action-"));
  try {
    const summary = join(scratch, "summary.md");
    const result = spawnSync("bash", [SCRIPT], {
      encoding: "utf8",
      env: { PATH: path, HOME: scratch, GITHUB_STEP_SUMMARY: summary, DEPLENS_OFFLINE: "true", ...env },
    });
    let summaryText = "";
    try {
      summaryText = readFileSync(summary, "utf8");
    } catch {
      // No summary was written.
    }
    return { code: result.status, stdout: result.stdout, stderr: result.stderr, summary: summaryText };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The lines of the output that GitHub would read as workflow commands. */
const commandLines = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("::"));

describe("GitHub Action script", () => {
  it("passes a clean project, wrapping the output in a stop-commands block", () => {
    const { code, stdout, summary } = runAction({ DEPLENS_DIR: fixture("clean-app") });
    assert.equal(code, 0);

    const [stop, resume, ...rest] = commandLines(stdout);
    const token = stop?.match(/^::stop-commands::([0-9a-f-]{36})$/)?.[1];
    assert.ok(token, `expected a stop-commands line, got ${stop}`);
    assert.equal(resume, `::${token}::`);
    assert.deepEqual(rest, []);

    assert.match(summary, /^### deplens\n\nNo findings in 1 package/);
  });

  it("fails on findings at the default threshold, medium, with a fixed-text annotation after the block", () => {
    const { code, stdout } = runAction({ DEPLENS_DIR: fixture("risky-app") });
    assert.equal(code, 1);
    const lines = commandLines(stdout);
    assert.equal(lines.length, 3);
    assert.match(lines[2]!, /^::error::deplens found npm supply chain risks at or above the fail-on threshold/);
  });

  it("uses a different token each run", () => {
    const first = commandLines(runAction({ DEPLENS_DIR: fixture("clean-app") }).stdout)[0];
    const second = commandLines(runAction({ DEPLENS_DIR: fixture("clean-app") }).stdout)[0];
    assert.notEqual(first, second);
  });

  it("passes fail-on through", () => {
    // script-only-app has one low finding: below medium, at low.
    assert.equal(runAction({ DEPLENS_DIR: fixture("script-only-app") }).code, 0);
    assert.equal(runAction({ DEPLENS_DIR: fixture("script-only-app"), DEPLENS_FAIL_ON: "low" }).code, 1);
  });

  it("passes registries through, one per line", () => {
    const dir = mkdtempSync(join(tmpdir(), "deplens-action-registry-"));
    try {
      writeFileSync(
        join(dir, "package-lock.json"),
        JSON.stringify({
          name: "corp-app",
          lockfileVersion: 3,
          packages: {
            "": { name: "corp-app" },
            "node_modules/internal": {
              version: "1.0.0",
              resolved: "https://npm.corp.example/internal/-/internal-1.0.0.tgz",
              integrity: "sha512-AAAA",
            },
          },
        }),
      );
      // Unknown host: a high finding.
      assert.equal(runAction({ DEPLENS_DIR: dir }).code, 1);
      // Listed, with surrounding blank lines and spaces as YAML can leave them.
      const registries = "\n  https://registry.npmjs.org/\n  https://npm.corp.example/  \n";
      assert.equal(runAction({ DEPLENS_DIR: dir, DEPLENS_REGISTRIES: registries }).code, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("with a base commit", () => {
    let repo: TempRepo;
    before(() => {
      repo = tempRepo();
      copyFileSync(join(fixture("clean-app"), "package-lock.json"), join(repo.dir, "package-lock.json"));
      repo.commit("base");
      copyFileSync(join(fixture("script-only-app"), "package-lock.json"), join(repo.dir, "package-lock.json"));
      repo.commit("head");
    });
    after(() => repo.remove());

    it("checks only what changed since it", () => {
      const { code, stdout } = runAction({ DEPLENS_DIR: repo.dir, DEPLENS_BASE: "HEAD~1", DEPLENS_FAIL_ON: "low" });
      assert.match(stdout, /1 finding in 1 changed package of 1/);
      assert.equal(code, 1);
    });
  });

  it("stops with exit code 2 and a clear annotation when Node.js is too old", () => {
    // A fake `node` that fails, as a Node without type stripping would.
    const bin = mkdtempSync(join(tmpdir(), "deplens-old-node-"));
    try {
      writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 1\n");
      chmodSync(join(bin, "node"), 0o755);
      const { code, stdout } = runAction({ DEPLENS_DIR: fixture("clean-app") }, `${bin}:/usr/bin:/bin`);
      assert.equal(code, 2);
      assert.match(stdout, /^::error::deplens needs Node\.js 22\.18 or later/m);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
