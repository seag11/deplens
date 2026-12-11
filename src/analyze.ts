/**
 * The analysis engine and deplens's main library entry point.
 *
 * analyze() parses a lockfile, optionally narrows it to the packages that
 * changed since a base lockfile, fetches registry metadata for the packages
 * that came from a registry, runs every rule against every package, sets
 * aside findings the configuration accepts, and returns the rest in a stable
 * order.
 *
 * It reads no files and never touches the network directly: the caller
 * passes in the lockfile text and, to go online, a RegistryClient. That lets
 * the CLI, a GitHub Action and tests all share the same engine.
 */

import type { IgnoreRule } from "./config.ts";
import { parseApprovals } from "./approvals.ts";
import { changedPackages } from "./diff.ts";
import { applyIgnores, unmatchedIgnores } from "./ignore.ts";
import { LockfileError, parseLockfile } from "./lockfile.ts";
import type { Manifest } from "./manifest.ts";
import { findVersion, type Packument } from "./packument.ts";
import { RegistryError, type RegistryClient } from "./registry.ts";
import { RULES } from "./rules/index.ts";
import { severityRank } from "./severity.ts";
import { classifySource } from "./source.ts";
import type { Finding, PackageNode, Report, Rule, RuleContext } from "./types.ts";

/** The public npm registry, trusted unless other registries are given. */
export const DEFAULT_REGISTRY = "https://registry.npmjs.org/";

/** Why a package's registry metadata is missing when the registry answered 404. */
const NOT_FOUND = "the registry doesn't have it, or doesn't show it without a login, which deplens doesn't send";

/** At most this many package names are listed in a warning. */
const MAX_NAMES_IN_WARNING = 5;

export interface AnalyzeInput {
  /** The text of a package-lock.json or npm-shrinkwrap.json. */
  readonly lockfile: string;
  /**
   * A base to compare against, such as the lockfile on the target branch of
   * a pull request. When given, only packages that are new or changed since
   * the base are checked. `lockfile` is undefined when the base had no
   * lockfile, which makes every package new.
   */
  readonly base?: { readonly lockfile: string | undefined };
  /**
   * Registry URLs that packages may come from. Defaults to the public npm
   * registry. Pass every registry you use, including the public one if you
   * mix it with a private registry.
   */
  readonly registries?: readonly string[];
  /**
   * Where to fetch registry metadata. Without one, the analysis is offline:
   * rules that need the registry are skipped and a warning says so.
   */
  readonly registry?: RegistryClient;
  /** The time to judge release ages against. Defaults to now. */
  readonly now?: Date;
  /**
   * Findings to accept, usually from `.deplens.json`. Accepted findings are
   * moved to the report's `ignored` list instead of being dropped.
   */
  readonly ignore?: readonly IgnoreRule[];
  /**
   * The text of the project's own `package.json`, for npm 12's
   * `allowScripts` approvals. Without it, approvals are treated as not used.
   */
  readonly packageJson?: string;
  /** The rules to run. Defaults to all of them; tests pass a subset. */
  readonly rules?: readonly Rule[];
}

/**
 * Analyzes a lockfile.
 *
 * Registry failures don't fail the analysis: the affected packages are
 * checked without registry metadata and the report's warnings list them.
 *
 * @throws LockfileError if the lockfile or the base lockfile can't be parsed.
 * @throws TypeError if a registry isn't a valid URL.
 */
export async function analyze(input: AnalyzeInput): Promise<Report> {
  const all = parseLockfile(input.lockfile).packages;
  const rules = input.rules ?? RULES;
  const registries = input.registries ?? [DEFAULT_REGISTRY];
  const registryHosts = new Set(registries.map((url) => new URL(url).host));
  const warnings: string[] = [];

  // With a base, everything below (registry requests included) only sees
  // the packages that changed.
  let packages = all;
  if (input.base !== undefined) {
    if (input.base.lockfile === undefined) {
      warnings.push("The base had no lockfile, so every package counts as new.");
    } else {
      packages = changedPackages(all, parseBaseLockfile(input.base.lockfile));
    }
  }

  let packuments = new Map<string, Packument>();
  let tarballs: TarballReads = { manifests: new Map(), ambiguous: new Map() };
  let tarballsRead: number | undefined;
  if (input.registry === undefined) {
    const skipped = rules.filter((rule) => rule.needsRegistry);
    if (skipped.length > 0) {
      warnings.push(`Offline: skipped ${skipped.map((rule) => `${rule.id} ${rule.name}`).join(", ")}.`);
    }
    warnings.push("Offline: package tarballs weren't read, so install scripts come from the lockfile only.");
  } else {
    const fetched = await fetchPackuments(packages, registries, registryHosts, input.registry);
    packuments = fetched.packuments;
    warnings.push(...groupedWarnings(fetched.missing, METADATA_MISSING));

    const read = await readTarballs(packages, packuments, registryHosts, input.registry);
    tarballs = read;
    tarballsRead = read.manifests.size + read.ambiguous.size;
    warnings.push(...groupedWarnings(read.unreadable, TARBALL_UNREADABLE));
  }

  const shared = {
    now: input.now ?? new Date(),
    registryHosts,
  };
  const approvals = parseApprovals(input.packageJson);

  const findings: Finding[] = [];
  for (const pkg of packages) {
    const ctx: RuleContext = {
      ...shared,
      packument: packuments.get(pkg.name),
      tarballManifest: tarballs.manifests.get(packageId(pkg)),
      tarballAmbiguity: tarballs.ambiguous.get(packageId(pkg)),
      approved: approvals?.isApproved(pkg.name, pkg.version),
    };
    for (const rule of rules) {
      const match = rule.check(pkg, ctx);
      if (match === undefined) continue;
      findings.push({
        ruleId: rule.id,
        ruleName: rule.name,
        severity: match.severity,
        package: { name: pkg.name, version: pkg.version },
        message: match.message,
        evidence: match.evidence,
        via: pkg.path,
      });
    }
  }

  // Ignores are applied last, so rules never need to know about them.
  const ignores = input.ignore ?? [];
  const { reported, ignored } = applyIgnores(findings.sort(compareFindings), ignores);
  for (const ignore of unmatchedIgnores(ignores, all)) warnings.push(unmatchedWarning(ignore));

  return {
    packageCount: all.length,
    ...(input.base !== undefined ? { changedCount: packages.length } : {}),
    findings: reported,
    ignored,
    ...(tarballsRead !== undefined ? { tarballsRead } : {}),
    warnings,
  };
}

/** Parses the base lockfile, saying which lockfile is at fault if it can't be read. */
function parseBaseLockfile(text: string): readonly PackageNode[] {
  try {
    return parseLockfile(text).packages;
  } catch (error) {
    if (error instanceof LockfileError) throw new LockfileError(`The base lockfile can't be read: ${error.message}`);
    throw error;
  }
}

/**
 * Fetches one packument per package name, for the packages that came from a
 * registry. Each is fetched from the registry the package was downloaded
 * from, or from the first configured registry if the lockfile doesn't say.
 *
 * Returns the packuments by name, and the packages whose metadata couldn't
 * be fetched, with the reason.
 */
async function fetchPackuments(
  packages: readonly PackageNode[],
  registries: readonly string[],
  registryHosts: ReadonlySet<string>,
  client: RegistryClient,
): Promise<{ packuments: Map<string, Packument>; missing: Problem[] }> {
  const urlByHost = new Map(registries.map((url) => [new URL(url).host, url]));
  const defaultRegistry = registries[0] ?? DEFAULT_REGISTRY;

  // Name → registry URL. Bundled packages and non-registry sources (git,
  // local folders, other hosts) have no registry metadata to fetch.
  const toFetch = new Map<string, string>();
  for (const pkg of packages) {
    const source = classifySource(pkg.resolved, registryHosts);
    if (pkg.bundled || source.kind !== "registry" || toFetch.has(pkg.name)) continue;
    toFetch.set(pkg.name, (source.host && urlByHost.get(source.host)) ?? defaultRegistry);
  }

  const requests = [...toFetch];
  const results = await Promise.allSettled(requests.map(([name, url]) => client.packument(name, url)));

  const packuments = new Map<string, Packument>();
  const missing: Problem[] = [];
  requests.forEach(([name], index) => {
    const result = results[index];
    if (result?.status === "rejected") missing.push({ id: name, reason: failureReason(result.reason) });
    // Some private registries answer 404, not 401, to a request without a
    // login, so as not to reveal which packages exist.
    else if (result?.value === undefined) missing.push({ id: name, reason: NOT_FOUND });
    else packuments.set(name, result.value);
  });

  return { packuments, missing: missing.sort((a, b) => compareText(a.id, b.id)) };
}

function unmatchedWarning(ignore: IgnoreRule): string {
  const target = ignore.version === undefined ? ignore.package : `${ignore.package}@${ignore.version}`;
  const check = ignore.version === undefined ? "the package name" : "the package name and version";
  return `The ignore rule for ${ignore.rule} ${target} matches no package in the lockfile; check ${check}.`;
}

/**
 * Reads the package.json in the tarball of each package that came from a
 * registry and whose registry metadata was found. (When the metadata is
 * missing, a warning already covers the package, and its tarball would
 * likely fail the same way.) Keyed by name@version, with the tarballs built
 * in a way that makes their package.json ambiguous kept apart.
 *
 * The tarball is the one npm installs: the lockfile's `resolved` URL, or
 * where the registry says it is when the lockfile leaves that out.
 */
async function readTarballs(
  packages: readonly PackageNode[],
  packuments: ReadonlyMap<string, Packument>,
  registryHosts: ReadonlySet<string>,
  client: RegistryClient,
): Promise<TarballReads & { unreadable: Problem[] }> {
  const unreadable: Problem[] = [];
  const urls = new Map<string, string>();
  for (const pkg of packages) {
    const id = packageId(pkg);
    const packument = packuments.get(pkg.name);
    const info = packument && findVersion(packument, pkg.version);
    if (pkg.bundled || info === undefined || urls.has(id)) continue;
    if (classifySource(pkg.resolved, registryHosts).kind !== "registry") continue;

    const url = pkg.resolved ?? info.tarballUrl;
    if (url === undefined) unreadable.push({ id, reason: "the registry doesn't say where its tarball is" });
    else urls.set(id, url);
  }

  const requests = [...urls];
  const results = await Promise.allSettled(requests.map(([, url]) => client.tarballManifest(url)));

  const manifests = new Map<string, Manifest>();
  const ambiguous = new Map<string, readonly string[]>();
  requests.forEach(([id], index) => {
    const result = results[index];
    if (result?.status === "fulfilled") {
      const read = result.value;
      if ("manifest" in read) manifests.set(id, read.manifest);
      else if ("ambiguous" in read) ambiguous.set(id, read.ambiguous);
      else unreadable.push({ id, reason: read.unreadable });
    } else {
      unreadable.push({ id, reason: failureReason(result?.reason) });
    }
  });

  return { manifests, ambiguous, unreadable: unreadable.sort((a, b) => compareText(a.id, b.id)) };
}

/** What was read from tarballs, by name@version. */
interface TarballReads {
  /** The package.json each tarball installs. */
  readonly manifests: Map<string, Manifest>;
  /** Why a tarball's package.json is ambiguous, for tarballs where it is. */
  readonly ambiguous: Map<string, readonly string[]>;
}

/** `some-lib@1.0.0`: the key for anything that belongs to one version. */
function packageId(pkg: PackageNode): string {
  return `${pkg.name}@${pkg.version}`;
}

/** A package that couldn't be fully checked, and why. */
interface Problem {
  readonly id: string;
  readonly reason: string;
}

/** The start of a warning about `count` packages, saying what was skipped for them. */
type WarningSubject = (count: number) => string;

const METADATA_MISSING: WarningSubject = (count) =>
  count === 1
    ? "Couldn't get registry metadata for 1 package, so the checks that need it were skipped"
    : `Couldn't get registry metadata for ${count} packages, so the checks that need it were skipped`;

const TARBALL_UNREADABLE: WarningSubject = (count) =>
  count === 1
    ? "Couldn't read the tarball of 1 package, so its install scripts weren't checked against the registry"
    : `Couldn't read the tarballs of ${count} packages, so their install scripts weren't checked against the registry`;

/**
 * One warning per reason, so many packages that failed the same way (such as
 * a family of large platform binaries, or every package from a registry that
 * needs a login) read as one sentence, not a list of repeats.
 */
function groupedWarnings(problems: readonly Problem[], subject: WarningSubject): string[] {
  const byReason = new Map<string, string[]>();
  for (const { id, reason } of problems) byReason.set(reason, [...(byReason.get(reason) ?? []), id]);

  return [...byReason].map(([reason, ids]) => {
    const listed = ids.slice(0, MAX_NAMES_IN_WARNING).join(", ");
    const more = ids.length > MAX_NAMES_IN_WARNING ? ` and ${ids.length - MAX_NAMES_IN_WARNING} more` : "";
    return `${subject(ids.length)} (${reason}): ${listed}${more}.`;
  });
}

/**
 * Why a registry request failed. A RegistryError's reason leaves out the URL,
 * so failures with the same cause group together; anything else is a
 * RegistryClient that broke its contract, reported by its message.
 */
function failureReason(error: unknown): string {
  if (error instanceof RegistryError) return error.reason;
  return error instanceof Error ? error.message : String(error);
}

/** Highest severity first, then by rule, then by package, so output is stable. */
function compareFindings(a: Finding, b: Finding): number {
  return (
    severityRank(b.severity) - severityRank(a.severity) ||
    compareText(a.ruleId, b.ruleId) ||
    compareText(a.package.name, b.package.name) ||
    compareText(a.package.version, b.package.version)
  );
}

/**
 * Orders strings by code unit, not by locale, so reports come out in the same
 * order on every machine.
 */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
