import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ambiguousTarball } from "../../src/rules/ambiguous-tarball.ts";
import type { RuleContext } from "../../src/types.ts";
import { defaultContext, pkg } from "../helpers.ts";

const TWO_COPIES = "it contains 2 package.json files, and npm installs the last";

function check(reasons: readonly string[] | undefined, extra: Partial<RuleContext> = {}) {
  return ambiguousTarball.check(pkg(), { ...defaultContext, tarballAmbiguity: reasons, ...extra });
}

describe("DL009 ambiguous-tarball", () => {
  it("flags a tarball whose package.json tools can read differently, as high", () => {
    const match = check([TWO_COPIES, "a header has a bad checksum"]);
    assert.equal(match?.severity, "high");
    assert.equal(
      match?.message,
      "Its tarball can show tools a different package.json from the one npm installs: " +
        `${TWO_COPIES}; a header has a bad checksum`,
    );
    assert.deepEqual(match?.evidence, {
      reasons: `${TWO_COPIES}; a header has a bad checksum`,
      approved: "allowScripts not used",
    });
  });

  it("leads with the approval when the project approves the package's scripts", () => {
    const match = check([TWO_COPIES], { approved: true });
    assert.equal(
      match?.message,
      `Approved in allowScripts, but its tarball can show tools a different package.json from the one npm installs: ${TWO_COPIES}`,
    );
    assert.equal(match?.evidence["approved"], true);
  });

  it("stays quiet for a tarball that was read normally, or not read", () => {
    assert.equal(check(undefined), undefined);
    assert.equal(check([]), undefined);
  });
});
