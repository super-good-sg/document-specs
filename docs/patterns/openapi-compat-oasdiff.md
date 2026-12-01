---
name: openapi-compat-oasdiff
description: document-specs - OpenAPI breaking-change CI check uses a pinned, checksum-verified oasdiff release (not a hand-rolled comparator), fed pre-dereferenced specs so remote $refs are never loaded
approved_date: 2026-11-30
source_repo: document-specs
---

## When to use

CI needs to fail a PR when it introduces a breaking change to
`docs/contracts/openapi.v1.yaml` (or its referenced
`order`/`product`/`contact`/`catalog-item-schema.v1.json` files), compared
against the PR base.

## Pattern

- **oasdiff owns 100% of the breaking-change logic.** Sieu approved a
  pinned, integrity-verified [oasdiff](https://github.com/oasdiff/oasdiff)
  release over an earlier hand-rolled comparator draft (superseded; see git
  history for `openapi-compat-custom-diff.md`). `scripts/openapi-compat-check.sh`
  contains no comparison logic of its own -- it only prepares inputs (git
  archive the merge-base, `redocly bundle -d` both sides) and invokes
  `oasdiff breaking`, propagating its exit code.
- **Pin + verify the binary.** `.github/workflows/openapi-compatibility.yml`
  downloads the exact `oasdiff_<version>_linux_amd64.tar.gz` release asset
  and verifies it with `sha256sum -c` against a SHA-256 hardcoded in the
  workflow. That hash was cross-checked three independent ways before
  pinning: the GitHub API asset `digest` field, the maintainer's own
  `checksums.txt` for the same tag, and a local `shasum` of the actually
  downloaded tarball -- all agreed. Bumping the version means re-doing that
  cross-check and updating both `OASDIFF_VERSION` and `OASDIFF_SHA256` in the
  workflow together.
- **Remote-reference loading is disallowed by a checked resolver that runs
  *before* either redocly or oasdiff ever touches the document -- bundling
  alone is not network isolation.** An earlier version of this pattern
  bundled first and called that sufficient; it wasn't: `redocly bundle -d`
  resolves every `$ref` itself, including a remote one, which means a
  malicious remote `$ref` would already have been fetched over the network
  during the bundle step, before oasdiff's own `--allow-external-refs` flag
  (which also, verified empirically, does not distinguish a local relative
  `$ref` from a remote `http(s)` one -- it blocks or allows both identically)
  is ever consulted. The actual fix is `scripts/check-local-refs.mjs`: it
  parses each spec's real document tree (via `js-yaml`, already vendored
  transitively through `@redocly/cli` -- no new dependency), recursively
  follows every `$ref` found anywhere in it (not a text/URL grep over the raw
  file), and rejects any ref that has an explicit URI scheme or is
  protocol-relative, or whose file part -- after real `path.resolve` +
  `fs.realpathSync`, not string matching -- falls outside the contract
  directory (so `../`-style escapes are caught the same way a remote ref is)
  or doesn't exist/isn't a regular file. This runs against both the base and
  head spec, before either is handed to `redocly bundle` (in
  `openapi-compat-check.sh`) or `redocly lint` (chained into the
  `lint:openapi` npm script). `--allow-external-refs=false` is still passed
  to oasdiff afterwards, as defense-in-depth on an already-checked,
  already-ref-free bundle, not as the actual enforcement mechanism.
- **Known gap, no custom fallback for it:** this is a hand-written resolver,
  not oasdiff/redocly functionality -- oasdiff has no flag, and redocly has
  no documented option, to allow local-file `$ref`s while blocking only
  network ones, so there was no existing tool to delegate this specific
  check to. The resolver's scope is deliberately narrow (walk `$ref`s,
  classify remote vs. local, enforce a directory boundary) so it stays
  reviewable, and it does not attempt to replace or duplicate oasdiff's
  breaking-change detection.

- **Archive/extraction failures fail closed, not open.** Getting the base
  spec out of git (`git archive <merge-base> -- docs/contracts | tar -x`)
  originally treated *any* failure -- bad ref, corrupt tar, disk error, as
  well as the one legitimate case (the contract didn't exist yet at that
  ref) -- as "nothing to compare, pass." That's a false pass on a real
  failure. `git archive`'s own stderr distinguishes the legitimate case with
  a specific, stable message (`fatal: pathspec '...' did not match any
  files`, verified empirically); `openapi-compat-check.sh` now captures
  `git archive`'s and `tar`'s exit codes separately, matches only that exact
  message to treat it as "new contract, nothing to check" (exit 0), and
  fails closed (exit 1, printing the real stderr) on everything else,
  including a tar extraction error.

## Verification performed (SIE-28, two passes)

Ran the shipped `scripts/openapi-compat-check.sh` (via `OASDIFF_BIN=<pinned
binary> bash scripts/openapi-compat-check.sh --base HEAD`) against the real
contract, covering:
- **Unchanged** -- `No changes detected`, exit 0.
- **Additive** (new optional `ContactCreate.notes` field) -- `No breaking
  changes to report, but the specs are different`, exit 0.
- **Removed operation** (`DELETE /contacts/{id}`) -- `error
  [api-removed-without-deprecation] ... API removed without deprecation`,
  exit 1.
- **Referenced-schema-only breaking change** (`order-schema.v1.json`:
  dropped `total` from `required`, no edit to `openapi.v1.yaml` itself) --
  caught as `response-property-became-optional` across every operation
  embedding the Order schema (`POST /orders`, `GET/PATCH /orders/{id}`,
  `POST /orders/{id}/confirm`, `GET /orders`, `POST /media`, `GET /jobs/{id}`
  via its `oneOf`/`allOf` branches), exit 1 -- this is strictly more
  thorough than the superseded custom comparator, which treated
  `oneOf`/`allOf` branches as opaque.
- **Remote `$ref` injected into the head contract** -- rejected by
  `check-local-refs.mjs` before `redocly bundle` ever ran (so no network
  call could have happened), exit 1.
- **Out-of-tree local `$ref`** (pointing at a real file outside
  `docs/contracts/`) -- rejected by the "outside the allowed root" check,
  exit 1 -- confirmed distinct from the "file doesn't exist" case by using a
  target that genuinely exists on disk.
- **Genuine `git archive` failure** (invalid base ref) -- fails closed
  (non-zero exit, real git error surfaced), not a false "nothing to
  compare" pass.
- 11 focused `node:test` unit tests for the resolver
  (`scripts/check-local-refs.test.mjs`) cover: fragment-only refs, plain
  local refs, remote/protocol-relative refs, path-traversal escapes (both
  "file exists but is outside root" and "file missing" as distinct
  outcomes), multi-hop local ref chains, and circular-ref termination.

## Notes

The custom-comparator approach (`openapi-compat-custom-diff.md`,
SIE-28 first pass) is superseded by this one. Sieu's instruction was explicit:
pin oasdiff, don't keep the hand-rolled diff. The earlier pattern file is
removed in the same change that adds this one.

A second pass closed two gaps in the first oasdiff-pinning implementation:
bundling was mistaken for network isolation (fixed by `check-local-refs.mjs`
running before either `redocly bundle` or `redocly lint`), and the git
archive/tar error branch reported a false pass on any extraction failure,
not just a genuinely new contract (fixed by matching git's specific "did not
match any files" message rather than treating all failures alike).
