/**
 * DL009 ambiguous-tarball: the version's tarball is built in a way that can
 * make tools disagree about which package.json it holds.
 *
 * npm unpacks every entry of a tarball in order, so when two entries unpack
 * to package.json, the last one is installed. A tool that reads only the
 * first, or reads the archive by slightly different rules, checks a decoy
 * while npm installs another file, with other install scripts. npm's own
 * publish command writes one plain `package/package.json` and none of the
 * structures this rule looks for, so a tarball that has them was built by
 * hand.
 *
 * Always `high`: deplens can't vouch for what this tarball installs, and the
 * construction only makes sense as a way to show reviewers one file and
 * install another.
 */

import type { Match, Rule } from "../types.ts";

export const ambiguousTarball: Rule = {
  id: "DL009",
  name: "ambiguous-tarball",
  needsRegistry: true,

  why:
    "This version's tarball is built in a way npm's publish command never " +
    "produces, such as holding two package.json files. npm unpacks every file " +
    "in the tarball and installs the last package.json, while tools that read " +
    "the tarball differently can see an earlier one. Reviewers, install-script " +
    "approvals and security tools can then check one package.json while npm " +
    "installs another, with other install scripts.",

  fix:
    "Don't merge or approve this version. Stay on the previous version, and " +
    "unpack the tarball by hand to see every package.json in it before " +
    "trusting the package again. If the package is approved in allowScripts, " +
    "remove the approval until you have.",

  check(_pkg, ctx): Match | undefined {
    const reasons = ctx.tarballAmbiguity;
    if (reasons === undefined || reasons.length === 0) return undefined;

    const detail = `its tarball can show tools a different package.json from the one npm installs: ${reasons.join("; ")}`;
    return {
      severity: "high",
      message: ctx.approved === true ? `Approved in allowScripts, but ${detail}` : capitalize(detail),
      evidence: {
        reasons: reasons.join("; "),
        approved: ctx.approved === undefined ? "allowScripts not used" : ctx.approved,
      },
    };
  },
};

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
