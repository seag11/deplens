import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseApprovals } from "../src/approvals.ts";

const withAllowScripts = (allowScripts: unknown) => JSON.stringify({ name: "my-app", allowScripts });

describe("parseApprovals", () => {
  it("approves a version pinned by name@version, and only that version", () => {
    const approvals = parseApprovals(withAllowScripts({ "esbuild@0.28.2": true }))!;
    assert.equal(approvals.isApproved("esbuild", "0.28.2"), true);
    assert.equal(approvals.isApproved("esbuild", "0.28.3"), false);
  });

  it("approves every version for a name-only entry", () => {
    const approvals = parseApprovals(withAllowScripts({ "native-addon": true }))!;
    assert.equal(approvals.isApproved("native-addon", "1.0.0"), true);
    assert.equal(approvals.isApproved("native-addon", "9.9.9"), true);
  });

  it("handles scoped names", () => {
    const approvals = parseApprovals(withAllowScripts({ "@scope/pkg@1.0.0": true, "@scope/other": true }))!;
    assert.equal(approvals.isApproved("@scope/pkg", "1.0.0"), true);
    assert.equal(approvals.isApproved("@scope/other", "2.0.0"), true);
    assert.equal(approvals.isApproved("@scope/pkg", "1.0.1"), false);
  });

  it("lets a denial win over an approval", () => {
    const approvals = parseApprovals(withAllowScripts({ "some-lib": true, "some-lib@1.0.0": false }))!;
    assert.equal(approvals.isApproved("some-lib", "1.0.0"), false);
    assert.equal(approvals.isApproved("some-lib", "1.0.1"), true);
  });

  it("doesn't approve packages it doesn't list, or entries that aren't true or false", () => {
    const approvals = parseApprovals(withAllowScripts({ "some-lib": "yes" }))!;
    assert.equal(approvals.isApproved("some-lib", "1.0.0"), false);
    assert.equal(approvals.isApproved("other-lib", "1.0.0"), false);
  });

  it("returns undefined when the project doesn't use allowScripts", () => {
    assert.equal(parseApprovals(undefined), undefined);
    assert.equal(parseApprovals(JSON.stringify({ name: "my-app" })), undefined);
    assert.equal(parseApprovals("{ not json"), undefined);
    assert.equal(parseApprovals(withAllowScripts(["esbuild"])), undefined);
  });
});
