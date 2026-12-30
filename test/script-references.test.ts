import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { scriptReferences, scriptsRunByInstallHooks } from "../src/script-references.ts";

describe("scriptReferences", () => {
  const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
    // npm run and its aliases
    ["npm run setup", ["setup"]],
    ["npm run-script setup", ["setup"]],
    ["npm rum setup", ["setup"]],
    ["npm urn setup", ["setup"]],
    ["npm run setup:native", ["setup:native"]],
    // options, before or after the command, with or without values
    ["npm --silent run setup", ["setup"]],
    ["npm run -s --if-present setup", ["setup"]],
    ["npm run --prefix ./lib setup", ["setup"]],
    ["npm run --script-shell=bash setup", ["setup"]],
    ["npm run setup -- --verbose build", ["setup"]],
    // npm's shortcuts for scripts
    ["npm test", ["test"]],
    ["npm t", ["test"]],
    ["npm start", ["start"]],
    ["npm restart", ["restart", "stop", "start"]],
    // npm commands that aren't scripts
    ["npm install", []],
    ["npm exec setup", []],
    ["npx setup", []],
    ["npm run", []],
    // Yarn and pnpm, which run a script for any name that isn't one of their commands
    ["yarn build", ["build"]],
    ["yarn run build", ["build"]],
    ["yarn --cwd lib build", ["build"]],
    ["yarn install", []],
    ["yarn", []],
    ["pnpm build", ["build"]],
    ["pnpm run setup", ["setup"]],
    ["pnpm setup", []],
    // where a command starts
    ["node a.js && npm run b || npm run c; npm run d | tee log & npm run e", ["b", "c", "d", "e"]],
    ["node a.js\nnpm run b", ["b"]],
    ["(npm run a) && echo $(npm run b) `npm run c`", ["a", "b", "c"]],
    ["npm run build > build.log 2>&1", ["build"]],
    // quotes, shells and wrappers
    ['npm run "setup"', ["setup"]],
    ["npm run 'my script'", ["my script"]],
    ["sh -c 'npm run setup'", ["setup"]],
    ['bash -c "cd lib && npm run \\"build\\""', ["build"]],
    ["NODE_ENV=production npm run build", ["build"]],
    ["cross-env NODE_ENV=production A=1 npm run build", ["build"]],
    ["env A=1 yarn build", ["build"]],
    ["/usr/local/bin/npm run build", ["build"]],
    ["npm.cmd run build", ["build"]],
    // mentions that don't start a script
    ["echo npm run setup", []],
    ['echo "run npm run setup"', []],
    ["node -e \"require('child_process').execSync('npm run setup')\"", []],
    ["node-gyp rebuild", []],
  ];

  for (const [commandLine, expected] of cases) {
    it(`${JSON.stringify(commandLine)} → ${JSON.stringify(expected)}`, () => {
      assert.deepEqual(scriptReferences(commandLine), expected);
    });
  }
});

describe("scriptsRunByInstallHooks", () => {
  it("follows an install hook to the script it runs, with that script's pre and post hooks", () => {
    const scripts = {
      postinstall: "npm run setup",
      presetup: "node check.js",
      setup: "node setup.js",
      postsetup: "node done.js",
      test: "node test.js",
    };
    assert.deepEqual(scriptsRunByInstallHooks(scripts), [
      { name: "presetup", hook: "postinstall" },
      { name: "setup", hook: "postinstall" },
      { name: "postsetup", hook: "postinstall" },
    ]);
  });

  it("follows scripts that run other scripts, in the order it finds them", () => {
    const scripts = { install: "npm run build", build: "npm run compile && npm run copy", compile: "tsc", copy: "cp a b" };
    assert.deepEqual(
      scriptsRunByInstallHooks(scripts).map((script) => script.name),
      ["build", "compile", "copy"],
    );
  });

  it("names the first hook, in npm's order, that reaches a script", () => {
    const scripts = { postinstall: "npm run shared && npm run late", preinstall: "npm run shared", shared: "x", late: "y" };
    assert.deepEqual(scriptsRunByInstallHooks(scripts), [
      { name: "shared", hook: "preinstall" },
      { name: "late", hook: "postinstall" },
    ]);
  });

  it("stops at cycles", () => {
    const scripts = { postinstall: "npm run a", a: "npm run b", b: "npm run a" };
    assert.deepEqual(scriptsRunByInstallHooks(scripts).map((script) => script.name), ["a", "b"]);
  });

  it("doesn't list the install hooks themselves, which are compared directly", () => {
    const scripts = { preinstall: "npm run postinstall", postinstall: "node x.js" };
    assert.deepEqual(scriptsRunByInstallHooks(scripts), []);
  });

  it("lists only scripts the package defines", () => {
    assert.deepEqual(scriptsRunByInstallHooks({ postinstall: "npm run missing" }), []);
    // A name that exists on every object, but isn't a script.
    assert.deepEqual(scriptsRunByInstallHooks({ postinstall: "npm run constructor && npm run toString" }), []);
  });

  it("finds nothing without install hooks, however the other scripts refer to each other", () => {
    assert.deepEqual(scriptsRunByInstallHooks({ build: "npm run compile", compile: "tsc" }), []);
  });
});
