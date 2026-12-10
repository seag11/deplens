/**
 * Reads npm 12's install-script approvals from a project's `package.json`.
 *
 *   "allowScripts": {
 *     "esbuild@0.28.2": true,     approved for this version only (npm's default)
 *     "native-addon": true,       approved for every version
 *     "telemetry-lib": false      denied
 *   }
 *
 * An approval names a package version, not a script. That's what DL007
 * points out when an approved package's tarball runs a different script from
 * the one its registry metadata shows: the approval was given for what the
 * registry showed.
 *
 * Pure: the caller reads the file and passes its text.
 */

import { isObject } from "./json.ts";

export interface Approvals {
  /** True when the project allows this version's install scripts to run. A denial always wins. */
  isApproved(name: string, version: string): boolean;
}

/**
 * Parses a project's `package.json` text. Returns undefined when it has no
 * `allowScripts` (or isn't valid JSON): the project doesn't use approvals.
 */
export function parseApprovals(packageJson: string | undefined): Approvals | undefined {
  if (packageJson === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(packageJson.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isObject(json) || !isObject(json["allowScripts"])) return undefined;

  const entries = Object.entries(json["allowScripts"]).flatMap(([key, value]) =>
    typeof value === "boolean" ? [{ ...splitKey(key), allowed: value }] : [],
  );

  return {
    isApproved(name, version) {
      const matching = entries.filter((entry) => entry.name === name && (entry.version ?? version) === version);
      return matching.length > 0 && matching.every((entry) => entry.allowed);
    },
  };
}

/** `"@scope/pkg@1.0.0"` → name `@scope/pkg`, version `1.0.0`; `"pkg"` → name only. */
function splitKey(key: string): { name: string; version: string | undefined } {
  const at = key.lastIndexOf("@");
  // An @ at position 0 starts a scope, not a version.
  return at > 0 ? { name: key.slice(0, at), version: key.slice(at + 1) } : { name: key, version: undefined };
}
