import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseRef, isRemoteRef, findRefs, validateSpecRefs } from './check-local-refs.mjs';

test('parseRef splits file part from fragment', () => {
  assert.deepEqual(parseRef('#/components/schemas/Foo'), { filePart: '', fragment: '#/components/schemas/Foo' });
  assert.deepEqual(parseRef('./foo.json'), { filePart: './foo.json', fragment: '' });
  assert.deepEqual(parseRef('./foo.json#/$defs/bar'), { filePart: './foo.json', fragment: '#/$defs/bar' });
});

test('isRemoteRef flags explicit schemes and protocol-relative, not plain relative paths', () => {
  assert.equal(isRemoteRef('https://example.com/schema.json'), true);
  assert.equal(isRemoteRef('http://example.com/schema.json'), true);
  assert.equal(isRemoteRef('data:application/json,{}'), true);
  assert.equal(isRemoteRef('//example.com/schema.json'), true);
  assert.equal(isRemoteRef('./schema.json'), false);
  assert.equal(isRemoteRef('../schema.json'), false);
  assert.equal(isRemoteRef('/abs/path/schema.json'), false);
});

test('findRefs collects $ref strings at any nesting depth, ignores non-$ref keys', () => {
  const doc = {
    paths: {
      '/a': { get: { responses: { 200: { content: { 'application/json': { schema: { $ref: 'a.json' } } } } } } },
    },
    components: { schemas: { Foo: { properties: { bar: { $ref: '#/components/schemas/Bar' } } } } },
    notARef: '$ref', // a plain string value, not a $ref key -- must not be collected
  };
  assert.deepEqual(findRefs(doc).sort(), ['#/components/schemas/Bar', 'a.json'].sort());
});

test('findRefs ignores $ref values that are not strings', () => {
  assert.deepEqual(findRefs({ $ref: 42 }), []);
});

// ---- validateSpecRefs: real fs integration ------------------------------

function withFixture(files, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'check-local-refs-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(dir, relPath);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('validateSpecRefs: unchanged, additive-friendly local ref is clean', () => {
  withFixture(
    {
      'contracts/entry.yaml': 'paths:\n  /a:\n    get:\n      responses:\n        "200": { content: { application/json: { schema: { $ref: "./local.json" } } } }\n',
      'contracts/local.json': '{"type":"object"}',
    },
    (dir) => {
      const problems = validateSpecRefs(path.join(dir, 'contracts/entry.yaml'), path.join(dir, 'contracts'));
      assert.deepEqual(problems, []);
    }
  );
});

test('validateSpecRefs: pure JSON-pointer fragment is always local, never flagged', () => {
  withFixture(
    { 'contracts/entry.yaml': 'components:\n  schemas:\n    Foo: { $ref: "#/components/schemas/Bar" }\n    Bar: { type: object }\n' },
    (dir) => {
      const problems = validateSpecRefs(path.join(dir, 'contracts/entry.yaml'), path.join(dir, 'contracts'));
      assert.deepEqual(problems, []);
    }
  );
});

test('validateSpecRefs: rejects a remote $ref before any network call would happen', () => {
  withFixture(
    { 'contracts/entry.yaml': 'components:\n  schemas:\n    Foo: { $ref: "https://evil.example.com/schema.json" }\n' },
    (dir) => {
      const problems = validateSpecRefs(path.join(dir, 'contracts/entry.yaml'), path.join(dir, 'contracts'));
      assert.equal(problems.length, 1);
      assert.match(problems[0], /remote\/external reference/);
    }
  );
});

test('validateSpecRefs: rejects a ref that resolves outside the allowed root, even via a real existing file', () => {
  withFixture(
    {
      'contracts/entry.yaml': 'components:\n  schemas:\n    Foo: { $ref: "../outside/escaped.json" }\n',
      'outside/escaped.json': '{"type":"object"}',
    },
    (dir) => {
      const problems = validateSpecRefs(path.join(dir, 'contracts/entry.yaml'), path.join(dir, 'contracts'));
      assert.equal(problems.length, 1);
      assert.match(problems[0], /outside the allowed root/);
    }
  );
});

test('validateSpecRefs: rejects a ref to a nonexistent local file', () => {
  withFixture(
    { 'contracts/entry.yaml': 'components:\n  schemas:\n    Foo: { $ref: "./missing.json" }\n' },
    (dir) => {
      const problems = validateSpecRefs(path.join(dir, 'contracts/entry.yaml'), path.join(dir, 'contracts'));
      assert.equal(problems.length, 1);
      assert.match(problems[0], /does not exist/);
    }
  );
});

test('validateSpecRefs: follows a multi-hop chain of local refs and still enforces the root on the second hop', () => {
  withFixture(
    {
      'contracts/entry.yaml': 'components:\n  schemas:\n    Foo: { $ref: "./mid.json" }\n',
      'contracts/mid.json': '{"$ref": "../outside/escaped.json"}',
      'outside/escaped.json': '{"type":"object"}',
    },
    (dir) => {
      const problems = validateSpecRefs(path.join(dir, 'contracts/entry.yaml'), path.join(dir, 'contracts'));
      assert.equal(problems.length, 1);
      assert.match(problems[0], /outside the allowed root/);
    }
  );
});

test('validateSpecRefs: does not loop forever on a circular local ref', () => {
  withFixture(
    {
      'contracts/a.json': '{"$ref": "./b.json"}',
      'contracts/b.json': '{"$ref": "./a.json"}',
    },
    (dir) => {
      const problems = validateSpecRefs(path.join(dir, 'contracts/a.json'), path.join(dir, 'contracts'));
      assert.deepEqual(problems, []);
    }
  );
});
