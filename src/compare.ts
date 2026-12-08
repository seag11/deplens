/**
 * Compares a version's registry metadata with the `package.json` in its
 * tarball, and reports what the tarball declares that the registry doesn't
 * show.
 *
 * Pure: both sides arrive already read (see manifest.ts and packument.ts).
 *
 * The rules below come from measurements: across 1,278 real packages, every
 * difference between the two was one of a few harmless kinds, and each kind
 * is allowed for here or while reading. A difference that remains is worth
 * a person's attention.
 */

import {
  DEPENDENCY_FIELDS,
  INSTALL_SCRIPTS,
  type DependencyField,
  type InstallScriptName,
  type Manifest,
} from "./manifest.ts";
import type { VersionInfo } from "./packument.ts";

/** One install script that differs. Undefined means that side doesn't declare it. */
export interface ScriptDifference {
  readonly script: InstallScriptName;
  readonly registry: string | undefined;
  readonly tarball: string | undefined;
}

/** Something else the tarball declares differently from the registry. */
export type ManifestDifference =
  /** The tarball's package.json gives a different name or version. */
  | { readonly kind: "identity"; readonly field: "name" | "version"; readonly registry: string; readonly tarball: string }
  /** A dependency the tarball lists that the registry hides, or lists with another range. */
  | {
      readonly kind: "dependency";
      readonly field: DependencyField;
      readonly name: string;
      readonly registry: string | undefined;
      readonly tarball: string;
    }
  /** An executable the tarball installs that the registry hides, or points at another file. */
  | { readonly kind: "bin"; readonly command: string; readonly registry: string | undefined; readonly tarball: string };

/**
 * Install scripts that differ, in either direction: `npm install` runs the
 * registry's script and `npm ci` runs the tarball's, so a script on either
 * side alone, or two different commands, means the two runs differ.
 *
 * Allowed: for a native addon (a package with `binding.gyp`), npm adds
 * `"install": "node-gyp rebuild"` to the registry metadata when publishing,
 * so the tarball's package.json doesn't need to declare it.
 */
export function compareInstallScripts(registry: VersionInfo, tarball: Manifest): ScriptDifference[] {
  const differences: ScriptDifference[] = [];
  for (const script of INSTALL_SCRIPTS) {
    const inRegistry = registry.installScripts[script];
    const inTarball = tarball.installScripts[script];
    if (inRegistry === inTarball) continue;
    const npmAddedNativeBuild =
      script === "install" && inTarball === undefined && inRegistry === "node-gyp rebuild" && registry.buildsNativeAddon;
    if (npmAddedNativeBuild) continue;
    differences.push({ script, registry: inRegistry, tarball: inTarball });
  }
  return differences;
}

/**
 * The tarball's name and version, dependencies and executables, where they
 * add to or change what the registry shows. Only that direction is
 * reported: every client installs dependencies from the registry's list,
 * so whatever the registry shows, reviewers see too.
 *
 * Allowed:
 * - a dependency listed in another field of the registry metadata (older
 *   publishing tools copied optionalDependencies into dependencies);
 * - executables the registry can't be compared on (see readBin).
 *
 * Each field is compared with the same field, because a package can list
 * one dependency in two fields with different ranges.
 */
export function compareManifests(packageName: string, registry: VersionInfo, tarball: Manifest): ManifestDifference[] {
  const differences: ManifestDifference[] = [];

  const identity = { name: [packageName, tarball.name], version: [registry.version, tarball.version] } as const;
  for (const field of ["name", "version"] as const) {
    const [inRegistry, inTarball] = identity[field];
    if (inTarball !== inRegistry) {
      differences.push({ kind: "identity", field, registry: inRegistry, tarball: inTarball ?? "(missing)" });
    }
  }

  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, range] of Object.entries(tarball.dependencies[field])) {
      const sameField = registry.dependencies[field][name];
      if (sameField !== undefined) {
        if (sameField !== range) differences.push({ kind: "dependency", field, name, registry: sameField, tarball: range });
      } else if (!DEPENDENCY_FIELDS.some((other) => registry.dependencies[other][name] !== undefined)) {
        differences.push({ kind: "dependency", field, name, registry: undefined, tarball: range });
      }
    }
  }

  if (tarball.bin !== undefined && registry.bin !== undefined) {
    for (const [command, path] of Object.entries(tarball.bin)) {
      const inRegistry = registry.bin[command];
      if (inRegistry !== path) differences.push({ kind: "bin", command, registry: inRegistry, tarball: path });
    }
  }

  return differences;
}
