/**
 * A package's registry metadata, reduced to what deplens reads.
 *
 * The registry calls the full metadata document for a package a "packument":
 * every published version's manifest, plus a map of publish times. Full
 * packuments can be megabytes, so parsePackument() keeps only the handful of
 * fields the rules use. The smaller "abbreviated" format isn't enough,
 * because it leaves out publish times.
 */

import { asString, isObject } from "./json.ts";
import {
  readBin,
  readDependencies,
  readInstallScripts,
  type Dependencies,
  type Executables,
  type InstallScripts,
} from "./manifest.ts";

/** One published version. */
export interface VersionInfo {
  readonly version: string;
  /** When the version was published; undefined if the registry doesn't say. */
  readonly publishedAt: Date | undefined;
  /** The install scripts this version declares, such as `{ postinstall: "node install.js" }`. */
  readonly installScripts: InstallScripts;
  /**
   * True when the package has a `binding.gyp`, which makes npm run
   * `node-gyp rebuild` on install even without an install script.
   */
  readonly buildsNativeAddon: boolean;
  /** Where the registry says the version's tarball is, if it says. */
  readonly tarballUrl: string | undefined;
  /** The dependencies the registry lists for this version. These are what every client installs. */
  readonly dependencies: Dependencies;
  /** The executables the registry lists for this version. */
  readonly bin: Executables;
}

export interface Packument {
  readonly name: string;
  /** Every version, oldest first. Versions without a publish time come last. */
  readonly versions: readonly VersionInfo[];
}

/**
 * Reads a packument from parsed JSON. Returns undefined if the document
 * isn't a packument at all. Fields of the wrong type are treated as missing.
 */
export function parsePackument(json: unknown): Packument | undefined {
  if (!isObject(json) || !isObject(json["versions"])) return undefined;
  const times = isObject(json["time"]) ? json["time"] : {};

  const name = asString(json["name"]) ?? "";
  const versions: VersionInfo[] = [];
  for (const [version, manifest] of Object.entries(json["versions"])) {
    if (isObject(manifest)) versions.push(readVersion(name, version, manifest, times[version]));
  }
  versions.sort(byPublishTime);

  return { name, versions };
}

/** Finds a version's metadata. */
export function findVersion(packument: Packument, version: string): VersionInfo | undefined {
  return packument.versions.find((info) => info.version === version);
}

/**
 * The versions published before `version`, oldest first. The last entry is
 * the version published just before it. Empty if `version` is unknown or has
 * no publish time.
 *
 * "Before" means publish time, not version number, because the question the
 * rules ask is "what changed since the last release?". A fix released for an
 * older major version is still the latest thing the package's publishers did.
 */
export function versionsBefore(packument: Packument, version: string): readonly VersionInfo[] {
  const publishedAt = findVersion(packument, version)?.publishedAt;
  if (publishedAt === undefined) return [];
  return packument.versions.filter(
    (info) => info.publishedAt !== undefined && info.publishedAt.getTime() < publishedAt.getTime(),
  );
}

/** True when installing this version runs code. */
export function hasInstallScript(info: VersionInfo): boolean {
  return info.buildsNativeAddon || Object.keys(info.installScripts).length > 0;
}

function readVersion(name: string, version: string, manifest: Record<string, unknown>, time: unknown): VersionInfo {
  const dist = isObject(manifest["dist"]) ? manifest["dist"] : {};
  return {
    version,
    publishedAt: parseDate(time),
    installScripts: readInstallScripts(manifest),
    buildsNativeAddon: manifest["gypfile"] === true,
    tarballUrl: asString(dist["tarball"]),
    dependencies: readDependencies(manifest),
    bin: readBin(manifest, asString(manifest["name"]) ?? name),
  };
}

function parseDate(value: unknown): Date | undefined {
  const text = asString(value);
  if (text === undefined) return undefined;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function byPublishTime(a: VersionInfo, b: VersionInfo): number {
  // MAX_SAFE_INTEGER rather than Infinity, so two missing times compare as
  // equal instead of producing NaN.
  const time = (info: VersionInfo) => info.publishedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return time(a) - time(b);
}
