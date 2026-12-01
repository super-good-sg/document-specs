#!/usr/bin/env node
// SIE-28: enforce that every $ref reachable from an OpenAPI entry file stays
// repository-local, before redocly (lint or bundle) ever touches the
// document. Bundling alone is not network isolation: `redocly bundle -d`
// resolves $refs itself, so a remote $ref would be fetched over the network
// during the bundle step, before oasdiff's own --allow-external-refs flag
// is ever consulted.
//
// This walks the real parsed document tree (via js-yaml, already vendored
// transitively through @redocly/cli -- no new dependency added) and
// recursively follows every `$ref` found anywhere in it, the same way a
// real resolver would: splitting file-path from JSON-pointer fragment,
// resolving relative paths against the *referencing* file's own directory
// (not just the entry file's), and recursing into referenced files to catch
// multi-hop chains. It is not a text/URL grep: a `$ref` is only ever
// evaluated where the document structure actually puts one (so a
// description field that happens to mention "https://" is irrelevant), and
// local paths are checked by real path resolution (`path.resolve` +
// `fs.realpathSync`), not string matching, so `../`-style traversal out of
// the allowed root is caught the same way an escaped remote ref is.
//
// A ref is rejected if:
//   - its file part has an explicit URI scheme (http:, https:, data:, ...),
//     including protocol-relative ("//host/path"), or
//   - its file part, once resolved to an absolute path and symlinks
//     resolved, falls outside the allowed root directory, or
//   - its file part does not exist, is not a regular file, or is unreadable.
// A pure JSON-pointer fragment ("#/components/schemas/Foo") is always local
// (same document) and never flagged.
//
// Pure helpers (parseRef, isRemoteRef, findRefs) are exported for testing;
// validateSpecRefs/main() do the real fs work.
//
// Usage: node scripts/check-local-refs.mjs <entry-spec-path> [--root <allowed-root-dir>]
//   --root defaults to the directory containing <entry-spec-path>.

import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/; // e.g. http:, https:, data:, urn:
const PROTOCOL_RELATIVE_RE = /^\/\//; // e.g. //example.com/schema.json

export function parseRef(ref) {
  const hashIndex = ref.indexOf('#');
  const filePart = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : ref.slice(hashIndex);
  return { filePart, fragment };
}

export function isRemoteRef(filePart) {
  return SCHEME_RE.test(filePart) || PROTOCOL_RELATIVE_RE.test(filePart);
}

// Recursively collects every string found under a `$ref` key anywhere in a
// parsed document (object or array), regardless of nesting depth or shape.
export function findRefs(node, found = []) {
  if (Array.isArray(node)) {
    for (const item of node) findRefs(item, found);
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') {
        found.push(value);
      } else {
        findRefs(value, found);
      }
    }
  }
  return found;
}

function loadDocument(filePath) {
  return yaml.load(readFileSync(filePath, 'utf8'));
}

// Walks every local $ref reachable from entryPath, recursing into each
// referenced file's own directory for its own relative refs, and failing on
// the first disallowed ref: remote, outside allowedRoot, or missing/unreadable.
export function validateSpecRefs(entryPath, allowedRoot) {
  const allowedRootReal = realpathSync(allowedRoot);
  const visited = new Set();
  const problems = [];

  function visit(filePath) {
    const real = realpathSync(filePath);
    if (visited.has(real)) return;
    visited.add(real);

    let doc;
    try {
      doc = loadDocument(filePath);
    } catch (err) {
      problems.push(`${filePath}: failed to parse as YAML/JSON (${err.message})`);
      return;
    }

    const dir = path.dirname(filePath);
    for (const ref of findRefs(doc)) {
      const { filePart } = parseRef(ref);
      if (!filePart) continue; // pure "#/..." fragment: same document, always local

      if (isRemoteRef(filePart)) {
        problems.push(`${filePath}: $ref "${ref}" is a remote/external reference, not allowed`);
        continue;
      }

      const resolved = path.resolve(dir, filePart);
      if (!existsSync(resolved)) {
        problems.push(`${filePath}: $ref "${ref}" resolves to "${resolved}", which does not exist`);
        continue;
      }
      let stat;
      let resolvedReal;
      try {
        stat = statSync(resolved);
        resolvedReal = realpathSync(resolved);
      } catch (err) {
        problems.push(`${filePath}: $ref "${ref}" target is unreadable (${err.message})`);
        continue;
      }
      if (!stat.isFile()) {
        problems.push(`${filePath}: $ref "${ref}" resolves to "${resolved}", which is not a regular file`);
        continue;
      }
      if (resolvedReal !== allowedRootReal && !resolvedReal.startsWith(allowedRootReal + path.sep)) {
        problems.push(`${filePath}: $ref "${ref}" resolves to "${resolvedReal}", outside the allowed root "${allowedRootReal}"`);
        continue;
      }

      visit(resolved);
    }
  }

  visit(entryPath);
  return problems;
}

function parseArgs(argv) {
  const positional = [];
  let root;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = argv[++i];
    else positional.push(argv[i]);
  }
  return { entryPath: positional[0], root };
}

function main() {
  const { entryPath, root } = parseArgs(process.argv.slice(2));
  if (!entryPath) {
    console.error('Usage: node scripts/check-local-refs.mjs <entry-spec-path> [--root <allowed-root-dir>]');
    process.exit(2);
  }
  if (!existsSync(entryPath)) {
    console.error(`Entry spec not found: ${entryPath}`);
    process.exit(2);
  }
  const allowedRoot = root ?? path.dirname(entryPath);

  const problems = validateSpecRefs(entryPath, allowedRoot);
  if (problems.length) {
    console.error(`Disallowed $ref(s) found (${problems.length}):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`All $refs reachable from ${entryPath} are repository-local (root: ${allowedRoot}).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
