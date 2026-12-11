/**
 * Core types shared by every part of deplens.
 *
 * This module holds no logic, so the parser, the rules, the reporters and the
 * CLI can all depend on it without depending on each other. Its only imports
 * are the types rules read: registry metadata (Packument) and a tarball's
 * package.json (Manifest).
 */

import type { Manifest } from "./manifest.ts";
import type { Packument } from "./packument.ts";

/**
 * How much a finding matters, lowest first. The order is significant:
 * `--fail-on` and the reporters compare severities by their position here.
 */
export const SEVERITIES = ["low", "medium", "high"] as const;

export type Severity = (typeof SEVERITIES)[number];

/**
 * One installed package, as recorded in the lockfile.
 *
 * A lockfile can install the same name and version in several places in
 * `node_modules`. The parser merges those into a single node, so each
 * package is checked and reported once.
 */
export interface PackageNode {
  /**
   * The package's real name. For an alias such as
   * `"my-alias": "npm:real-name@1.0.0"` this is `real-name`, because that is
   * the code that actually gets installed.
   */
  readonly name: string;
  readonly version: string;
  /** Where npm downloaded it from: a registry URL, git URL or local path. */
  readonly resolved: string | undefined;
  /** Subresource Integrity hash of the tarball, such as `sha512-...`. */
  readonly integrity: string | undefined;
  /** npm marks packages with preinstall, install or postinstall scripts. */
  readonly hasInstallScript: boolean;
  /** True when the package is only needed for development. */
  readonly dev: boolean;
  /**
   * True when the package ships inside its parent's tarball
   * (`bundleDependencies`) instead of being downloaded on its own.
   */
  readonly bundled: boolean;
  /**
   * The shortest chain of packages that pulls this one in, starting with the
   * project and ending with this package, for example
   * `["my-app", "some-lib@3.1.0", "example-utils@2.4.1"]`.
   */
  readonly path: readonly string[];
}

/** A parsed lockfile. */
export interface Lockfile {
  /** The project's own name, used as the first entry of every path. */
  readonly rootName: string;
  readonly packages: readonly PackageNode[];
}

/**
 * Everything a rule can read besides the package itself. It lives in one
 * object so that adding a field doesn't change any rule's signature.
 */
export interface RuleContext {
  /**
   * The time of the analysis. Rules compare publish times against this
   * instead of reading the clock, so tests can fix the date.
   */
  readonly now: Date;
  /**
   * This package's registry metadata. Undefined when offline, when the
   * package didn't come from a registry, or when the registry couldn't be
   * reached; rules that need it then stay quiet.
   */
  readonly packument: Packument | undefined;
  /**
   * The `package.json` inside this version's tarball: what `npm ci` actually
   * installs. Undefined when offline, when the tarball couldn't be read, or
   * when its package.json is ambiguous.
   */
  readonly tarballManifest: Manifest | undefined;
  /**
   * Set when this version's tarball is built in a way normal publishing never
   * produces, which can make tools disagree about its package.json: the
   * reasons why. Undefined otherwise.
   */
  readonly tarballAmbiguity: readonly string[] | undefined;
  /**
   * Whether the project's npm 12 `allowScripts` approves this version's
   * install scripts. Undefined when the project doesn't use `allowScripts`.
   */
  readonly approved: boolean | undefined;
  /**
   * Hostnames that packages may be downloaded from, such as
   * `registry.npmjs.org`. Anything else counts as an unusual source.
   */
  readonly registryHosts: ReadonlySet<string>;
}

/**
 * What a rule reports when it fires. The engine adds the rule's identity,
 * the package and the dependency path, so rules only describe what they saw.
 */
export interface Match {
  readonly severity: Severity;
  /** One line describing this specific case, with the concrete values. */
  readonly message: string;
  /** The facts that made the rule fire, for JSON output and debugging. */
  readonly evidence: Readonly<Record<string, string | number | boolean>>;
}

/**
 * A single risk check.
 *
 * Rules must be pure: no network, no file system, no clock. Everything a rule
 * needs arrives through its arguments, which keeps rules deterministic and
 * lets each one be tested with plain objects.
 */
export interface Rule {
  /** Stable identifier such as `DL001`. Never reused or renumbered. */
  readonly id: string;
  /** Short kebab-case name such as `install-script`. */
  readonly name: string;
  /**
   * True when the rule can't say anything without registry metadata. Such
   * rules are listed as skipped when deplens runs offline.
   */
  readonly needsRegistry: boolean;
  /** Why this signal matters. Written once here and shown with findings. */
  readonly why: string;
  /** What to do about it. */
  readonly fix: string;
  /** Returns a match when the package shows this signal. */
  check(pkg: PackageNode, ctx: RuleContext): Match | undefined;
}

/** A rule match attached to the package it was found in. */
export interface Finding {
  readonly ruleId: string;
  readonly ruleName: string;
  readonly severity: Severity;
  readonly package: { readonly name: string; readonly version: string };
  readonly message: string;
  readonly evidence: Match["evidence"];
  /** The dependency path that pulled the package in. */
  readonly via: readonly string[];
}

/** A finding that the configuration accepts, with the reason it was accepted. */
export interface IgnoredFinding extends Finding {
  readonly ignoreReason: string;
}

/** The result of one analysis. */
export interface Report {
  /** Number of distinct packages in the lockfile. */
  readonly packageCount: number;
  /**
   * When comparing against a base, the number of packages that were new or
   * changed, which are the only ones checked. Absent for a full scan.
   */
  readonly changedCount?: number;
  /** Findings ordered by severity (highest first), then rule, then package. */
  readonly findings: readonly Finding[];
  /**
   * Findings accepted by ignore rules, in the same order. They don't count
   * towards the summary or the exit code, but are always shown.
   */
  readonly ignored: readonly IgnoredFinding[];
  /**
   * How many packages had the package.json in their tarball read, so a
   * quiet report shows what was actually checked. Absent when offline.
   */
  readonly tarballsRead?: number;
  /**
   * Things that limited the analysis, such as running offline or a registry
   * that couldn't be reached. Shown so a quiet report isn't mistaken for a
   * complete one.
   */
  readonly warnings: readonly string[];
}
