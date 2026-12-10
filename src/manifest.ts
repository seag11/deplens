/**
 * Reads package manifests: the `package.json` inside a published tarball, and
 * the fields deplens compares in the registry's copy of it.
 *
 * The tarball's `package.json` is part of what actually gets installed, and
 * it's the source of the install scripts `npm ci` runs. The registry's
 * metadata is a separate copy, which the registry doesn't check against the
 * tarball beyond the name and version, so the two can disagree. Both sides
 * are read with the same functions here, so any difference deplens reports
 * comes from the data, not from reading it two ways.
 *
 * Like every reader of untrusted JSON in deplens, a field of the wrong type is
 * treated as missing rather than trusted.
 */

import { asString, isObject } from "./json.ts";

/** The lifecycle scripts npm runs automatically when installing a package. */
export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"] as const;

export type InstallScriptName = (typeof INSTALL_SCRIPTS)[number];

export type InstallScripts = Readonly<Partial<Record<InstallScriptName, string>>>;

/** The dependency fields deplens compares. (devDependencies are never installed for a dependency.) */
export const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

export type DependencyField = (typeof DEPENDENCY_FIELDS)[number];

/** Each dependency field as a map from package name to version range. */
export type Dependencies = Readonly<Record<DependencyField, Readonly<Record<string, string>>>>;

/**
 * Executables a package installs into `node_modules/.bin`, as a map from
 * command name to file path. Undefined when they can't be known from the
 * manifest alone (see readBin).
 */
export type Executables = Readonly<Record<string, string>> | undefined;

/** What deplens reads from a tarball's `package.json`. */
export interface Manifest {
  readonly name: string | undefined;
  readonly version: string | undefined;
  /** The install scripts it declares, such as `{ postinstall: "node install.js" }`. */
  readonly installScripts: InstallScripts;
  readonly dependencies: Dependencies;
  readonly bin: Executables;
}

/**
 * Parses a tarball's `package.json`. Returns undefined if it isn't a JSON
 * object. A leading byte-order mark is ignored, as npm ignores it.
 */
export function parseManifest(text: string): Manifest | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
  if (!isObject(json)) return undefined;
  const name = asString(json["name"]);
  return {
    name,
    version: asString(json["version"]),
    installScripts: readInstallScripts(json),
    dependencies: readDependencies(json),
    bin: readBin(json, name),
  };
}

/** The install scripts a manifest declares. */
export function readInstallScripts(manifest: Record<string, unknown>): InstallScripts {
  const scripts = isObject(manifest["scripts"]) ? manifest["scripts"] : {};
  const installScripts: Partial<Record<InstallScriptName, string>> = {};
  for (const name of INSTALL_SCRIPTS) {
    const command = asString(scripts[name]);
    if (command !== undefined) installScripts[name] = command;
  }
  return installScripts;
}

/** Each dependency field, keeping only entries whose range is a string. */
export function readDependencies(manifest: Record<string, unknown>): Dependencies {
  const read = (field: DependencyField) => {
    const value = manifest[field];
    if (!isObject(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  };
  return {
    dependencies: read("dependencies"),
    optionalDependencies: read("optionalDependencies"),
    peerDependencies: read("peerDependencies"),
  };
}

/**
 * The executables a manifest installs, written one way whatever form the
 * manifest used:
 *
 * - `"bin": "cli.js"` means one command named after the package (without
 *   its scope): `{ "some-lib": "cli.js" }`;
 * - a leading `./` on a path is dropped, so `./cli.js` and `cli.js` match.
 *
 * Returns undefined for a manifest that uses `directories.bin` instead: npm
 * turns that folder's files into commands when publishing, which can't be
 * reproduced without the file list, so there's nothing reliable to compare.
 */
export function readBin(manifest: Record<string, unknown>, packageName: string | undefined): Executables {
  const bin = manifest["bin"];
  const clean = (path: string) => path.replace(/^\.\//, "");
  if (typeof bin === "string") {
    const command = (packageName ?? "").split("/").at(-1) ?? "";
    return { [command]: clean(bin) };
  }
  if (isObject(bin)) {
    return Object.fromEntries(
      Object.entries(bin).flatMap(([command, path]) => (typeof path === "string" ? [[command, clean(path)]] : [])),
    );
  }
  const directories = manifest["directories"];
  if (isObject(directories) && typeof directories["bin"] === "string") return undefined;
  return {};
}

/** `postinstall "node install.js"`, or several joined with commas; empty if none. */
export function describeInstallScripts(scripts: InstallScripts): string {
  return INSTALL_SCRIPTS.flatMap((name) => {
    const command = scripts[name];
    return command === undefined ? [] : [`${name} "${command}"`];
  }).join(", ");
}
