/**
 * DL007 hidden-install-script: the version's tarball declares different
 * install scripts from its registry metadata.
 *
 * `npm install` resolves a version from its registry metadata and runs the
 * registry's script; `npm ci`, which CI uses, installs from the lockfile and
 * runs the script in the tarball. When the two differ, reviewers, approval
 * prompts and every tool that reads the registry see one script, and CI runs
 * another. A legitimate package has no reason to publish that way.
 *
 * Always `high`. When the project approves the package's scripts in npm 12's
 * `allowScripts`, the message leads with that: the approval was given for
 * what the registry showed. When it doesn't, npm 12 won't run the script
 * without an approval, but npm 10 and 11 will, and the disguise is a strong
 * sign of intent either way.
 */

import { compareInstallScripts, type ScriptDifference } from "../compare.ts";
import { describeInstallScripts } from "../manifest.ts";
import { findVersion } from "../packument.ts";
import type { Match, Rule } from "../types.ts";

export const hiddenInstallScript: Rule = {
  id: "DL007",
  name: "hidden-install-script",
  needsRegistry: true,

  why:
    "This version's registry metadata shows different install scripts from the " +
    "ones in its tarball. npm install runs the registry's script, but npm ci, " +
    "which CI uses, runs the tarball's. Reviewers, install-script approvals and " +
    "tools that read the registry all see the registry's version, so a script " +
    "that only the tarball declares runs without anyone having seen it. A " +
    "legitimate package has no reason to publish this way.",

  fix:
    "Don't merge or approve this version. Stay on the previous version, and " +
    "read the tarball's script before trusting the package again. If the " +
    "package is approved in allowScripts, remove the approval until you have.",

  check(pkg, ctx): Match | undefined {
    const info = ctx.packument && findVersion(ctx.packument, pkg.version);
    if (info === undefined || ctx.tarballManifest === undefined) return undefined;

    const differences = compareInstallScripts(info, ctx.tarballManifest);
    if (differences.length === 0) return undefined;

    const detail = differences.map(describe).join("; ");
    const message = ctx.approved === true ? `Approved in allowScripts, but ${detail}` : capitalize(detail);
    return {
      severity: "high",
      message,
      evidence: {
        tarballScripts: describeInstallScripts(ctx.tarballManifest.installScripts) || "(none)",
        registryScripts: describeInstallScripts(info.installScripts) || "(none)",
        approved: ctx.approved === undefined ? "allowScripts not used" : ctx.approved,
      },
    };
  },
};

function describe({ script, registry, tarball }: ScriptDifference): string {
  if (registry === undefined) return `the tarball runs ${script} "${tarball}", which the registry doesn't show`;
  if (tarball === undefined) return `the registry shows ${script} "${registry}", which the tarball doesn't have`;
  return `the tarball runs ${script} "${tarball}" where the registry shows "${registry}"`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
