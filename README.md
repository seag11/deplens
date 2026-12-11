# deplens

Make sure the npm install scripts you approve are the ones that run.

Every npm package describes itself twice: in the registry's metadata, which the npm website, review tools and install-script approval prompts read, and in the `package.json` inside its published tarball, which is part of what actually runs. The registry checks that the two agree on the package's name and version, and nothing else. A package can show a familiar install script in its metadata and ship a different one in its tarball. Reviewers approve what they see, and `npm ci` runs what's in the tarball.

deplens checks the dependencies a change brings in: what runs when they're installed, and where they come from. Each finding says what it saw, why that matters, and what to do about it.

**Status: early.** deplens reads `package-lock.json` (lockfileVersion 2 and 3), compares the `package.json` inside each changed dependency's tarball with its registry metadata (DL007, DL008), flags tarballs built to show tools a different `package.json` from the one npm installs (DL009), flags install scripts (DL001) and unusual package sources (DL002), reads npm 12's install-script approvals, can check only what changed since a git ref, accepts known findings through `.deplens.json`, and runs in CI as a GitHub Action. Measurements and a release are next; see [PLAN.md](PLAN.md).

**Why the comparison matters.** We reproduced this locally with npm 10 and 11: for a package whose registry metadata and tarball declare different install scripts, `npm install` runs the registry's script and `npm ci` runs the tarball's. Reviewers, approval prompts and tools that read the registry see the first; CI runs the second. Two more details matter, and both held in every test:

- `npm ci` runs a tarball's install script only when the registry metadata announces one, which npm records in the lockfile as `hasInstallScript`. A script hidden in a package whose metadata shows no install script at all didn't run. deplens reports it anyway (DL007), since the disguise is deliberate either way.
- npm unpacks every file in a tarball, in order, so when a tarball holds two `package.json` files, the last one is installed. A tool that reads the first checks a decoy. deplens reads the whole tarball by npm's rules, and reports a tarball built this way (DL009).

`npm run check:npm` repeats these experiments against your own npm.

## Usage

Requires Node.js 22.18 or later, and nothing else: deplens has no dependencies, and Node runs its TypeScript sources directly, so there's nothing to install or build. It isn't published to npm yet; run it from a clone:

```sh
git clone https://github.com/seag11/deplens.git
node deplens/src/bin.ts scan --base origin/main --fail-on medium
```

In CI, pin the clone to a commit you have reviewed (`git -C deplens checkout <commit-sha>`), so the code that runs can't change under you.

```console
$ node deplens/src/bin.ts scan --base origin/main --fail-on medium
deplens: 2 findings in 14 changed packages of 412 (1 high, 1 medium)

DL001 install-script
  why  Install scripts (preinstall, install, postinstall) run with your
       permissions as soon as the package is installed, ...
  fix  Check that the package needs its install script. ...

  HIGH    some-lib@1.4.2
          Runs postinstall "node setup.js"; 1.4.1 didn't have one; this version
          was published 5 hours ago
          via my-app > other-lib@3.0.0 > some-lib@1.4.2

DL002 unusual-source
  ...
```

| Option | Meaning |
|---|---|
| `[dir]` | Folder containing `package-lock.json` or `npm-shrinkwrap.json` (default: current folder) |
| `--base <git-ref>` | Check only packages that are new or changed since the current branch split from this ref, such as `origin/main` or a commit SHA. The base lockfile is read with git, so `dir` must be in a repository |
| `--fail-on <severity>` | Exit with code 1 if any finding is at least `low`, `medium` or `high` (default: `high`) |
| `--registry <url>` | A registry packages may come from. Repeat for several. Default: the public npm registry. deplens doesn't send credentials yet, so packages from a registry that needs a login get only the lockfile checks, with a warning saying why |
| `--offline` | Don't contact the registry. Tarballs aren't read, so install scripts come from the lockfile only, and the report says so |
| `--json` | Print the report as JSON |
| `--markdown-file <path>` | Also write the report as Markdown to this file, for a CI job summary (such as `$GITHUB_STEP_SUMMARY`) or a pull request comment. Text that comes from packages or the registry is escaped, so a crafted package name or script can't add links, images or HTML to the page. Very long values are shortened and the report stays under 1 MiB, GitHub's limit for a job summary; anything left out is counted and listed in the normal output |

Exit codes: `0` nothing at or above `--fail-on`, `1` at least one finding at or above it, `2` an error.

**Which threshold?** The default, `high`, fails on an install script that's new in a version or on a version only days old, and on packages downloaded over plain http, from an unknown host or from a URL without an integrity hash. For pull requests, `--fail-on medium` is recommended: it also fails on dependencies installed from a git repository.

**Settings that work alongside deplens.** Turn on your package manager's minimum release age (`min-release-age` in npm's `.npmrc`, in days; `minimumReleaseAge` in pnpm, in minutes), so brand-new versions wait a few days before they're installed. On npm 12, keep install-script approvals pinned to versions (the default), and review each approval rather than approving everything pending at once.

**Pull requests: use `--base`.** Comparing against the target branch means a pull request is judged only on the dependencies it adds or changes, not on everything already in the tree. It also keeps registry requests to a handful. A package counts as changed when its version is new, or when the same version now comes from a different source or with a different integrity hash.

Like a pull request diff, `--base` compares against the point where the current branch split from the ref (the merge base), not the ref's latest commit. If the target branch has moved on since, its newer changes aren't blamed on your branch. In CI the base branch must be fetched with its history, which shallow clones leave out: use `fetch-depth: 0` in GitHub Actions, `GIT_DEPTH: 0` in GitLab CI, or `clone: depth: full` in Bitbucket Pipelines.

**Output is safe to display.** Package names and scripts come from lockfiles and the registry, which other people control. Every output format shows control characters (such as terminal escape sequences and carriage returns) and invisible characters (such as right-to-left overrides) as visible escapes like `\u{1B}`, so a crafted value can't hide a line, fake a result or reorder text in your terminal, CI log or job summary.

Online, deplens downloads each changed package's registry metadata (up to a few megabytes for packages with long histories) and reads the `package.json` inside its tarball, 8 requests at a time. Each tarball is read to the end, since a later `package.json` would replace an earlier one; most are a few kilobytes, and platform-specific binaries can be tens of megabytes. A full scan of three.js's 251 packages took 10 seconds.

**Every report says what it checked**, such as "Install scripts read from the tarballs of 14 packages (what npm ci runs)", and lists anything it couldn't check, with the reason: metadata the registry couldn't provide, a tarball not yet downloadable, or a tarball larger than 50 MB. A quiet report therefore means "checked", never "didn't look".

## Running in CI

### GitHub Actions

```yaml
name: deplens
on: pull_request

permissions:
  contents: read

jobs:
  deplens:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0 # the history back to where the branch split off
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: "26"
      - uses: seag11/deplens@<reviewed-commit-sha>
```

On a pull request, the Action checks only the packages the pull request adds or changes, fails the job at `medium` or above, and writes the report to the job summary.

| Input | Default | Meaning |
|---|---|---|
| `fail-on` | `medium` | Fail the step if any finding is at least `low`, `medium` or `high` |
| `working-directory` | `.` | Folder containing the lockfile, for monorepos |
| `base` | the pull request's base commit | What to compare against. Outside pull requests, a full scan |
| `registries` | the public npm registry | Registries packages may come from, one URL per line |
| `offline` | `false` | `true` skips the checks that need registry metadata |

- **Pin the Action to a commit SHA you have reviewed,** as with any Action. It runs deplens from that commit's source, so the pinned commit is exactly the code that runs.
- **It uses the job's own Node.js** (22.18 or later) and doesn't install one, because that would change the Node version for every later step in your job. If Node is missing or too old, it stops with a clear error; add `actions/setup-node` before it, as above.
- **Untrusted text stays inert:** inputs reach the script only as environment variables, never written into it, and the scan's output is printed inside GitHub's `::stop-commands::` block, so no package name or script in the log can act as a workflow command.

### GitLab CI and Bitbucket Pipelines

Example pipelines are in [`integrations/gitlab-ci.yml`](integrations/gitlab-ci.yml) and [`integrations/bitbucket-pipelines.yml`](integrations/bitbucket-pipelines.yml). They clone deplens at a pinned commit, run it against the merge request's or pull request's base, and keep the Markdown report as a build artifact. **They are untested**, written from each platform's documentation; reports of what works are welcome.

## Accepting findings

Some findings are expected, such as a package you deliberately install from your own git repository. List them in `.deplens.json` in the scanned folder, each with the reason it's accepted:

```json
{
  "ignore": [
    { "rule": "DL002", "package": "internal-lib", "reason": "Our own git-hosted package" },
    { "rule": "DL001", "package": "native-addon", "version": "3.1.0", "reason": "Reviewed its build script" }
  ]
}
```

Accepted findings don't count towards the summary or the exit code, but every report still lists them with their reason, so nothing is hidden:

```
ignored  DL002 internal-lib@1.0.0: Our own git-hosted package
```

**Pin a version when the risk is about a release.** An ignore without `version` also covers every future version. For DL001 that would hide a future compromised release, the very thing it looks for, so give the version you reviewed. Leaving `version` out suits findings about where a package comes from (DL002).

An entry matches on the rule ID, the package's real name (for an `npm:` alias, the aliased package) and, if given, the exact version. All are exact, case-sensitive matches. Mistakes never hide a finding, they only fail to accept one, and deplens points them out:

- **The file is checked strictly.** An unknown key, an unknown rule ID, a missing reason or a version range such as `^3.1.0` stops the run with exit code `2`. A range would cover future releases, which is what pinning prevents; to accept every version, leave `version` out.
- **Entries that match nothing are reported.** If no package in the lockfile has the entry's name (and version), a note says so. That catches a misspelt name or version, and entries left behind after a package is upgraded or removed. The check covers the whole lockfile, so it works with `--base` too.

## Checks

| ID | Name | Needs | Severity |
|---|---|---|---|
| DL001 | install-script | lockfile; registry to escalate | low, or high when the script is new or the version is fresh |
| DL002 | unusual-source | lockfile | medium or high |
| DL007 | hidden-install-script | registry and tarball | high |
| DL008 | manifest-mismatch | registry and tarball | medium |
| DL009 | ambiguous-tarball | tarball | high |

The test suite includes a scenario for each attack shape deplens is meant to catch, recording what is caught at each threshold, and also the shapes it doesn't catch yet.

DL003 to DL006 (typosquats, recent releases, new publishers and dropped provenance) were retired in December 2026, when deplens narrowed its focus. Their IDs won't be reused.

### DL001 install-script

The package runs a preinstall, install or postinstall script (or builds a native addon). Install scripts run with your permissions as soon as a package is installed, on developer machines and in CI, which makes them the most common way malicious packages run their payload. Many legitimate packages use them to fetch or compile a native binary, so this is `low` on its own.

Online, deplens reads the install scripts from the package's tarball, because that's what `npm ci` runs, and the finding shows the script itself. That also catches a script the registry metadata hides: npm builds the lockfile from that metadata, so such a script never appears in the lockfile. The finding is `high` when:

- **the script is new**: the version published just before had none. Self-spreading attacks republish a victim's other packages with a script added, and legitimate packages rarely add one.
- **the version is fresh**: published less than 3 days ago, so a malicious script hasn't had time to be noticed.

**Offline,** only the lockfile is available, so a script hidden from the registry metadata can't be seen. Run online to catch it; DL007 then also names the disguise itself.

### DL002 unusual-source

The package doesn't come from a trusted registry with an integrity hash:

| Source | Severity | Why |
|---|---|---|
| Git repository | medium | No integrity hash, and npm runs the package's `prepare` script while installing it |
| Plain `http://` | high | The download can be altered in transit |
| Another host | high | Whoever controls that server can replace the tarball |
| Registry URL, but no integrity hash | high | `npm ci` installs whatever the URL serves without checking it |

Local folders and tarballs (`file:`) are part of your project, so they aren't flagged. Neither is an entry with no URL and no hash, which some projects write on purpose: npm then checks the download against the hash in the registry's metadata (`npm run check:npm` confirms both cases). If you use a private registry, pass it with `--registry`.

### DL007 hidden-install-script

The version's tarball declares different install scripts from its registry metadata: a script only in the tarball, a script only in the registry, or the same script with a different command. Always `high`, because `npm install` and `npm ci` then run different code, and a legitimate package has no reason to publish that way.

```
HIGH    native-addon@3.2.0
        Approved in allowScripts, but the tarball runs install "node setup.js" where
        the registry shows "node-gyp rebuild"
```

If your project uses npm 12's `allowScripts`, deplens reads it from your `package.json` and says whether the package is approved. An approved package is the most urgent case: the approval was given for the script the registry showed, and `npm ci` runs the tarball's. That's also the one case no other check here can see. An approved native addon with a familiar build script looks normal from outside, so DL001 rates it `low`; only the comparison exposes the difference.

### DL008 manifest-mismatch

The version's tarball declares something its registry metadata hides: a different name or version, a dependency, or an executable (which npm links into `node_modules/.bin`, where it can shadow a command). `medium`: no client installs a hidden dependency today, but a package whose description doesn't match its contents is a warning sign. Things the registry shows and the tarball lacks aren't flagged, since every client installs dependencies from the registry's list.

**Harmless differences are allowed for.** Across 1,278 real packages, registry metadata and tarballs agreed in every case once these were normalised, so a finding is worth a look: `bin` written as a string, an object or with `./`; the `node-gyp rebuild` install script npm adds for native addons; optional dependencies that older publishing tools copied into `dependencies`; one dependency listed in two fields with different ranges; executables declared through `directories.bin`; and a byte-order mark at the start of `package.json`. A full scan of a 338-package project with the finished checks reported no DL007 or DL008 findings.

### DL009 ambiguous-tarball

The version's tarball is built so that tools can disagree about which `package.json` it holds. npm unpacks every file in a tarball and installs the last `package.json`, so a tarball can put a decoy that matches the registry first and the one that runs after it. A tool that stops at the first copy, or reads the archive by slightly different rules, then checks the decoy. Always `high`.

deplens reads tarballs by the rules of npm's own tar library: which paths unpack to the package's `package.json` (such as `other/package.json`, `package/./package.json` or, on Windows, `package\package.json`), which entries are skipped, and where the archive ends. Differential tests compare it with npm 10's and 11's own extraction on thousands of generated archives. Rather than relying on every tool agreeing about an archive built by hand, it also reports structures npm's publish command never writes:

- more than one `package.json`, or one stored under an unusual path;
- a header npm's tar skips (a bad checksum, an unreadable number, a file with a link target);
- an end-of-archive marker with more entries after it, or data after the end;
- pax headers that change an entry's size or type, or set a path for every entry;
- an entry of an unknown type, or an archive that ends partway through a file.

```
HIGH    native-addon@3.2.0
        Approved in allowScripts, but its tarball can show tools a different
        package.json from the one npm installs: it contains 2 package.json files,
        and npm installs the last
```

A download that isn't a tar archive at all, or has no `package.json`, is reported as unreadable instead: npm installs no `package.json` from it either. None of the 1,736 real tarballs read again for the evaluation below was ambiguous.

## Evaluation

Measured in December 2026 with npm 11 and the real registry, using [`scripts/evaluate.ts`](scripts/evaluate.ts). The lockfiles were taken from popular open-source projects at the commits listed.

**Noise: a full scan of eight lockfiles** (every package, as on a first run without `--base`). The download and time columns were measured when deplens still stopped reading a tarball at its first `package.json`; see "Reading whole tarballs" below for what reading to the end costs.

| Project (commit) | Packages | Tarballs compared | DL007 / DL008 | Other findings | Downloaded (metadata + tarballs) | Time |
|---|---:|---:|---:|---|---:|---:|
| TypeScript (`c567069`)¹ | 369 | 369 | 0 | 3 DL001 low | 121 + 595 MB | 27 s |
| Playwright (`40a1456`) | 645 | 645 | 0 | 2 DL001 low | 136 + 226 MB | 16 s |
| npm CLI (`6233734`)² | 1,005 | 782 | 0 | 2 DL001 low | 97 + 206 MB | 15 s |
| Nest (`41d2d06`) | 1,419 | 1,419 | 0 | 7 DL001 low | 236 + 244 MB | 25 s |
| socket.io (`e785643`) | 1,182 | 1,181 | 0 | 9 DL001 low, 1 DL002 medium³ | 142 + 140 MB | 16 s |
| Node-RED (`74e5baa`)² | 950 | 806 | 0 | 2 DL001 low, 1 DL002 medium³ | 106 + 144 MB | 14 s |
| axios (`26fd9fd`) | 679 | 679 | 0 | 1 DL001 low | 129 + 195 MB | 15 s |
| three.js (`ab9d9c0`) | 251 | 251 | 0 | 2 DL001 low | 57 + 17 MB | 5 s |

¹ Run with `--registry` for both of its registries, since about a third of its packages come from a mirror. Without that, DL002 correctly reports them as coming from an unknown host.
² Both include npm, which ships about 140 packages bundled inside its own tarball. Bundled packages have no tarball of their own, so they aren't compared.
³ A dependency installed from a git repository, which is what DL002 is for.

Every tarball was read, and across 6,132 of them there was no DL007 or DL008 finding. The DL001 findings are `low`: packages with an install script that isn't new. The evaluation led to one change in DL002. The npm CLI's lockfile leaves out both the URL and the hash for 534 packages on purpose, and npm then checks each download against the registry's own hash, so those entries are no longer flagged. An entry with a URL but no hash is still flagged, because `npm ci` installs whatever that URL serves without checking it.

**Cost of a pull request with `--base`**, measured on five real dependency-update commits, each compared with its parent:

| Change | Packages checked | Downloaded (metadata + tarballs) | Time |
|---|---:|---:|---:|
| One dev dependency bumped (axios) | 1 | 0.4 + 0.1 MB | 0.2 s |
| `@types/node` bumped (Nest) | 1 | 11.2 + 0.5 MB | 0.5 s |
| A linter with 19 platform binaries bumped (Nest) | 20 | 1.9 + 123.4 MB | 12.1 s |
| A group of dev dependencies bumped (axios) | 38 | 14.6 + 26.7 MB | 3.2 s |
| An archive library updated (Node-RED) | 70 | 42.2 + 11.1 MB | 4.7 s |

Most of the data in a typical pull request is registry metadata, which holds every version a package has ever published. The exception is a change to packages that ship platform-specific binaries, which are downloaded in full.

**Reading whole tarballs.** A later `package.json` replaces an earlier one when npm installs a package, so every tarball is read to the end (DL009). Before that change, reading stopped at the first `package.json`, for half of all tarballs within the first 10 KB. Measured again on three of the projects above:

| Project | Tarballs | Tarball data, before → after | Time, before → after | Ambiguous |
|---|---:|---:|---:|---:|
| three.js | 251 | 17 → 47 MB | 5 → 10 s | 0 |
| axios | 679 | 195 → 394 MB | 15 → 43 s | 0 |
| Node-RED | 806 | 144 → 190 MB | 14 → 27 s | 0 |

The pull request that bumps a linter with 19 platform binaries shows the largest change: 1.5 MB before, 123 MB after, because those packages put `package.json` before a binary of about 6 MB. The download limit is 50 MB per tarball, above the largest measured (36 MB among 313 platform binaries); a larger tarball is reported by name in a warning, never passed silently.

**Detection.** The public 2023 proof-of-concept package raises DL001 and DL007 (`high`) and DL008 (wrong name and version, and a hidden dependency). [`test/attack-shapes.test.ts`](test/attack-shapes.test.ts) covers the attack shapes, including the main one: an approved native addon whose tarball runs a dropper while the registry shows its familiar build script, and the same addon with a decoy `package.json` in front of the one that runs (DL009).

## Portability

deplens is meant to work wherever npm and git do, not only on one hosting service or CI system:

- **The analysis engine** (`analyze()`) works on lockfile text. It doesn't use git and doesn't know which CI runs it.
- **The CLI** uses only the plain `git` command, for `--base`. It works with any git host (GitHub, GitLab, Bitbucket, self-hosted) and any CI that can run Node.js.
- **Platform integrations stay thin.** The GitHub Action ([`action.yml`](action.yml) and [`integrations/github/run.sh`](integrations/github/run.sh)) only maps a pull request to `--base`, writes the report to the job summary and protects the log. Support for another platform should be the same size: a documented pipeline step, and perhaps an output format that platform displays natively. The engine and the rules never need to change.

## Development

```sh
npm ci --ignore-scripts
npm run check       # type-check and run the tests
npm run check:npm   # check npm's install/ci behaviour with a local registry (runs npm; a few seconds)
npm run build       # compile to dist/
```

The tests run the TypeScript sources directly with Node's built-in type stripping, and never touch the network: the registry client is replaced by a fake, and the clock by a fixed date.

The code is organised around one rule: rules are pure functions. The CLI reads the lockfile, `analyze()` parses it, fetches registry metadata through a `RegistryClient` and runs each rule on each package, and the reporters format the result. No rule touches the network, the file system or the clock, so each one is tested with plain objects. A test (`test/architecture.test.ts`) enforces this: it follows every import from `src/rules/`, `src/report/` and the pure modules (`tar.ts`, `manifest.ts`, `compare.ts`, `approvals.ts`), transitively, and fails if any of that code can reach the network, the file system, the clock or the process.

```
src/
  types.ts          shared types; no logic
  lockfile.ts       package-lock.json → packages, with dependency paths
  diff.ts           packages new or changed since a base lockfile
  config.ts         reads and validates .deplens.json
  ignore.ts         sets accepted findings aside, keeping their reasons
  git.ts            reads the base lockfile from git history
  source.ts         where a package was downloaded from
  packument.ts      registry metadata → the few fields the rules read
  manifest.ts       a tarball's package.json (and the registry's copy) → the fields the rules read
  tar.ts            streaming tar reader that finds a tarball's package.json
  compare.ts        registry metadata vs tarball: what the tarball adds or changes
  approvals.ts      npm 12's allowScripts approvals from the project's package.json
  registry.ts       the RegistryClient interface and its HTTP implementation
  rules/            one file per rule, listed in rules/index.ts
  analyze.ts        fetches metadata, runs the rules, orders the findings
  report/           output formats: text.ts, json.ts, markdown.ts; summary.ts for what they share;
                    printable.ts, which makes untrusted text safe to display
  cli.ts            arguments, files, exit codes (the only module that reads or writes files)
  bin.ts            the executable
action.yml          the GitHub Action
integrations/       the Action's script, and example GitLab CI and Bitbucket pipelines
```

## License

MIT
