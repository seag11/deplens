/**
 * DL008 manifest-mismatch: the version's tarball declares a name, version,
 * dependency or executable that its registry metadata doesn't show.
 *
 * Every client installs dependencies from the registry's list, so a
 * dependency hidden in the tarball isn't installed today; but publishing a
 * package whose own description disagrees with its contents is deception,
 * whatever it achieves. Hidden executables matter more directly: they're
 * linked into `node_modules/.bin`, where they can shadow a command.
 *
 * `medium`: it fails CI under the `--fail-on medium` recommended for pull
 * requests, but not under the default `high`.
 */

import { compareManifests, type ManifestDifference } from "../compare.ts";
import { findVersion } from "../packument.ts";
import type { Match, Rule } from "../types.ts";

export const manifestMismatch: Rule = {
  id: "DL008",
  name: "manifest-mismatch",
  needsRegistry: true,

  why:
    "This version's tarball declares something its registry metadata doesn't " +
    "show: a different name or version, a dependency, or an executable. The " +
    "registry only checks that the two agree on name and version for new " +
    "publishes, and doesn't check the rest, so the npm website, reviewers and " +
    "tools that read the registry see a different package from the one that " +
    "was published. Executables hidden this way are linked into " +
    "node_modules/.bin, where they can shadow a command your scripts run.",

  fix:
    "Check why the package's published description doesn't match its " +
    "contents before relying on it. If it's your own package, republish it " +
    "with npm's own publish command, which keeps the two in step.",

  check(pkg, ctx): Match | undefined {
    const packument = ctx.packument;
    const info = packument && findVersion(packument, pkg.version);
    if (packument === undefined || info === undefined || ctx.tarballManifest === undefined) return undefined;

    const differences = compareManifests(packument.name, info, ctx.tarballManifest);
    if (differences.length === 0) return undefined;

    return {
      severity: "medium",
      message: capitalize(differences.map(describe).join("; ")),
      evidence: {
        differences: differences.length,
        ...Object.fromEntries(differences.map((difference, index) => [`difference${index + 1}`, describe(difference)])),
      },
    };
  },
};

function describe(difference: ManifestDifference): string {
  switch (difference.kind) {
    case "identity":
      return `the tarball gives its ${difference.field} as "${difference.tarball}" where the registry has "${difference.registry}"`;
    case "dependency":
      return difference.registry === undefined
        ? `the tarball lists ${difference.name} ${difference.tarball} in ${difference.field}, which the registry doesn't show`
        : `the tarball lists ${difference.name} ${difference.tarball} in ${difference.field} where the registry has ${difference.registry}`;
    case "bin":
      return difference.registry === undefined
        ? `the tarball installs the command ${difference.command} (${difference.tarball}), which the registry doesn't show`
        : `the tarball's command ${difference.command} runs ${difference.tarball} where the registry has ${difference.registry}`;
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
