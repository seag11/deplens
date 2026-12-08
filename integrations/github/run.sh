#!/usr/bin/env bash
# Runs deplens for the GitHub Action (action.yml at the repository root).
#
# Inputs arrive as environment variables (DEPLENS_*), never interpolated into
# this script. This file only translates GitHub's concepts for the CLI:
#
#   - the report is also written as Markdown to the job summary;
#   - the scan's output is printed inside a ::stop-commands:: block, GitHub's
#     documented way to log untrusted text: package names and scripts come
#     from other people, and no line of them may be read as a workflow command;
#   - the CLI's exit code is passed through, so --fail-on gates the job.
#
# Exit codes: 0 no findings at or above fail-on, 1 findings, 2 error.

set -euo pipefail

# The deplens checkout this script belongs to: two folders up.
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# Use the job's own Node.js rather than installing one, which would change
# the Node version for every later step in the job.
if ! command -v node >/dev/null 2>&1 ||
  ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)' 2>/dev/null; then
  echo "::error::deplens needs Node.js 22.18 or later. Add actions/setup-node (node-version: 26) before this step."
  exit 2
fi

args=(scan "${DEPLENS_DIR:-.}" --fail-on "${DEPLENS_FAIL_ON:-medium}")
if [[ -n "${DEPLENS_BASE:-}" ]]; then
  args+=(--base "$DEPLENS_BASE")
fi
if [[ "${DEPLENS_OFFLINE:-false}" == "true" ]]; then
  args+=(--offline)
fi
while IFS= read -r registry; do
  registry="${registry//[[:space:]]/}"
  if [[ -n "$registry" ]]; then
    args+=(--registry "$registry")
  fi
done <<<"${DEPLENS_REGISTRIES:-}"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  args+=(--markdown-file "$GITHUB_STEP_SUMMARY")
fi

# A token nobody can predict, so the scan's output can't end the block early.
token="$(node -p 'crypto.randomUUID()')"
echo "::stop-commands::${token}"
set +e
node "$root/src/bin.ts" "${args[@]}"
status=$?
set -e
echo "::${token}::"

# Annotations use only fixed text, never anything from the scan.
if [[ $status -eq 1 ]]; then
  echo "::error::deplens found npm supply chain risks at or above the fail-on threshold. See the job summary or this step's log."
elif [[ $status -ne 0 ]]; then
  echo "::error::deplens couldn't complete the scan. See this step's log."
fi
exit "$status"
