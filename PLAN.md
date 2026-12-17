# deplens: project plan

**deplens makes sure the install script you approve is the one that runs.**

Every npm package has two descriptions of itself:

- **the registry's metadata**: what the npm website, `npm view`, lockfile generation, metadata-based tools and install-script approval prompts read;
- **the `package.json` inside the published tarball**: part of what actually gets installed and run.

The registry checks that the two agree on name and version, and has done since 2023. It doesn't check that they agree on anything else, including the install scripts. A package can show a familiar install script, or none, in its metadata and ship a different one in its tarball. Which one runs depends on how you install:

```
                       registry metadata          tarball package.json
                       (what reviewers see)       (what's inside)
npm install            resolves and runs ◄─────
npm ci (lockfile, CI)                              ─────► runs this script
```

So a disguised package passes human review, passes every tool that reads registry metadata, and passes an install-script approval, because an approval names a package version, not a script. It then runs a different script in CI.

deplens downloads each new or changed dependency's tarball, reads its `package.json`, and reports any install script, dependency or executable the registry metadata doesn't show. Approved packages get the strongest finding. It also keeps two checks on what runs at install and where code comes from (DL001, DL002).

```
$ deplens scan --base origin/main
deplens: 1 finding in 3 changed packages of 412 (1 high)

DL007 hidden-install-script
  why  This version's registry metadata shows a different install script from the one in
       its tarball. npm ci, which CI uses, runs the tarball's script...
  fix  Don't merge or approve. The package's published description doesn't match its
       contents...

  HIGH    native-addon@3.2.0
          Approved in allowScripts, but the tarball runs postinstall "node setup.js";
          the registry shows install "node-gyp rebuild"
          via my-app > native-addon@3.2.0

note  Install scripts of 2 other changed packages match their tarballs.
```

## Why this focus

Researched and measured before choosing (December 2026).

**The gap is open.** The registry still validates only name and version, with no announced plan to extend the check. Current npm clients (10, 11 and 12) still run different install scripts under `npm install` and `npm ci` for the same mismatched version.

**npm 12 makes the check more relevant, not less.** npm 12 blocks dependency install scripts until a project approves them, and pins each approval to a version. That changes where the risk sits:

- **Unapproved packages are handled by npm 12:** a hidden script doesn't run, whichever version of it is real.
- **Approved packages become the target.** Packages that legitimately need a script (native builds, binary downloaders) are approved, and every update needs re-approving. An attacker who controls one of them can publish a version whose registry metadata shows the familiar script while the tarball holds a small dropper. The reviewer renews an approval they've given many times, and `npm ci` runs the dropper.
- **Install time is what credential-stealing attacks want:** it runs on developer machines and in CI, with tokens and secrets within reach, before any of the project's own code runs. A visible new install script is the most scrutinised signal in reviews and tools, and a disguise removes it from everything that reads the registry.

**npm 12 isn't the default yet.** As of December 2026, no Node release ships with it: Node 24 and 26 include npm 11, and Node 22 includes npm 10, all of which run install scripts without asking. Until teams upgrade, hidden scripts run by default.

**It's precise.** Across 1,278 real packages (a 338-package production lockfile and the 940 most recent publishes), the registry metadata and the tarball agreed in every case once five known harmless differences were normalised. A finding is therefore worth acting on.

**It lasts.** Published versions can never change, so mismatched versions stay installable even if the registry is fixed. Private registries and mirrors validate differently, or not at all.

**What deplens offers:** a free check that runs locally or in any CI, sends nothing to a third party, has no runtime dependencies, and explains every finding.

**Honest limits.** This attack is rare today, so the check is a safety net that should almost never fire. That's why reports say what was verified, not only what failed. It needs an attacker who can already publish, and it adds stealth to that attack rather than enabling it. It doesn't judge malicious code in a package's normal files; that's a different problem (see "Later").

## Principles

1. **One focus.** A sharp tool beats a broad one. New checks must serve the focus, and get added when measurements show a gap, not before.
2. **Rules are pure functions.** Rules never do I/O. They take a package plus its metadata and return findings, which keeps them easy to test and lets the tool run offline.
3. **Every finding explains itself.** Each one shows the evidence, why it matters, how to fix it, and the dependency path that pulled the package in. No risk scores.
4. **Diff first.** In CI the question is "what did this change add?" Checking only new and changed packages keeps the noise and the number of registry requests low.
5. **Practise what it preaches.** Zero runtime dependencies. Scans its own lockfile in CI. Published with npm provenance, once it's on npm.
6. **Portable.** deplens works wherever npm and git do. The engine works on lockfile text and knows nothing about git or CI; the CLI uses only plain git; knowledge of a particular platform (GitHub, GitLab, Bitbucket) lives only in thin integrations at the edge.

## Checks

| ID | Check | Status | Severity |
|---|---|---|---|
| DL001 | `install-script` | Built. Reads the tarball's scripts when online | low; high when the script is new or the version is fresh |
| DL002 | `unusual-source` | Built | medium for git; high for http, another host or a registry URL without an integrity hash |
| DL007 | `hidden-install-script` | Built | high |
| DL008 | `manifest-mismatch` | Built | medium |
| DL009 | `ambiguous-tarball` | Built | high |

DL003 `typosquat`, DL004 `recent-release`, DL005 `new-publisher` and DL006 `provenance-dropped` were retired in milestone 1 of the re-scope. Retired IDs are never reused.

**DL007 hidden-install-script (high).** The tarball's `preinstall`, `install` or `postinstall` differs from the registry's: a script only in the tarball, a script only in the registry, or the same script name with a different command. Any difference matters, because `npm install` runs the registry's script and `npm ci` runs the tarball's. The one exception is the `node-gyp rebuild` install script npm adds to the registry metadata for native addons.

The message says whether the project has approved this package's scripts:

- **Approved** (`allowScripts` lists the package, by name or by this version): the most urgent case. "Approved in allowScripts, but the tarball runs …". The approval was given for what the registry showed.
- **Not approved:** still `high`. On npm 12 the script won't run without an approval, but the disguise itself is a strong sign of malicious intent, and on npm 10 and 11 it runs anyway.

**DL008 manifest-mismatch (medium).** The tarball declares something the registry hides:

- a dependency (in any of `dependencies`, `optionalDependencies` or `peerDependencies`) that no registry field lists, or lists with a different version range in the same field;
- a `bin` executable, which is linked into `node_modules/.bin` and can shadow a command.

Things the registry shows but the tarball lacks are not flagged. Every client installs dependencies from the registry's list, so reviewers see what gets installed. `medium` because no client installs a hidden dependency today; it fails CI under the recommended `--fail-on medium` for pull requests, but not under the default `high`.

**DL009 ambiguous-tarball (high).** The tarball is built so that tools can disagree about which `package.json` it holds. npm unpacks every entry and installs the last `package.json`, so a decoy that matches the registry can come first. `tar.ts` reads the whole archive by the rules of npm's tar library and reports anything npm's publish command never writes: a second `package.json`, an unusual path for it, headers npm skips, a stray end-of-archive marker or data after it, pax headers that change sizes or types, unknown entry types, truncation. An archive with no `package.json` at all (such as an error page) is unreadable instead, since npm installs none from it either.

**Normalisation rules** (each measured on real packages, each with a test):

| Harmless difference | Rule |
|---|---|
| `bin` as a string vs an object, or with a `./` prefix | Normalise to `{name: path}` before comparing |
| npm's added `node-gyp rebuild` install script for native addons | Accept it on the registry side when `gypfile` is set |
| Older publishing tools copy `optionalDependencies` into `dependencies` | Only flag what the tarball has and the registry hides |
| The same dependency in two fields with different ranges | Compare each field with the same field |
| A byte-order mark at the start of `package.json` | Strip it before parsing |

**Reporting what was verified.** Because the check should almost never fire, every report says how many changed packages had their install scripts and manifests verified against their tarballs, and which ones couldn't be checked and why (offline, too large, not yet downloadable). Silence then reads as "verified", not "didn't look".

**DL001 install-script** stays as it is: `low` for any install script, `high` when the version published just before had none or the version is less than 3 days old. Once tarballs are read, it uses the tarball's scripts, so it's accurate even when the registry is wrong.

**DL002 unusual-source** stays as it is: a git repository (medium), plain http, a host that isn't a configured registry, or a registry URL without an integrity hash (high). Local `file:` dependencies aren't flagged, and neither are entries with no URL and no hash, which npm checks against the registry's own hash (found in M4: the npm CLI's lockfile has 534 of them).

## Architecture

Rules stay pure; new inputs reach them through `RuleContext`. The registry client and the clock are passed in, so tests use recorded responses and a fixed date.

```
src/
  types.ts          PackageNode, Finding, Rule, RuleContext, Report
  lockfile.ts       package-lock v2/v3 → PackageNode[] (with shortest dependency path)
  diff.ts           base vs head → added or changed packages
  git.ts            reads the base lockfile at a git ref (the only module that runs git)
  config.ts         reads and validates .deplens.json
  ignore.ts         sets accepted findings aside, keeping their reasons
  source.ts         where a package was downloaded from
  packument.ts      registry metadata → the few fields rules read, plus pure queries
  registry.ts       RegistryClient interface + HTTP implementation (the only network I/O)
                    + tarballManifest(url): stream the tarball, stop after package.json   (milestone 2)
  tar.ts            streaming tar reader: finds the top-level package.json, pure
  manifest.ts       reads manifests (tarball and registry) with shared functions, pure
  compare.ts        registry metadata vs tarball, with the normalisation rules, pure
  approvals.ts      reads allowScripts from the project's package.json, pure
  json.ts           helpers for reading untrusted JSON
  rules/            one file per rule, plus index.ts listing them; recency.ts is shared
  analyze.ts        parse → (diff) → fetch metadata and tarball manifests → run rules → apply ignores
  report/           text.ts, json.ts, markdown.ts, summary.ts, printable.ts
  cli.ts            arguments, files, exit codes (the only module that reads or writes files)
  bin.ts            the executable
action.yml          the GitHub Action
integrations/       the Action's script, and example GitLab CI and Bitbucket pipelines
```

- **`RuleContext` has `tarballManifest`** (the tarball's `package.json` fields, undefined when offline or unreadable) and **`approved`** (whether `allowScripts` approves this package version; undefined when the project doesn't use it).
- **Approvals are read from the scanned folder's `package.json`,** using npm 12's format (`"name@version": true`, or a name-only entry). A denial (`false`) or an absent entry means not approved. The CLI reads the file and the engine receives its text, so the engine stays free of I/O.
- **Streaming with an early stop:** most tarballs are abandoned after a few kilobytes, about 0.3 MB on average in the measurements. A tarball whose `package.json` isn't within the first 50 MB (`MAX_TARBALL_BYTES`) is skipped and listed, never silently passed. Tarballs are read only for packages whose registry metadata was found, from the lockfile's `resolved` address (or the registry's, when the lockfile leaves it out). Decompression uses Node's zlib streams, because the web `DecompressionStream` reads the whole download first.
- **No integrity check of its own:** registry tarballs can't change once published, and `npm ci` verifies the hash at install, so reading the same URL reads the same bytes.
- **Offline,** DL007 and DL008 can't run, and the report says so. DL001 (without its escalation) and DL002 still run.
- **Zero runtime dependencies:** the tar reader is about 100 lines on top of Node's `zlib`. The architecture test keeps `tar.ts`, `manifest.ts` and `approvals.ts` pure.

### Interface

```
deplens scan [dir] [--base GIT_REF] [--offline] [--json] [--markdown-file PATH]
             [--fail-on low|medium|high] [--registry URL]...
```

- `--registry` lists the registries packages may come from (default: the public npm registry).
- `--base` reads the base lockfile at the merge base of REF and the current commit, relative to the scanned folder, and checks only packages that are new or changed (a new version, or the same version from a different source or with a different integrity hash). If the base had no lockfile, every package counts as new and a warning says so. Git runs without a shell, and refs starting with `-` are refused.
- Exit codes: `0` nothing at or above `--fail-on`, `1` findings at or above it, `2` error.
- Accepted findings go in an optional `.deplens.json`, each with a required reason and an optional exact `version`. Validation is strict, accepted findings are always shown, and entries that match no package produce a warning.
- The GitHub Action (`action.yml`) runs the CLI from the repository's source on the job's own Node.js, defaults `fail-on` to `medium` and `base` to the pull request's base commit, writes the Markdown report to the job summary, and prints the scan inside a `::stop-commands::` block. Example GitLab CI and Bitbucket pipelines are in `integrations/`, untested until run on those platforms.

## Technology

TypeScript on Node ≥ 22.18 with zero runtime dependencies: `fetch`, `zlib`, `node:util` `parseArgs`, `node:test` and `node:fs` cover everything. Tests run the `.ts` sources directly with Node's built-in type stripping, so the code sticks to syntax Node can strip (`erasableSyntaxOnly`). With no runtime dependencies, deplens runs straight from a clone with `node src/bin.ts`: no install and no build. The only dev dependencies are `typescript` and `@types/node`, the latter pinned to the oldest supported Node line so newer APIs can't slip in.

**Node versions.** The minimum is 22.18, the first Node 22 release that strips types without a flag. CI tests every supported line: 22 (maintenance, end of life 2027-04-30), 24 (maintenance LTS) and 26 (active LTS). When Node 22 reaches end of life, raise `engines` to Node 24, move `@types/node` to the 24 line, and drop 22 from CI.

## Testing

- **Rules:** a table of cases per rule, built from plain objects. Rules are pure, so no mocks.
- **Architecture:** `test/architecture.test.ts` follows every import from `src/rules/` and `src/report/`, transitively, and fails on anything that reaches I/O.
- **Tar reader:** archives built in the tests themselves (ustar, pax long names, an entry after a large file, a truncated stream).
- **Comparison:** one case per normalisation rule, and one per kind of hidden difference.
- **Approvals:** pinned, name-only and denied entries, and a missing `allowScripts`.
- **Attack shapes, end to end** (fake registry, no network), including the shapes that aren't caught yet:
  - an approved native addon whose registry metadata shows its familiar script while the tarball runs a dropper (the main case);
  - an unapproved package whose registry metadata shows no install script but whose tarball has one;
  - a hidden dependency and a hidden `bin`;
  - a new install script on a fresh version, and a git-hosted dependency;
  - a payload in a package's normal code (not caught; see "Later");
  - a legitimate native addon with the `node-gyp` normalisation (stays quiet, counted as verified).
- **npm's behaviour, reproduced:** a test against a small local registry confirming that `npm install` and `npm ci` run different scripts for a mismatched version, so the README states something demonstrated here, not only reported elsewhere.
- **Lockfile, diff, git, config, reporters, the CLI and the Action:** existing suites, unchanged by the re-scope.

## Evaluation

Publish the numbers in the README:

- **Noise:** zero findings expected on clean lockfiles. Re-run the 1,278-package measurement and ~10 popular open-source lockfiles with the real implementation.
- **Detection:** the public 2023 proof-of-concept package, which is still served, plus the synthetic attack shapes.
- **Cost:** bytes and seconds per changed package, with and without `--base`.

## Milestones

Each one is a complete stopping point.

1. **Re-scope (1 session). Done.** DL003–DL006 retired, with their code, tests and the parsing they alone needed; the README re-positioned around approval integrity; this plan.
2. **Tarball manifests (1–2 sessions). Done.** `tar.ts` (streaming tar reader: ustar prefixes, pax and GNU long names, large files skipped without buffering), `manifest.ts`, `registry.tarballManifest()` with a size cap (5 MB then, 50 MB since milestone 4), engine wiring, the "read from the tarballs of N packages" note and the "couldn't read" warning. Pulled forward from milestone 3: **DL001 reads the tarball's install scripts**, so it shows what `npm ci` runs and already catches a script the registry metadata hides (the 2023 proof-of-concept package, which the lockfile records as having no install script, is reported `high`).
   - Found while building: in Node, the web `DecompressionStream` pulls in the whole download before producing any output, which defeats stopping early. The reader uses Node's zlib streams instead, which apply back-pressure (9 of 123 chunks of a 2 MB tarball read).
   - Measured: a full online scan of a 338-package project took 15 s; 318 tarballs read, 3 `low` findings, no false positives. The 20 unread were one package family's platform binaries, which put `package.json` after a binary over 5 MB; they're listed in a warning, not passed silently. Evaluate in milestone 4 whether a larger cap, or a cap that adapts to the package, is worth the bandwidth.
3. **The checks (1–2 sessions). Done.** `manifest.ts` reads dependencies and executables for both sides with shared functions; `compare.ts` holds the comparison and the normalisation rules; `approvals.ts` reads `allowScripts`; DL007 and DL008; the CLI passes the project's `package.json`; the attack-shape scenarios, including the main case (an approved native addon whose tarball runs a dropper while the registry shows its familiar build script: DL001 rates it `low`, DL007 `high`).
   - **npm's behaviour, reproduced:** a local registry on 127.0.0.1 serving a mismatched package showed `npm install` running the registry's script and `npm ci` the tarball's, on npm 11.12 and npm 10.9. It's kept as `npm run check:npm` and runs in CI on every Node line, so a change in npm shows up as a failing check.
   - **Measured with the real implementation:** the 2023 proof-of-concept package raises DL001 and DL007 (`high`) and DL008 (wrong name and version, hidden dependency); a full scan of a 338-package project compared 318 tarballs with no DL007 or DL008 findings.
   - Warnings about unreadable tarballs are grouped by reason, so a family of large platform binaries reads as one sentence.
4. **Evaluation (1 session). Done.** Full scans of eight popular open-source lockfiles and five real dependency-update commits with `--base`, published in the README's Evaluation section; `scripts/evaluate.ts` repeats them.
   - **Noise:** every one of 6,132 tarballs compared, no DL007 or DL008 finding. DL001 gave 28 `low` findings, and DL002 two true positives (git dependencies).
   - **DL002 corrected:** the npm CLI's lockfile leaves out both URL and hash for 534 packages, which DL002 flagged `high`. Tested locally on npm 10 and 11: without a URL, `npm ci` checks the download against the registry's own hash; with a URL but no hash, it installs whatever the URL serves. Only the second is flagged now, and `npm run check:npm` covers both.
   - **Cost:** a pull request checks 1–70 packages in 0.2–3 s, with 0.1–8 MB of tarballs; registry metadata dominates (one packument was 11 MB). A full scan takes 5–24 s.
   - **Tarball cap raised from 5 to 50 MB:** at 5 MB, 105 of 6,132 tarballs (1.7%) went unread, almost all platform binaries with `package.json` after the binary (up to 36 MB among the 313 measured). At 50 MB all are read, for 40% more tarball data in full scans (1,258 to 1,766 MB) and about 3 s on the slowest; a pull request pays it only when it changes such a package. The cap is a named constant; a CLI flag can follow if someone needs a different one.
   - **Mirrors:** one project resolves a third of its packages from a mirror; with `--registry` for both hosts it's clean.

   **4a. Scripts that install scripts call (½–1 session).** An install script can run another script from the same `package.json`, so the hidden code can sit one step away. For example, both sides show `postinstall: "npm run setup"`, but the tarball's `setup` differs from the registry's. DL007 compares only the three install hooks, so it misses this, although it's the same manifest confusion.
   - **Proved (2026-12-17):** `npm run check:npm` now has a local package whose `postinstall` is `npm run setup` on both sides and whose `setup` differs. On npm 10.9 and 11.12, `npm ci` runs the tarball's `setup`, and so does `npm install`: the hook comes from the registry metadata, but the `npm run` it starts reads the installed `package.json`. A `presetup` hook only the tarball has runs too. So this gap is wider than DL007's, which only `npm ci` reaches.
   - **Follow the references:** from each install hook, find `npm run <name>` (and `npm run-script`, `yarn <name>`, `pnpm run <name>`), add that script and its `pre<name>` and `post<name>` hooks, and repeat for what they call. Compare every script reached, as DL007 does for the hooks, and say which hook ran it ("the tarball's setup, run by postinstall, runs …").
   - **Only follow references, not every script:** harmless mismatches in unrelated scripts such as `test` occur in real packages, and flagging them would cost the zero-false-positive record.
   - Tests, the README's DL007 section, and a rerun of the evaluation to confirm it's still quiet.

   **4b. Decoy package.json files (1 session). Done.** Found in code review: the reader stopped at the first top-level `package.json`, but npm unpacks every entry and the last one wins. A tarball with a decoy that matches the registry, then a second `package.json` with another script, passed DL007 while `npm ci` ran the second (reproduced on npm 10.9 and 11.12; `other/package.json`, `package/./package.json` and, on macOS, `x/PACKAGE.json` all replace `package/package.json`).
   - **Read the whole archive by npm's rules:** `tar.ts` follows npm's tar library (which paths unpack where, which headers are skipped, where the archive ends) and the registry client sniffs gzip, zstd and uncompressed tar as npm does. Anything that lets tools disagree is DL009, `high`.
   - **Checked against npm itself:** `npm run check:npm` now unpacks 2,000 generated archives with the running npm's own tar and fails if deplens ever reads a different `package.json`, and compares the path rules with npm's on 100,000 generated paths. It also confirms that npm installs the last copy, and that `npm ci` runs a tarball's script only when the registry metadata announces one (`hasInstallScript`).
   - **Cost:** reading to the end can't stop early. Re-measured on three projects: no ambiguous tarball among 1,736, and tarball data up 30–180% (three.js 17 → 47 MB, axios 195 → 394 MB). The largest change is a pull request bumping a linter with 19 platform binaries, which put `package.json` before the binary: 1.5 → 123 MB, 1 → 12 s.
5. **Release (1 session).** A write-up in `docs/` explaining the gap, the npm 12 approval angle and the measurements, linked from the README; `SECURITY.md`; a tagged GitHub release. Then run it on the Bitbucket production app.

**Built before the re-scope** (still in use): the lockfile parser with dependency paths, DL001 and DL002, the registry client, `--base` with merge-base comparison, `.deplens.json` ignores, text, JSON and Markdown reports with safe display of untrusted text, the architecture test, the GitHub Action, and the example GitLab and Bitbucket pipelines. Git history has the details.

## Later

- **Read tarballs from npm's cache** when CI has already downloaded them: npm stores each tarball under its integrity hash, which the lockfile records, so deplens could read it there and download only what's missing. That would remove most of the cost of reading whole tarballs.
- **Approval help:** a command that lists the packages awaiting approval with the script each tarball really contains, and what changed since the last approved version, for use before `npm approve-scripts`.
- **Code-change review:** report new capabilities (network, child processes, `eval`, scrambled code) that a dependency update adds to its normal code. It reuses the tarball pipeline from milestone 2, and catches malicious code this focus doesn't.
- `main`, `exports`, `os`, `cpu` and `engines` in the comparison.
- pnpm and Yarn lockfiles, and pnpm's `allowBuilds` approvals.
- SARIF output for GitHub code scanning.
- **Publish to npm, once deplens has run in a production app for a while.** Before the first publish: an npm account with two-factor authentication and a dedicated alias email (maintainer emails are public in package metadata), trusted publishing from GitHub Actions with provenance and no long-lived tokens, and removing `"private": true`. `deplens` was free on npm on 2026-11-22; check again before publishing.
- **Registry credentials** for private registries that need a login, read from the environment rather than from `.npmrc`, so a pull request can't redirect them. Until then such a registry answers 401, 403 or (to hide which packages exist) 404, and the warning says deplens doesn't send credentials.
- Portability extension points, each small and kept at the edge: `--base-lockfile <path>` for CI without git history, detecting the CI platform to fill in `--base`, and output formats other platforms display natively.

## Non-goals

- Running packages: deplens reads `package.json` and never executes anything.
- Judging code in a package's normal files (see "Later").
- Known vulnerabilities: `npm audit` covers those.

## Risks

- **The registry is fixed.** New disguised packages would stop, but old versions and private registries keep the check relevant, and it costs almost nothing to run.
- **npm 12 becomes the default.** Unapproved hidden scripts are then blocked by npm itself, and the check's value concentrates on approved packages, which is where an attacker who needs install-time access would aim. The README should say this plainly.
- **It almost never fires.** That's what a safety net does. Reporting what was verified keeps it from looking idle.
- **Large tarballs.** Platform binaries put `package.json` after the binary, so they're downloaded whole; none of the 313 measured was over 50 MB, the cap. A package can also put `package.json` past the cap on purpose, so the warning listing unread tarballs has to stay visible.
- **Load on the registry.** Diff mode keeps requests to the changed packages, and the client keeps its cap on concurrent requests.
- **Lockfile quirks** (workspaces, links, aliases). Mitigated by testing against real lockfiles.

## Decisions

Made in December 2026, when deplens narrowed its focus:

1. **DL003–DL006 are retired.** DL001 and DL002 stay alongside the two new core checks. Retired IDs are never reused. The separate project to build a popular-package list for DL003 is no longer needed.
2. **DL008 is `medium`.**
3. **The write-up lives in `docs/`,** versioned with the code and linked from the README. It can be republished elsewhere later.
