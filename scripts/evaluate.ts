/**
 * Measures deplens on real lockfiles, for the numbers published in the README.
 *
 * Usage:
 *   node scripts/evaluate.ts "<project name>" path/to/package-lock.json [results.jsonl]
 *     [--registry <url>]... [--base path/to/base-package-lock.json]
 *
 * Runs a full online scan (every package, not just changes) with deplens's own
 * engine and registry client, and records: findings by rule and severity,
 * how many tarballs were compared, what couldn't be read and why, how much
 * data was downloaded, and how long it took. The result is printed and, if a
 * results file is given, appended to it as one JSON line. --registry works as
 * in the CLI, for projects whose lockfile resolves from a mirror. --base
 * measures a pull request instead: only packages new or changed since the
 * base lockfile are checked, as with the CLI's --base.
 *
 * The registry client is the normal one, with its usual limit of 8 requests
 * in flight. Only `fetch` is wrapped, to count bytes; nothing else changes.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { analyze } from "../src/analyze.ts";
import { HttpRegistryClient } from "../src/registry.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { registry: { type: "string", multiple: true }, base: { type: "string" } },
});
const [project, lockfilePath, resultsPath] = positionals;
if (project === undefined || lockfilePath === undefined) {
  console.error(
    'Usage: node scripts/evaluate.ts "<project name>" path/to/package-lock.json [results.jsonl] [--registry <url>]... [--base <lockfile>]',
  );
  process.exit(2);
}

// Count what's downloaded. Packument responses are read in full; the registry
// usually sends them compressed without a Content-Length, so their size is
// measured from a copy of the body (uncompressed, so an upper bound on what
// crossed the network). Tarballs are usually abandoned early, so their bodies
// are counted as the client pulls them: that covers the tarballs that
// couldn't be read too, which are read up to the size limit first.
let metadataBytes = 0;
let metadataRequests = 0;
let tarballBytes = 0;
let tarballRequests = 0;
const countingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (!String(input).endsWith(".tgz")) {
    metadataRequests += 1;
    metadataBytes += (await response.clone().arrayBuffer()).byteLength;
    return response;
  }
  tarballRequests += 1;
  if (response.body === null) return response;
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        tarballBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(counted, { status: response.status, statusText: response.statusText, headers: response.headers });
};

const client = new HttpRegistryClient({ fetch: countingFetch });
const unreadable: Record<string, number> = {};
// How far into each readable tarball its package.json was found, to judge
// the size limit: a lower one wastes less on tarballs that can't be read.
const foundAfter: number[] = [];
const countingClient = {
  packument: client.packument.bind(client),
  async tarballManifest(url: string) {
    const read = await client.tarballManifest(url);
    if ("unreadable" in read) unreadable[read.unreadable] = (unreadable[read.unreadable] ?? 0) + 1;
    else foundAfter.push(read.bytesRead);
    return read;
  },
};

const started = performance.now();
const report = await analyze({
  lockfile: readFileSync(lockfilePath, "utf8"),
  registry: countingClient,
  ...(values.registry ? { registries: values.registry } : {}),
  ...(values.base ? { base: { lockfile: readFileSync(values.base, "utf8") } } : {}),
});
const seconds = (performance.now() - started) / 1000;

const findings: Record<string, number> = {};
for (const finding of report.findings) {
  const key = `${finding.ruleId} ${finding.severity}`;
  findings[key] = (findings[key] ?? 0) + 1;
}

const result = {
  project,
  packages: report.packageCount,
  ...(values.base ? { changed: report.changedCount } : {}),
  tarballsCompared: report.tarballsRead ?? 0,
  findings,
  unreadable,
  metadataRequests,
  metadataMB: round(metadataBytes / 1e6),
  tarballRequests,
  tarballMB: round(tarballBytes / 1e6),
  packageJsonFoundWithinMB: percentiles(foundAfter),
  seconds: round(seconds),
  // Every DL007 and DL008 finding in full: on clean projects any of these
  // would be a false positive (or a real discovery) worth reading.
  coreFindings: report.findings
    .filter((finding) => finding.ruleId === "DL007" || finding.ruleId === "DL008")
    .map((finding) => `${finding.ruleId} ${finding.package.name}@${finding.package.version}: ${finding.message}`),
  warnings: report.warnings,
};

console.log(JSON.stringify(result, null, 2));
if (resultsPath !== undefined) appendFileSync(resultsPath, JSON.stringify(result) + "\n");

/** The 50th, 95th and 99th percentiles and the maximum, in MB. */
function percentiles(values: number[]): Record<string, number> {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
  return { p50: round(at(0.5) / 1e6, 2), p95: round(at(0.95) / 1e6, 2), p99: round(at(0.99) / 1e6, 2), max: round(at(1) / 1e6, 2) };
}

function round(value: number, digits = 1): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
