'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { suite, test, done, assert } = require(path.join(__dirname, 'assert-harness.cjs'));
const { normalizeAdr, validateAdr, decisionEntries, checkInput, decisionLabels, namedAdrs } = require(path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'adr-ingest.cjs'));

const ADR_INGEST_CLI = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'adr-ingest.cjs');
const ADR_TEMPLATE = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'templates', 'adr', 'ADR.md');

const NESTED = `# ADR-999 — nested decisions

## Status

Accepted

## Context

The parser must preserve the architecture contract.

## Decision

### 1. Keep the source format readable

The source ADR may use a heading per decision.

### 2. Refuse empty decisions

An accepted ADR without decisions must stop ingestion.

## Consequences

### Positive

The planner receives both decisions.

### Negative

The ingest step writes a derived copy.

## Scope fences

### This ADR covers

The Shipyard ingest path.

## Supersession

None.

## Rollout and rollback

Deploy the change in one controlled step.
`;

const FLAT = `# ADR-998 — flat decisions

## Status

Accepted

## Decision

- **D1 — Keep the list:** the parser already reads this shape.
`;

suite('ADR ingest compatibility');

test('flattens nested decisions and preserves consequence and scope content', () => {
  const result = normalizeAdr(NESTED);
  assert.strictEqual(result.changed, true);
  assert.strictEqual(result.decisions, 2);
  assert.ok(result.content.includes('- **1. Keep the source format readable**: The source ADR may use a heading per decision.'));
  assert.ok(result.content.includes('- **Positive**: The planner receives both decisions.'));
  assert.ok(result.content.includes('- **Negative**: The ingest step writes a derived copy.'));
  assert.ok(result.content.includes('## Out of scope'));
  assert.ok(result.content.includes('- **This ADR covers**: The Shipyard ingest path.'));
  assert.ok(result.content.includes('## Plan'));
  assert.ok(!result.content.includes('\n### 1.'));
});

test('keeps an already parser-compatible ADR stable', () => {
  const result = normalizeAdr(FLAT);
  assert.strictEqual(result.changed, false);
  assert.strictEqual(result.decisions, 1);
  assert.strictEqual(result.content, FLAT);
});

test('refuses an ADR with no decision entries', () => {
  const result = normalizeAdr('# ADR-997\n\n## Status\n\nAccepted\n');
  assert.throws(() => validateAdr(result, 'ADR-997.md'), /no decisions/);
});

test('writes normalized copies for the decompose command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-adr-ingest-'));
  const input = path.join(dir, 'ADR-999.md');
  const outputDir = path.join(dir, 'normalized');
  fs.writeFileSync(input, NESTED);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, 'stale.ingest.md'), 'stale');
  const run = spawnSync(process.execPath, [
    path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts', 'adr-ingest.cjs'),
    '--input', input,
    '--output-dir', outputDir,
    '--json',
  ], { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.strictEqual(result[0].decisions, 2);
  assert.ok(fs.existsSync(path.join(outputDir, 'ADR-999.ingest.md')));
  assert.ok(!fs.existsSync(path.join(outputDir, 'stale.ingest.md')));
});

test('checkInput reads and validates without writing any file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-adr-check-'));
  const input = path.join(dir, 'ADR-999.md');
  fs.writeFileSync(input, NESTED);
  const before = fs.readdirSync(dir).sort();
  const result = checkInput(input);
  assert.strictEqual(result.input, input);
  assert.strictEqual(result.decisions, 2);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), before);
});

test('--check exits 0, prints the decision count and leaves a pre-existing ingest file untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-adr-check-'));
  const input = path.join(dir, 'ADR-999.md');
  fs.writeFileSync(input, NESTED);
  const stalePath = path.join(dir, 'ADR-999.ingest.md');
  fs.writeFileSync(stalePath, 'stale');
  const staleBefore = fs.readFileSync(stalePath);
  const before = fs.readdirSync(dir).sort();
  const run = spawnSync(process.execPath, [ADR_INGEST_CLI, '--check', '--input', input], { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
  assert.strictEqual(run.stdout.trim(), `${input}: OK (2 decisions)`);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), before);
  assert.ok(fs.readFileSync(stalePath).equals(staleBefore));
});

test('--check --json prints a JSON array and writes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-adr-check-'));
  const input = path.join(dir, 'ADR-998.md');
  fs.writeFileSync(input, FLAT);
  const before = fs.readdirSync(dir).sort();
  const run = spawnSync(process.execPath, [ADR_INGEST_CLI, '--check', '--json', '--input', input], { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
  assert.deepStrictEqual(JSON.parse(run.stdout), [{ input, decisions: 1 }]);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), before);
});

test('--check exits 1 with the existing no-decisions message', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-adr-check-'));
  const input = path.join(dir, 'ADR-997.md');
  fs.writeFileSync(input, '# ADR-997\n\n## Status\n\nAccepted\n');
  const run = spawnSync(process.execPath, [ADR_INGEST_CLI, '--check', '--input', input], { encoding: 'utf8' });
  assert.strictEqual(run.status, 1);
  assert.ok(/no decisions/.test(run.stderr));
});

test('--check with --output-dir exits 1 with a usage error and writes nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-adr-check-'));
  const input = path.join(dir, 'ADR-999.md');
  fs.writeFileSync(input, NESTED);
  const run = spawnSync(process.execPath, [ADR_INGEST_CLI, '--check', '--input', input, '--output-dir', dir], { encoding: 'utf8' });
  assert.strictEqual(run.status, 1);
  assert.ok(/--check writes nothing/.test(run.stderr));
  assert.deepStrictEqual(fs.readdirSync(dir), ['ADR-999.md']);
});

test('--check with --output exits 1 with a usage error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-adr-check-'));
  const input = path.join(dir, 'ADR-999.md');
  fs.writeFileSync(input, NESTED);
  const run = spawnSync(process.execPath, [ADR_INGEST_CLI, '--check', '--input', input, '--output', path.join(dir, 'out.md')], { encoding: 'utf8' });
  assert.strictEqual(run.status, 1);
  assert.ok(/--check writes nothing/.test(run.stderr));
});

test('the shipped ADR template passes normalizeAdr and validateAdr', () => {
  const source = fs.readFileSync(ADR_TEMPLATE, 'utf8');
  const result = normalizeAdr(source);
  assert.doesNotThrow(() => validateAdr(result, ADR_TEMPLATE));
});

test('the shipped ADR template passes the --check CLI', () => {
  const run = spawnSync(process.execPath, [ADR_INGEST_CLI, '--check', '--input', ADR_TEMPLATE], { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
});

test('decisionEntries returns the nested fixture decisions in order', () => {
  assert.deepStrictEqual(decisionEntries(NESTED), [
    '**1. Keep the source format readable**: The source ADR may use a heading per decision.',
    '**2. Refuse empty decisions**: An accepted ADR without decisions must stop ingestion.',
  ]);
});

test('decisionEntries returns the flat fixture bullets in order', () => {
  assert.deepStrictEqual(decisionEntries(FLAT), [
    '**D1 — Keep the list:** the parser already reads this shape.',
  ]);
});

test('decisionEntries length matches the decision count normalizeAdr reports', () => {
  assert.strictEqual(decisionEntries(NESTED).length, normalizeAdr(NESTED).decisions);
  assert.strictEqual(decisionEntries(FLAT).length, normalizeAdr(FLAT).decisions);
});

const flatAdr = (...bullets) => `# ADR-997 — x\n\n## Decision\n\n${bullets.map((b) => `- ${b}`).join('\n')}\n`;

test('decisionLabels reads flat and nested labels in order', () => {
  assert.deepStrictEqual(decisionLabels(flatAdr('R-1 Models: use two models', 'R-2 Prompts: re-read the step')), ['R-1', 'R-2']);
  const nested = '# ADR-996 — x\n\n## Decision\n\n### R-1 Models\n\nText one.\n\n### R-2 Prompts\n\nText two.\n';
  assert.deepStrictEqual(decisionLabels(nested), ['R-1', 'R-2']);
});

test('decisionLabels de-duplicates and rejects non-labels', () => {
  assert.deepStrictEqual(decisionLabels(flatAdr('R-1 a', 'R-1 b')), ['R-1']);
  assert.deepStrictEqual(decisionLabels(flatAdr('ADR-040 supersedes the older rule')), []);
  assert.deepStrictEqual(decisionLabels(flatAdr('R-1a text')), []);
  assert.deepStrictEqual(decisionLabels(flatAdr('R-10 text')), ['R-10']);
  assert.deepStrictEqual(decisionLabels(flatAdr('**R-12 Decision check**: text')), ['R-12']);
  assert.deepStrictEqual(decisionLabels(NESTED), []);
  assert.deepStrictEqual(decisionLabels(FLAT), []);
});

test('the shipped template is labelled R-1 with one decision', () => {
  const source = fs.readFileSync(ADR_TEMPLATE, 'utf8');
  assert.deepStrictEqual(decisionLabels(source), ['R-1']);
  assert.strictEqual(normalizeAdr(source).decisions, 1);
});

const NAMES = ['ADR-040-x.md', 'ADR-040-DATA-MODEL.md', 'ADR-041-y.md', 'README.md'];

test('namedAdrs resolves one decision record per id', () => {
  const text = 'See ADR-040 and ADR-099 and .planning/architecture/ADR-041-y.md';
  assert.deepStrictEqual(namedAdrs([text], NAMES), {
    candidates: [{ name: 'ADR-040-x.md', id: 'ADR-040' }, { name: 'ADR-041-y.md', id: 'ADR-041' }],
    unresolved: ['ADR-099'],
  });
});

test('namedAdrs adds companions by path, all names, and dedupes ids', () => {
  const comp = namedAdrs(['.planning/architecture/ADR-040-DATA-MODEL.md'], NAMES);
  assert.deepStrictEqual(comp.candidates, [{ name: 'ADR-040-DATA-MODEL.md', id: 'ADR-040' }]);
  const all = namedAdrs(['nothing'], NAMES, { all: true });
  assert.ok(all.candidates.some((c) => c.name === 'README.md' && c.id === null));
  assert.deepStrictEqual(namedAdrs(['nothing'], NAMES), { candidates: [], unresolved: [] });
  assert.strictEqual(namedAdrs(['ADR-040', 'ADR-040'], NAMES).candidates.length, 1);
});

test('namedAdrs reports an absent explicitly named path as unresolved', () => {
  assert.deepStrictEqual(
    namedAdrs(['.planning/architecture/ADR-099-missing.md'], ['ADR-040-x.md']),
    { candidates: [], unresolved: ['ADR-099'] },
  );
  assert.deepStrictEqual(
    namedAdrs(['.planning/architecture/ADR-040-GONE.md'], ['ADR-040-x.md']),
    { candidates: [], unresolved: [] },
  );
});

test('namedAdrs accepts a bare ADR-NNN.md filename', () => {
  assert.deepStrictEqual(namedAdrs(['ADR-040'], ['ADR-040.md']), {
    candidates: [{ name: 'ADR-040.md', id: 'ADR-040' }],
    unresolved: [],
  });
  assert.deepStrictEqual(namedAdrs(['.planning/architecture/ADR-040.md'], ['ADR-040.md']), {
    candidates: [{ name: 'ADR-040.md', id: 'ADR-040' }],
    unresolved: [],
  });
});

test('namedAdrs rejects bad input', () => {
  assert.throws(() => namedAdrs('x', NAMES), TypeError);
  assert.throws(() => namedAdrs([1], NAMES), TypeError);
});

done();
