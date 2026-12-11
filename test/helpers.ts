/** Builders that keep tests short: each test spells out only what it checks. */

import type { Packument, VersionInfo } from "../src/packument.ts";
import type { Dependencies, InstallScripts, Manifest } from "../src/manifest.ts";
import { RegistryError, type RegistryClient, type TarballRead } from "../src/registry.ts";
import type { PackageNode, RuleContext } from "../src/types.ts";

/** The fixed "now" for every test that involves release ages. */
export const NOW = new Date("2026-06-01T12:00:00Z");

/** A date the given number of hours before NOW. */
export function hoursAgo(hours: number): Date {
  return new Date(NOW.getTime() - hours * 60 * 60 * 1000);
}

/** A date the given number of days before NOW. */
export function daysAgo(days: number): Date {
  return hoursAgo(days * 24);
}

/** A registry package with an integrity hash, which no offline rule flags. */
export function pkg(overrides: Partial<PackageNode> = {}): PackageNode {
  const name = overrides.name ?? "some-lib";
  const version = overrides.version ?? "1.0.0";
  return {
    name,
    version,
    resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
    integrity: "sha512-AAAA",
    hasInstallScript: false,
    dev: false,
    bundled: false,
    path: ["my-app", `${name}@${version}`],
    ...overrides,
  };
}

/**
 * The context rules see by default: only the public npm registry is trusted,
 * and there's no registry metadata (as when offline).
 */
export const defaultContext: RuleContext = {
  now: NOW,
  packument: undefined,
  tarballManifest: undefined,
  tarballAmbiguity: undefined,
  approved: undefined,
  registryHosts: new Set(["registry.npmjs.org"]),
};

/** No dependencies in any field. */
export const NO_DEPENDENCIES: Dependencies = { dependencies: {}, optionalDependencies: {}, peerDependencies: {} };

/**
 * One version's registry metadata. By default: published 30 days ago, with
 * no install script, so no rule flags it.
 */
export function version(version: string, overrides: Partial<VersionInfo> = {}): VersionInfo {
  return {
    version,
    publishedAt: daysAgo(30),
    installScripts: {},
    buildsNativeAddon: false,
    tarballUrl: undefined,
    dependencies: NO_DEPENDENCIES,
    bin: {},
    ...overrides,
  };
}

/** A tarball's package.json: by default named some-lib@1.0.0, with nothing else declared. */
export function manifestOf(overrides: Partial<Manifest> = {}): Manifest {
  return {
    name: "some-lib",
    version: "1.0.0",
    installScripts: {},
    dependencies: NO_DEPENDENCIES,
    bin: {},
    ...overrides,
  };
}

/** A packument with the given versions, sorted oldest first as the parser does. */
export function packumentOf(name: string, versions: readonly VersionInfo[]): Packument {
  const time = (info: VersionInfo) => info.publishedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return { name, versions: [...versions].sort((a, b) => time(a) - time(b)) };
}

/** A context with registry metadata for the package under test. */
export function withPackument(packument: Packument): RuleContext {
  return { ...defaultContext, packument };
}

/**
 * A RegistryClient that serves packuments and tarballs from memory. Every
 * request is recorded.
 *
 * - Packuments: names listed in `failing` reject, like a registry that can't
 *   be reached; unknown names resolve to undefined, like a 404.
 * - Tarballs: by default a tarball's package.json matches the registry
 *   metadata for that version, as almost every real one does. `tarballs`
 *   overrides that per name@version, for a tarball that disagrees or can't
 *   be read. A version the fake doesn't know is unreadable.
 */
export function fakeRegistry(
  packuments: readonly Packument[],
  failing: readonly string[] = [],
  tarballs: Readonly<Record<string, TarballRead>> = {},
) {
  const byName = new Map(packuments.map((p) => [p.name, p]));
  const requests: Array<{ name: string; registryUrl: string }> = [];
  const tarballRequests: string[] = [];
  const client: RegistryClient = {
    async packument(name, registryUrl) {
      requests.push({ name, registryUrl });
      if (failing.includes(name)) throw new RegistryError("the registry couldn't be reached: fetch failed", registryUrl);
      return byName.get(name);
    },
    async tarballManifest(url) {
      tarballRequests.push(url);
      const { name, version } = parseTarballUrl(url);
      const override = tarballs[`${name}@${version}`];
      if (override !== undefined) return override;
      const info = byName.get(name)?.versions.find((v) => v.version === version);
      if (info === undefined) return { unreadable: "not in the fake registry" };
      const { installScripts, dependencies, bin } = info;
      return { manifest: manifestOf({ name, version, installScripts, dependencies, bin }), bytesRead: 0 };
    },
  };
  return { client, requests, tarballRequests };
}

/** A tarball whose package.json declares the given install scripts (and, optionally, more). */
export function tarballWith(
  name: string,
  version: string,
  installScripts: InstallScripts,
  more: Partial<Manifest> = {},
): TarballRead {
  return { manifest: manifestOf({ name, version, installScripts, ...more }), bytesRead: 0 };
}

/**
 * The name and version in a registry tarball URL such as
 * `https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz`. Any path before
 * the package name (as private registries have) is ignored.
 */
function parseTarballUrl(url: string): { name: string; version: string } {
  const [before = "", file = ""] = decodeURIComponent(new URL(url).pathname).split("/-/");
  const segments = before.split("/").filter(Boolean);
  const scoped = segments.at(-2)?.startsWith("@") ?? false;
  const name = scoped ? segments.slice(-2).join("/") : (segments.at(-1) ?? "");
  const version = file.replace(/\.tgz$/, "").slice(name.split("/").at(-1)!.length + 1);
  return { name, version };
}

/**
 * Builds the text of a lockfileVersion 3 file from its `packages` map. The
 * root entry ("") is added unless the map provides one.
 */
export function lockfileText(packages: Record<string, unknown>, name = "my-app"): string {
  return JSON.stringify({
    name,
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name, version: "1.0.0" }, ...packages },
  });
}

/** A registry entry for the `packages` map of a lockfile. */
export function registryEntry(name: string, version: string, extra: object = {}): object {
  return {
    version,
    resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
    integrity: "sha512-AAAA",
    ...extra,
  };
}
