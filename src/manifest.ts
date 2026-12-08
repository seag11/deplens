/**
 * Reads the `package.json` inside a package's published tarball.
 *
 * That file is part of what actually gets installed, and it's the source of
 * the install scripts `npm ci` runs. The registry's metadata is a separate
 * copy, which the registry doesn't check against the tarball beyond the name
 * and version, so the two can disagree.
 *
 * Like every reader of untrusted JSON in deplens, a field of the wrong type is
 * treated as missing rather than trusted.
 */

import { asString, isObject } from "./json.ts";

/** The lifecycle scripts npm runs automatically when installing a package. */
export const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"] as const;

export type InstallScriptName = (typeof INSTALL_SCRIPTS)[number];

export type InstallScripts = Readonly<Partial<Record<InstallScriptName, string>>>;

/** What deplens reads from a tarball's `package.json`. */
export interface Manifest {
  readonly name: string | undefined;
  readonly version: string | undefined;
  /** The install scripts it declares, such as `{ postinstall: "node install.js" }`. */
  readonly installScripts: InstallScripts;
}

/**
 * Parses a tarball's `package.json`. Returns undefined if it isn't a JSON
 * object. A leading byte-order mark is ignored, as npm ignores it.
 */
export function parseManifest(text: string): Manifest | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return undefined;
  }
  if (!isObject(json)) return undefined;
  return {
    name: asString(json["name"]),
    version: asString(json["version"]),
    installScripts: readInstallScripts(json),
  };
}

/**
 * The install scripts a manifest declares. Shared by the tarball reader and
 * the registry metadata reader, so both read scripts the same way.
 */
export function readInstallScripts(manifest: Record<string, unknown>): InstallScripts {
  const scripts = isObject(manifest["scripts"]) ? manifest["scripts"] : {};
  const installScripts: Partial<Record<InstallScriptName, string>> = {};
  for (const name of INSTALL_SCRIPTS) {
    const command = asString(scripts[name]);
    if (command !== undefined) installScripts[name] = command;
  }
  return installScripts;
}

/** `postinstall "node install.js"`, or several joined with commas; empty if none. */
export function describeInstallScripts(scripts: InstallScripts): string {
  return INSTALL_SCRIPTS.flatMap((name) => {
    const command = scripts[name];
    return command === undefined ? [] : [`${name} "${command}"`];
  }).join(", ");
}
