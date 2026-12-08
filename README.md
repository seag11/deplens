# deplens

Make sure the npm install scripts you approve are the ones that run.

Every npm package describes itself twice: in the registry's metadata, which the npm website, review tools and install-script approval prompts read, and in the `package.json` inside its published tarball, which is part of what actually runs. The registry checks that the two agree on the package's name and version, and nothing else. A package can show a familiar install script, or none, in its metadata and ship a different one in its tarball. Reviewers approve what they see, and `npm ci` runs what's in the tarball.

deplens checks the dependencies a change brings in: what runs when they're installed, and where they come from. Each finding says what it saw, why that matters, and what to do about it.

**Status: early, and being refocused.** deplens reads `package-lock.json` (lockfileVersion 2 and 3), reads the `package.json` inside each changed dependency's tarball, flags install scripts (DL001, using the tarball's real scripts) and unusual package sources (DL002), can check only what changed since a git ref, accepts known findings through `.deplens.json`, and runs in CI as a GitHub Action. The core check, comparing each tarball with its registry metadata to name a disguised package (DL007 and DL008), is being built next; see [PLAN.md](PLAN.md).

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
| `--registry <url>` | A registry packages may come from. Repeat for several. Default: the public npm registry |
| `--offline` | Don't contact the registry. Tarballs aren't read, so install scripts come from the lockfile only, and the report says so |
| `--json` | Print the report as JSON |
| `--markdown-file <path>` | Also write the report as Markdown to this file, for a CI job summary (such as `$GITHUB_STEP_SUMMARY`) or a pull request comment. Text that comes from packages or the registry is escaped, so a crafted package name or script can't add links, images or HTML to the page. Very long values are shortened and the report stays under 1 MiB, GitHub's limit for a job summary; anything left out is counted and listed in the normal output |

Exit codes: `0` nothing at or above `--fail-on`, `1` at least one finding at or above it, `2` an error.

**Which threshold?** The default, `high`, fails on an install script that's new in a version or on a version only days old, and on packages downloaded over plain http, from an unknown host or without an integrity hash. For pull requests, `--fail-on medium` is recommended: it also fails on dependencies installed from a git repository.

**Settings that work alongside deplens.** Turn on your package manager's minimum release age (`min-release-age` in npm's `.npmrc`, in days; `minimumReleaseAge` in pnpm, in minutes), so brand-new versions wait a few days before they're installed. On npm 12, keep install-script approvals pinned to versions (the default), and review each approval rather than approving everything pending at once.

**Pull requests: use `--base`.** Comparing against the target branch means a pull request is judged only on the dependencies it adds or changes, not on everything already in the tree. It also keeps registry requests to a handful. A package counts as changed when its version is new, or when the same version now comes from a different source or with a different integrity hash.

Like a pull request diff, `--base` compares against the point where the current branch split from the ref (the merge base), not the ref's latest commit. If the target branch has moved on since, its newer changes aren't blamed on your branch. In CI the base branch must be fetched with its history, which shallow clones leave out: use `fetch-depth: 0` in GitHub Actions, `GIT_DEPTH: 0` in GitLab CI, or `clone: depth: full` in Bitbucket Pipelines.

**Output is safe to display.** Package names and scripts come from lockfiles and the registry, which other people control. Every output format shows control characters (such as terminal escape sequences and carriage returns) and invisible characters (such as right-to-left overrides) as visible escapes like `\u{1B}`, so a crafted value can't hide a line, fake a result or reorder text in your terminal, CI log or job summary.

Online, deplens downloads each changed package's registry metadata (up to a few megabytes for packages with long histories) and reads the `package.json` inside its tarball, 8 requests at a time. It stops downloading a tarball as soon as that file has been read, which for most packages is within the first few kilobytes. A full scan of a 338-package project took 15 seconds.

**Every report says what it checked**, such as "Install scripts read from the tarballs of 14 packages (what npm ci runs)", and lists anything it couldn't check, with the reason: metadata the registry couldn't provide, a tarball not yet downloadable, or a `package.json` that isn't within the first 5 MB of its tarball. Some packages that ship large platform binaries place it after the binary. A quiet report therefore means "checked", never "didn't look".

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
| DL007 | hidden-install-script | registry and tarball | high (in progress) |
| DL008 | manifest-mismatch | registry and tarball | medium (in progress) |

The test suite includes a scenario for each attack shape deplens is meant to catch, recording what is caught at each threshold, and also the shapes it doesn't catch yet.

DL003 to DL006 (typosquats, recent releases, new publishers and dropped provenance) were retired in December 2026, when deplens narrowed its focus. Their IDs won't be reused.

### DL001 install-script

The package runs a preinstall, install or postinstall script (or builds a native addon). Install scripts run with your permissions as soon as a package is installed, on developer machines and in CI, which makes them the most common way malicious packages run their payload. Many legitimate packages use them to fetch or compile a native binary, so this is `low` on its own.

Online, deplens reads the install scripts from the package's tarball, because that's what `npm ci` runs, and the finding shows the script itself. That also catches a script the registry metadata hides: npm builds the lockfile from that metadata, so such a script never appears in the lockfile. The finding is `high` when:

- **the script is new**: the version published just before had none. Self-spreading attacks republish a victim's other packages with a script added, and legitimate packages rarely add one.
- **the version is fresh**: published less than 3 days ago, so a malicious script hasn't had time to be noticed.

**Offline,** only the lockfile is available, so a script hidden from the registry metadata can't be seen. Run online to catch it. DL007 (in progress) will also name the disguise itself.

### DL002 unusual-source

The package doesn't come from a trusted registry with an integrity hash:

| Source | Severity | Why |
|---|---|---|
| Git repository | medium | No integrity hash, and npm runs the package's `prepare` script while installing it |
| Plain `http://` | high | The download can be altered in transit |
| Another host | high | Whoever controls that server can replace the tarball |
| Registry, but no integrity hash | high | npm can't detect tampering |

Local folders and tarballs (`file:`) are part of your project, so they aren't flagged. If you use a private registry, pass it with `--registry`.

### DL007 hidden-install-script and DL008 manifest-mismatch (in progress)

For each new or changed dependency, deplens will download the tarball, read its `package.json` and compare it with the registry metadata. DL007 reports an install script that differs between the two, and says whether your project has approved that package's scripts: an approval is given for what the registry showed, not for what the tarball runs. DL008 reports dependencies or executables the tarball declares but the registry hides. See [PLAN.md](PLAN.md) for the design and the measurements behind it.

## Portability

deplens is meant to work wherever npm and git do, not only on one hosting service or CI system:

- **The analysis engine** (`analyze()`) works on lockfile text. It doesn't use git and doesn't know which CI runs it.
- **The CLI** uses only the plain `git` command, for `--base`. It works with any git host (GitHub, GitLab, Bitbucket, self-hosted) and any CI that can run Node.js.
- **Platform integrations stay thin.** The GitHub Action ([`action.yml`](action.yml) and [`integrations/github/run.sh`](integrations/github/run.sh)) only maps a pull request to `--base`, writes the report to the job summary and protects the log. Support for another platform should be the same size: a documented pipeline step, and perhaps an output format that platform displays natively. The engine and the rules never need to change.

## Development

```sh
npm ci --ignore-scripts
npm run check    # type-check and run the tests
npm run build    # compile to dist/
```

The tests run the TypeScript sources directly with Node's built-in type stripping, and never touch the network: the registry client is replaced by a fake, and the clock by a fixed date.

The code is organised around one rule: rules are pure functions. The CLI reads the lockfile, `analyze()` parses it, fetches registry metadata through a `RegistryClient` and runs each rule on each package, and the reporters format the result. No rule touches the network, the file system or the clock, so each one is tested with plain objects. A test (`test/architecture.test.ts`) enforces this: it follows every import from `src/rules/`, `src/report/` and the tarball readers (`tar.ts`, `manifest.ts`), transitively, and fails if any of that code can reach the network, the file system, the clock or the process.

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
  manifest.ts       a tarball's package.json → the fields the rules read
  tar.ts            streaming tar reader that finds a tarball's package.json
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
