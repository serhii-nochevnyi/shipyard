'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const scripts = path.resolve(__dirname, '../../plugins/delivery-pipeline/scripts');
const runtimeFile = path.join(scripts, 'epic-runtime.cjs');
const lines = fs.readFileSync(runtimeFile, 'utf8').split('\n');
const lineOf = (pattern, from = 0) => lines.findIndex((line, index) => index >= from && pattern.test(line)) + 1;
const MERGED_EVERY = /info\.members\.every\(id => (?:selectedView|view)\.state\[id\]\?\.status === 'merged'\)/;
const PLAN_GUARD = /grant\.branch && info\.members\.every\(id => view\.state\[id\]\?\.status === 'merged'\)/;

test('enrolled epic: the aggregate exists only after every member merged, and the refusal names it', () => {
  const verify = lineOf(/async function verifyAggregate\(/);
  const refusal = lineOf(/aggregate_membership_unsettled/);
  const planGuard = lineOf(PLAN_GUARD);
  const verifyGuard = lineOf(MERGED_EVERY, verify);
  console.log('PROBE enrolled', JSON.stringify({ verify, refusal, planGuard, verifyGuard }));
  assert.ok(verify > 0 && refusal > verify && verifyGuard === refusal);
  assert.ok(planGuard > 0 && planGuard !== verifyGuard);
  assert.match(lines[refusal - 1], /!info\.members\.every\(id => selectedView\.state\[id\]\?\.status === 'merged'\)\) throw aggregateRefusal\('aggregate_membership_unsettled'/);
  const successorPlan = lineOf(/eligible\.push\(\{ kind: 'action', action: actionFor\(info, 'launch_successor'/);
  assert.ok(successorPlan > 0, 'the successor-planning statement exists');
  assert.ok(planGuard > successorPlan, 'the aggregate branch is planned after successor launches');
});

test('enrolled epic: the runtime exports no aggregate verifier, so the refusal is asserted from source', () => {
  const exported = Object.keys(require(runtimeFile));
  assert.deepEqual(exported.filter(name => /aggregate/i.test(name)), []);
});

test('enrolled epic: no script outside epic-runtime and its runner creates an aggregate PR action', () => {
  const owners = fs.readdirSync(scripts).filter(name => name.endsWith('.cjs'))
    .filter(name => fs.readFileSync(path.join(scripts, name), 'utf8').includes('aggregate_create'));
  assert.deepEqual(owners.sort(), ['epic-runner.cjs', 'epic-runtime.cjs']);
});
