#!/usr/bin/env bash
# SIE-28: breaking-change check for docs/contracts/openapi.v1.yaml and its
# referenced schema files, via the pinned oasdiff release (Sieu approved
# pinned oasdiff over a hand-rolled comparator -- see
# docs/patterns/openapi-compat-oasdiff.md).
#
# This script does no comparison itself: it only prepares inputs and invokes
# oasdiff, which owns 100% of the breaking-change detection logic.
#
# Remote-reference loading is disallowed *before* redocly ever runs, not by
# an oasdiff or redocly flag: bundling is not network isolation by itself
# (`redocly bundle -d` resolves $refs itself, including a remote one, before
# oasdiff's own --allow-external-refs flag is ever consulted), and oasdiff's
# --allow-external-refs flag does not distinguish a local relative $ref from
# a remote http(s) $ref -- it blocks or allows both identically (verified
# empirically; see the pattern doc). So scripts/check-local-refs.mjs walks
# the real parsed document tree of each spec and rejects any $ref that is
# remote or resolves outside the contract directory, run against both the
# base and head spec before either is handed to `redocly bundle`.
# --allow-external-refs=false is still passed to oasdiff as defense-in-depth
# on the (already ref-free, already ref-checked) bundled document.
#
# Usage:
#   OASDIFF_BIN=/path/to/oasdiff scripts/openapi-compat-check.sh [--base <git-ref-or-sha>]
#     --base defaults to origin/main. Always diffs against
#     git merge-base(<base>, HEAD), so a base branch that moved on after the
#     PR forked doesn't get blamed for changes the PR didn't make.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REDOCLY="$REPO_ROOT/node_modules/.bin/redocly"
OASDIFF="${OASDIFF_BIN:-oasdiff}"
SPEC_RELPATH="docs/contracts/openapi.v1.yaml"
CONTRACT_SUBPATH="docs/contracts"

BASE_REF="origin/main"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base) BASE_REF="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if ! command -v "$OASDIFF" >/dev/null 2>&1; then
  echo "oasdiff not found (looked for '$OASDIFF' on PATH; set OASDIFF_BIN to override)." >&2
  exit 2
fi

MERGE_BASE="$(git -C "$REPO_ROOT" merge-base "$BASE_REF" HEAD)"

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

BASE_DIR="$WORKDIR/base"
mkdir -p "$BASE_DIR"
ARCHIVE_TAR="$WORKDIR/archive.tar"
ARCHIVE_ERR="$WORKDIR/archive.err"
if git -C "$REPO_ROOT" archive "$MERGE_BASE" -- "$CONTRACT_SUBPATH" > "$ARCHIVE_TAR" 2>"$ARCHIVE_ERR"; then
  if ! tar -x -f "$ARCHIVE_TAR" -C "$BASE_DIR"; then
    echo "Failed to extract $CONTRACT_SUBPATH from $MERGE_BASE (tar error) -- failing closed, not reporting a false pass." >&2
    exit 1
  fi
elif grep -q 'did not match any files' "$ARCHIVE_ERR"; then
  # The only case that legitimately means "nothing to compare against":
  # docs/contracts didn't exist yet at this ref (a brand-new contract).
  echo "No contract at $MERGE_BASE to compare against -- treating as a new contract, nothing to check."
  exit 0
else
  echo "git archive of $CONTRACT_SUBPATH at $MERGE_BASE failed -- failing closed, not reporting a false pass:" >&2
  cat "$ARCHIVE_ERR" >&2
  exit 1
fi

BASE_SPEC="$BASE_DIR/$SPEC_RELPATH"
if [[ ! -f "$BASE_SPEC" ]]; then
  echo "No contract at $MERGE_BASE to compare against -- treating as a new contract, nothing to check."
  exit 0
fi

HEAD_SPEC="$REPO_ROOT/$SPEC_RELPATH"

echo "Checking that all \$refs stay repository-local (base) ..."
node "$REPO_ROOT/scripts/check-local-refs.mjs" "$BASE_SPEC"
echo "Checking that all \$refs stay repository-local (head) ..."
node "$REPO_ROOT/scripts/check-local-refs.mjs" "$HEAD_SPEC"

BASE_BUNDLE="$WORKDIR/base-bundled.json"
HEAD_BUNDLE="$WORKDIR/head-bundled.json"
"$REDOCLY" bundle "$BASE_SPEC" --ext json -o "$BASE_BUNDLE" -d
"$REDOCLY" bundle "$HEAD_SPEC" --ext json -o "$HEAD_BUNDLE" -d

echo "Comparing vs merge-base $MERGE_BASE ..."
"$OASDIFF" breaking "$BASE_BUNDLE" "$HEAD_BUNDLE" --allow-external-refs=false --fail-on ERR
