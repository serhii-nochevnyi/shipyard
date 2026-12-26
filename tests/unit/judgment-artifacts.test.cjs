'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { suite, test, done, assert } = require('./assert-harness.cjs');
const { createDurableRecorder, createDispatchBoundary } = require('../../plugins/delivery-pipeline/scripts/dispatch-boundary.cjs');
const roleArtifact = require('../../plugins/delivery-pipeline/scripts/role-artifact.cjs');

function retainPlanningInput(f, input, planningRoot = f.root, repo = null) {
  return require('../fixtures/code-review/artifact-fixture.cjs').retainPlanningInput(f, input, planningRoot, repo);
}

function withOriginalPlanning(f) {
  const input = f.input;
  f.input = (...args) => retainPlanningInput(f, input(...args));
  return f;
}

function sealedReviewHistory(f, dispatchId) {
  const records = roleArtifact.priorCodeReviewVerdicts({ worktreePath: f.root, graphDir: f.graphDir,
    repository: require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs').repositoryIdentity(f.root),
    phaseDir: f.phase });
  const original = records.find(record => record.dispatch_id === dispatchId);
  assert(original && original.answer_authenticated);
  return original;
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
}

function receiptFor(resolution) {
  const launchId = `judgment-launch-${resolution.dispatch_id}`;
  return {
    receipt_type: 'adr-014.application',
    runtime: resolution.runtime,
    role: resolution.role,
    dispatch_id: resolution.dispatch_id,
    launch_id: launchId,
    requested_model: resolution.requested_model,
    requested_effort: resolution.requested_effort,
    applied_model: resolution.model,
    applied_effort: resolution.effort,
    observed_model: resolution.model,
    observed_effort: resolution.effort,
    policy_hash: resolution.policy_hash,
    compliance: 'verified',
    compliance_proof: {
      status: 'verified',
      boundary: 'adr-014.dispatch-boundary',
      policy_hash: resolution.policy_hash,
      dispatch_id: resolution.dispatch_id,
      launch_id: launchId,
    },
  };
}

function fakeAdapter() {
  return {
    launch: (resolution) => receiptFor(resolution),
  };
}

const INTEGRATION_PHASE = '33-reduce-orchestration-context-and-transfer-sessions-safely';

function roundSubject(ticketSet) {
  return `round:${crypto.createHash('sha256').update(JSON.stringify(ticketSet)).digest('hex')}`;
}

function phaseSubject(root, ticketSet) {
  const common = git(root, ['rev-parse', '--git-common-dir']);
  const repository = fs.realpathSync(path.resolve(root, common));
  const ticketSetDigest = crypto.createHash('sha256').update(JSON.stringify(ticketSet)).digest('hex');
  return `phase=${INTEGRATION_PHASE};repository=${repository};tickets=${ticketSetDigest}`;
}

function integrationEvidencePath(root) {
  return path.join(root, '.planning', 'phases', INTEGRATION_PHASE, 'INTEGRATION.md');
}

function fixture(role, boundaryTicket) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-judgment-artifact-'));
  git(root, ['init', '--quiet', '--initial-branch=main']);
  git(root, ['config', 'user.email', 'judgment-artifact@example.test']);
  git(root, ['config', 'user.name', 'Judgment Artifact Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
  git(root, ['add', 'base.txt']);
  git(root, ['commit', '--quiet', '-m', 'judgment artifact base']);
  git(root, ['update-ref', 'refs/remotes/origin/main', git(root, ['rev-parse', 'main'])]);
  const branchName = `ticket/${role}-fixture`;
  git(root, ['switch', '--quiet', '-c', branchName]);
  fs.writeFileSync(path.join(root, 'change.txt'), 'change\n');
  git(root, ['add', 'change.txt']);
  git(root, ['commit', '--quiet', '-m', 'judgment artifact change']);

  const recorder = createDurableRecorder(path.join(root, 'receipts'));
  const boundary = createDispatchBoundary({
    adapters: { claude: fakeAdapter() },
    recorder,
  });
  const ticket = typeof boundaryTicket === 'function' ? boundaryTicket(root) : boundaryTicket;
  const dispatch = boundary.dispatch(
    { runtime: 'claude', role, signals: {} },
    { ticket, ...(role === 'pr-sentinel' ? { subject_kind: 'round' } : {}) },
  );
  return { root, recorder, dispatch, boundaryTicket: ticket, branchName };
}

function revision(root) {
  const head = git(root, ['rev-parse', 'HEAD']);
  const headTree = git(root, ['rev-parse', 'HEAD^{tree}']);
  const base = git(root, ['rev-parse', 'main']);
  const baseTree = git(root, ['rev-parse', `${base}^{tree}`]);
  const mergeBase = git(root, ['merge-base', 'main', 'HEAD']);
  const mergeBaseTree = git(root, ['rev-parse', `${mergeBase}^{tree}`]);
  return { head, headTree, base, baseTree, mergeBase, mergeBaseTree };
}

function evidence(root, name, text) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}\n`, 'utf8');
  return file;
}

function archResult(root, ticket, extra = {}) {
  const identity = revision(root);
  return {
    id: ticket,
    pr: 404,
    verdict: 'violation',
    head: identity.head,
    base_tree: identity.mergeBaseTree,
    blocking_count: 1,
    summary: 'summary deliberately capped while the complete blocker remains archived '.repeat(8),
    findings: [{
      id: 'late-blocker',
      type: 'violation',
      adr: 'ADR-014',
      section: '§4 mandatory dispatch boundary',
      file: 'plugins/delivery-pipeline/scripts/role-artifact.cjs',
      line: 44,
      hunk: 'role-artifact.cjs:44',
      remediation: 'validate the complete finding index before writing the conform trailer',
      summary: 'blocker beyond the bounded synopsis',
    }],
    ...extra,
  };
}

function sealInput(fixtureValue, result, extra = {}) {
  const role = extra.role || 'arch-review';
  let defaultPr;
  if (role === 'arch-review') {
    defaultPr = extra.pr;
    if (defaultPr === undefined && result && result.pr !== undefined) defaultPr = result.pr;
    if (defaultPr === undefined) defaultPr = 404;
  }
  return {
    worktreePath: fixtureValue.root,
    role,
    ticket: fixtureValue.boundaryTicket,
    base: 'main',
    recorder: fixtureValue.recorder,
    dispatchId: fixtureValue.dispatch.receipt.dispatch_id,
    ...(defaultPr === undefined ? {} : { pr: defaultPr }),
    result,
    ...extra,
  };
}

suite('judgment artifacts — complete evidence at the consuming boundary');

test('architecture conform/violation results retain every blocker and exact reviewed tree', () => {
  const value = fixture('arch-review', 'T-33-04-arch');
  try {
    const result = archResult(value.root, value.boundaryTicket);
    assert.throws(
      () => roleArtifact.seal(sealInput(value, {
        ...result,
        verdict: 'conform',
        blocking_count: 0,
        summary: 'the synopsis omits the late blocker '.repeat(100),
      }, {
        role: 'arch-review',
        evidencePath: evidence(value.root, '.shipyard-arch-review-evidence.md', 'complete evidence with a late blocker'),
      })),
      (error) => error && error.code === 'JUDGMENT_COUNT_MISMATCH',
    );
    const sealed = roleArtifact.seal(sealInput(value, result, {
      role: 'arch-review',
      ticket: value.boundaryTicket,
      evidencePath: evidence(value.root, '.shipyard-arch-review-evidence.md', [
        'Command: gh pr diff 404 --repo example/shipyard',
        'Path: plugins/delivery-pipeline/scripts/role-artifact.cjs:44',
        'ADR-014 §4 violation; remediation: validate the complete finding index.',
      ].join('\n')),
    }));
    assert.equal(sealed.envelope.verdict, 'violation');
    assert.equal(sealed.envelope.blocking_count, 1);
    assert.equal(sealed.envelope.finding_count, 1);
    assert.equal(sealed.envelope.reviewed_head, result.head);
    assert.equal(sealed.envelope.reviewed_base_tree, result.base_tree);
    assert.ok(sealed.findings_index);

    const read = roleArtifact.read({
      ...sealInput(value, undefined, {
        role: 'arch-review',
        ticket: value.boundaryTicket,
        artifactPath: sealed.artifact_ref,
        artifactDigest: sealed.artifact_digest,
      }),
    });
    assert.equal(read.findings.findings[0].remediation, result.findings[0].remediation);
    assert.match(read.evidence, /complete finding index/);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('an architecture violation may carry a validated fix ticket and an adr-outdated finding may not', () => {
  const value = fixture('arch-review', 'T-58-26-arch-fix-ticket');
  try {
    const result = archResult(value.root, value.boundaryTicket);
    const opts = {
      role: 'arch-review',
      evidencePath: evidence(value.root, '.shipyard-arch-review-evidence.md', 'Command: gh pr diff 404\nPath: x.cjs:44'),
    };
    const ticket = {
      title: 'Repair the violation',
      scope: 'validate the complete finding index',
      files: ['plugins/delivery-pipeline/scripts/x.cjs'],
      decision: { touches: [{ adr: 'ADR-014', label: 'R-4' }], changes: 'none' },
    };
    const withTicket = (fixTicket) => ({ ...result, findings: [{ ...result.findings[0], fix_ticket: fixTicket }] });
    const refuses = (res, code, ...patterns) => assert.throws(
      () => roleArtifact.seal(sealInput(value, res, opts)),
      (error) => error && error.code === code && patterns.every((pattern) => pattern.test(error.message)),
    );

    refuses(withTicket({ ...ticket, files: [] }), 'INCOMPLETE_FINDING', /fix_ticket\.files/);
    refuses(withTicket({ ...ticket, decision: { touches: [], changes: 'maybe' } }), 'INCOMPLETE_FINDING', /fix_ticket\.decision/);
    refuses({
      ...result,
      verdict: 'adr-outdated',
      findings: [{
        id: 'outdated', type: 'adr-outdated', adr: 'ADR-014', decision: '§4', reality: 'the code moved',
        human_decision: 'amend the ADR?', summary: 'outdated decision', fix_ticket: ticket,
      }],
    }, 'INVALID_RESULT', /adr-outdated/, /fix_ticket/);
    refuses({
      ...result,
      verdict: 'conform',
      blocking_count: 0,
      findings: [{ id: 'note', type: 'informational', blocking: false, summary: 'a note', fix_ticket: ticket }],
    }, 'INVALID_RESULT', /only valid on a fix-ticket finding/);

    const sealed = roleArtifact.seal(sealInput(value, withTicket(ticket), opts));
    const read = roleArtifact.read(sealInput(value, undefined, {
      role: 'arch-review',
      artifactPath: sealed.artifact_ref,
      artifactDigest: sealed.artifact_digest,
    }));
    assert.deepEqual(read.findings.findings[0].fix_ticket, ticket);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('architecture evidence without the reviewed head or merge-base tree cannot be sealed', () => {
  const value = fixture('arch-review', 'T-33-04-arch-missing-revision');
  try {
    const result = archResult(value.root, value.boundaryTicket, { head: undefined });
    assert.throws(
      () => roleArtifact.seal(sealInput(value, result, {
        role: 'arch-review',
        evidencePath: evidence(value.root, '.shipyard-arch-review-evidence.md', 'complete evidence'),
      })),
      (error) => error && error.code === 'MISSING_REVIEWED_REVISION',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('judgment preparation rotates stale role evidence before a fresh dispatch result', () => {
  const value = fixture('arch-review', 'T-33-04-arch-rotation');
  try {
    const evidencePath = evidence(value.root, '.shipyard-arch-review-evidence.md', 'evidence from an earlier attempt');
    const prepared = roleArtifact.prepareRoleArtifact({
      worktreePath: value.root,
      role: 'arch-review',
    });
    assert.equal(prepared.path, path.join(fs.realpathSync(value.root), path.basename(evidencePath)));
    assert.equal(prepared.cleared, true);
    assert.equal(fs.existsSync(evidencePath), false);
    assert.throws(
      () => roleArtifact.seal(sealInput(value, archResult(value.root, value.boundaryTicket), {
        role: 'arch-review',
        evidencePath,
      })),
      (error) => error && error.code === 'MISSING_ARTIFACT',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('a conform architecture judgment cannot hide a non-blocking ADR finding', () => {
  const value = fixture('arch-review', 'T-33-04-arch-nonblocking');
  try {
    const result = archResult(value.root, value.boundaryTicket, {
      verdict: 'conform',
      blocking_count: 0,
      findings: [{
        id: 'informational-violation',
        type: 'violation',
        blocking: false,
        adr: 'ADR-014',
        section: '§4 mandatory dispatch boundary',
        file: 'plugins/delivery-pipeline/scripts/role-artifact.cjs',
        line: 44,
        hunk: 'role-artifact.cjs:44',
        remediation: 'retain the finding instead of reporting conform',
        summary: 'non-blocking finding still records an ADR violation',
      }],
    });
    assert.throws(
      () => roleArtifact.seal(sealInput(value, result, {
        role: 'arch-review',
        evidencePath: evidence(value.root, '.shipyard-arch-review-evidence.md', 'complete evidence'),
      })),
      (error) => error && error.code === 'JUDGMENT_OUTCOME_MISMATCH',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('a conform architecture judgment can retain an unknown type as an informational note', () => {
  const value = fixture('arch-review', 'T-33-04-arch-conform-unknown-note');
  try {
    const result = archResult(value.root, value.boundaryTicket, {
      verdict: 'conform',
      blocking_count: 0,
      findings: [{ id: 'F1', type: 'future-review-signal', summary: 'unrecognized but informational' }],
    });
    const sealed = roleArtifact.seal(sealInput(value, result, {
      role: 'arch-review',
      evidencePath: evidence(value.root, '.shipyard-arch-review-evidence.md', 'complete evidence'),
    }));
    assert.equal(sealed.envelope.verdict, 'conform');
    assert.equal(sealed.envelope.outcome, 'conform');
    assert.equal(sealed.envelope.blocking_count, 0);
    assert.equal(sealed.envelope.finding_count, 1);

    const read = roleArtifact.read(sealInput(value, undefined, {
      role: 'arch-review',
      ticket: value.boundaryTicket,
      artifactPath: sealed.artifact_ref,
      artifactDigest: sealed.artifact_digest,
    }));
    assert.deepEqual(read.findings.findings[0], {
      id: 'F1',
      type: 'informational',
      summary: 'unrecognized but informational',
      original_type: 'future-review-signal',
      blocking: false,
    });
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('a known informational or note finding cannot forge original_type under conform', () => {
  for (const type of ['informational', 'note']) {
    const value = fixture('arch-review', `T-33-04-arch-forged-original-${type}`);
    try {
      const result = archResult(value.root, value.boundaryTicket, {
        verdict: 'conform',
        blocking_count: 0,
        findings: [{
          id: 'F1', type, blocking: false, summary: 'known informational finding', original_type: 'future-review-signal',
        }],
      });
      assert.throws(
        () => roleArtifact.seal(sealInput(value, result, {
          role: 'arch-review',
          evidencePath: evidence(value.root, '.shipyard-arch-review-evidence.md', 'complete evidence'),
        })),
        (error) => error && error.code === 'JUDGMENT_OUTCOME_MISMATCH',
      );
    } finally {
      fs.rmSync(value.root, { recursive: true, force: true });
    }
  }
});

test('a sentinel round is bound to its complete guarded ticket set, not one fabricated ticket', () => {
  const tickets = [
    { id: 'T-33-A', pr: 501, head: 'a'.repeat(40), base: 'epic/33' },
    { id: 'T-33-B', pr: 502, head: 'b'.repeat(40), base: 'epic/33' },
  ];
  const value = fixture('pr-sentinel', roundSubject(tickets));
  try {
    const result = {
      outcome: 'clear',
      blocking_count: 0,
      summary: 'guard completed the deterministic live duties',
      ticket_set: tickets,
      performed: [
        { ticket: 'T-33-A', duty: 'wait-ci', status: 'handed-back' },
        { ticket: 'T-33-B', duty: 'undraft', status: 'complete' },
      ],
      refused: [],
    };
    const sealed = roleArtifact.seal(sealInput(value, result, {
      role: 'pr-sentinel',
      ticketSet: tickets,
      evidencePath: evidence(value.root, '.shipyard-sentinel-evidence.md', 'every live duty was checked'),
    }));
    assert.match(sealed.envelope.subject, /^round:/);
    assert.equal(sealed.envelope.performed_count, 2);
    assert.equal(sealed.envelope.refused_count, 0);
    assert.equal(sealed.envelope.blocking_count, 0);
    assert.ok(sealed.envelope.duties_index);
    assert.deepStrictEqual(sealed.findings_index, sealed.envelope.findings_index);

    const missingTicket = { ...result, performed: [result.performed[0]] };
    assert.throws(
      () => roleArtifact.seal(sealInput(value, missingTicket, {
        role: 'pr-sentinel',
        ticketSet: tickets,
        evidencePath: path.join(value.root, '.shipyard-sentinel-evidence.md'),
      })),
      (error) => error && error.code === 'INCOMPLETE_DUTY_SET',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('a sentinel result that omits or forges its ticket set seals the host-supplied membership', () => {
  const tickets = [{ id: 'T-33-A', pr: 503, head: 'c'.repeat(40), base: 'epic/33' }];
  const value = fixture('pr-sentinel', roundSubject(tickets));
  try {
    const result = { outcome: 'clear', blocking_count: 0, summary: 'guard completed the deterministic live duties',
      performed: [{ ticket: 'T-33-A', duty: 'wait-ci', status: 'complete' }], refused: [] };
    const seal = changed => roleArtifact.seal(sealInput(value, { ...result, ...changed }, { role: 'pr-sentinel', ticketSet: tickets,
      evidencePath: evidence(value.root, '.shipyard-sentinel-evidence.md', 'every live duty was checked') }));
    const omitted = seal({});
    const forged = seal({ ticket_set: [{ id: 'T-99-X', pr: 1 }], ticket_set_digest: 'f'.repeat(64) });
    const echoed = seal({ ticket_set: tickets });
    const aliased = seal({ ticketSet: [{ id: 'T-99-X', pr: 1 }], ticketSetDigest: 'f'.repeat(64) });
    assert.equal(forged.artifact_digest, omitted.artifact_digest);
    assert.equal(aliased.artifact_digest, omitted.artifact_digest);
    assert.equal(echoed.artifact_digest, omitted.artifact_digest);
    assert.equal(omitted.envelope.ticket_set_digest, crypto.createHash('sha256').update(JSON.stringify(tickets)).digest('hex'));
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

for (const bad of [null, undefined])
test('a sealed judgment without a result object is refused with its coded error: ' + bad, () => {
  const tickets = [{ id: 'T-33-A', pr: 503, head: 'c'.repeat(40), base: 'epic/33' }];
  const value = fixture('pr-sentinel', roundSubject(tickets));
  try {
    assert.throws(() => roleArtifact.seal(sealInput(value, bad, { role: 'pr-sentinel', ticketSet: tickets,
      evidencePath: evidence(value.root, '.shipyard-sentinel-evidence.md', 'complete') })), { code: 'INVALID_RESULT' });
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('sentinel surplus duties and refused gates cannot be presented as a clear round', () => {
  const tickets = [{ id: 'T-33-A', pr: 503, head: 'c'.repeat(40), base: 'epic/33' }];
  const value = fixture('pr-sentinel', roundSubject(tickets));
  try {
    const result = {
      outcome: 'clear',
      blocking_count: 0,
      summary: 'false clear',
      ticket_set: tickets,
      performed: [{ ticket: 'T-33-X', duty: 'merge', status: 'complete' }],
      refused: [],
    };
    assert.throws(
      () => roleArtifact.seal(sealInput(value, result, {
        role: 'pr-sentinel',
        ticketSet: tickets,
        evidencePath: evidence(value.root, '.shipyard-sentinel-evidence.md', 'complete'),
      })),
      (error) => error && error.code === 'JUDGMENT_IDENTITY_MISMATCH',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('a sentinel round authenticates its ticket-set digest and allows separate duties per ticket', () => {
  const tickets = [{ id: 'T-33-A', pr: 504, head: 'd'.repeat(40), base: 'epic/33' }];
  const value = fixture('pr-sentinel', roundSubject(tickets));
  try {
    const result = {
      outcome: 'clear',
      blocking_count: 0,
      summary: 'all duties completed',
      ticket_set: tickets,
      performed: [
        { ticket: 'T-33-A', duty: 'wait-ci', status: 'complete' },
        { ticket: 'T-33-A', duty: 'undraft', status: 'complete' },
      ],
      refused: [],
    };
    const sealed = roleArtifact.seal(sealInput(value, result, {
      role: 'pr-sentinel',
      ticketSet: tickets,
      evidencePath: evidence(value.root, '.shipyard-sentinel-evidence.md', 'complete evidence'),
    }));
    assert.equal(sealed.envelope.performed_count, 2);

    const duplicateDuty = {
      ...result,
      performed: [result.performed[0], { ...result.performed[0] }],
    };
    assert.throws(
      () => roleArtifact.seal(sealInput(value, duplicateDuty, {
        role: 'pr-sentinel',
        ticketSet: tickets,
        evidencePath: path.join(value.root, '.shipyard-sentinel-evidence.md'),
      })),
      (error) => error && error.code === 'DUPLICATE_DUTY',
    );

    const refusedStatusInPerformed = {
      ...result,
      performed: [{ ticket: 'T-33-A', duty: 'wait-ci', status: 'refused' }],
    };
    assert.throws(
      () => roleArtifact.seal(sealInput(value, refusedStatusInPerformed, {
        role: 'pr-sentinel',
        ticketSet: tickets,
        evidencePath: path.join(value.root, '.shipyard-sentinel-evidence.md'),
      })),
      (error) => error && error.code === 'INCOMPLETE_DUTY',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('a sentinel receipt for another round cannot seal this ticket set', () => {
  const tickets = [{ id: 'T-33-A', pr: 505, head: 'e'.repeat(40), base: 'epic/33' }];
  const value = fixture('pr-sentinel', `round:${'0'.repeat(64)}`);
  try {
    const result = {
      outcome: 'clear',
      blocking_count: 0,
      summary: 'wrong round',
      ticket_set: tickets,
      performed: [{ ticket: 'T-33-A', duty: 'wait-ci', status: 'complete' }],
      refused: [],
    };
    assert.throws(
      () => roleArtifact.seal(sealInput(value, result, {
        role: 'pr-sentinel',
        ticketSet: tickets,
        evidencePath: evidence(value.root, '.shipyard-sentinel-evidence.md', 'complete evidence'),
      })),
      (error) => error && error.code === 'JUDGMENT_IDENTITY_MISMATCH',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('integrator preserves human-review-required findings and rejects duplicate or tampered delivery', () => {
  const tickets = ['T-33-01', 'T-33-02', 'T-33-03'];
  const value = fixture('integrator', (root) => phaseSubject(root, tickets));
  try {
    const identity = revision(value.root);
    const prepared = roleArtifact.prepareRoleArtifact({
      worktreePath: value.root,
      role: 'integrator',
      phase: INTEGRATION_PHASE,
    });
    assert.equal(prepared.path, path.join(
      fs.realpathSync(value.root),
      '.planning', 'phases', INTEGRATION_PHASE, 'INTEGRATION.md',
    ));
    const integrationPath = evidence(value.root, path.relative(value.root, integrationEvidencePath(value.root)), [
      '# Integration judgment',
      'Outcome: human-review-required',
      'Question: approve the retained live gate before phase completion.',
    ].join('\n'));
    const result = {
      outcome: 'human-review-required',
      head: identity.head,
      head_tree: identity.headTree,
      base: identity.base,
      base_tree: identity.baseTree,
      ticket_set: tickets,
      ticket_set_digest: crypto.createHash('sha256').update(JSON.stringify(tickets)).digest('hex'),
      blocking_count: 1,
      summary: 'human judgment remains required',
      findings: [{
        id: 'human-question-1',
        type: 'human-question',
        question: 'Should the phase land with the mandatory live gate retained?',
        evidence: '.planning/phases/33-reduce-orchestration-context-and-transfer-sessions-safely/INTEGRATION.md:3',
        summary: 'phase completion needs a human decision',
      }],
    };
    assert.throws(
      () => roleArtifact.seal(sealInput(value, {
        ...result,
        outcome: 'passed',
        blocking_count: 0,
        finding_count: 0,
        findings: [{ ...result.findings[0], id: 'surplus-finding' }],
      }, {
        role: 'integrator',
        phase: INTEGRATION_PHASE,
        ticketSet: tickets,
        evidencePath: integrationPath,
      })),
      (error) => error && error.code === 'JUDGMENT_COUNT_MISMATCH',
    );
    const sealed = roleArtifact.seal(sealInput(value, result, {
      role: 'integrator',
      phase: INTEGRATION_PHASE,
      ticketSet: tickets,
      evidencePath: integrationPath,
    }));
    assert.equal(sealed.envelope.outcome, 'human-review-required');
    assert.equal(sealed.envelope.blocking_count, 1);
    assert.equal(sealed.envelope.finding_count, 1);
    assert.equal(sealed.envelope.ticket_set_digest, result.ticket_set_digest);
    assert.equal(sealed.envelope.reviewed_head, identity.head);
    assert.equal(sealed.envelope.reviewed_base_tree, identity.baseTree);

    const substitutedTickets = ['T-33-01', 'T-33-02'];
    assert.throws(
      () => roleArtifact.seal(sealInput(value, {
        ...result,
        ticket_set: substitutedTickets,
        ticket_set_digest: crypto.createHash('sha256').update(JSON.stringify(substitutedTickets)).digest('hex'),
      }, {
        role: 'integrator',
        phase: INTEGRATION_PHASE,
        ticketSet: substitutedTickets,
        evidencePath: integrationPath,
      })),
      (error) => error && error.code === 'JUDGMENT_IDENTITY_MISMATCH',
    );

    const duplicate = roleArtifact.seal(sealInput(value, { ...result, ticket_set_digest: '0'.repeat(64) }, {
      role: 'integrator',
      phase: INTEGRATION_PHASE,
      ticketSet: tickets,
      evidencePath: integrationPath,
    }));
    assert.equal(duplicate.artifact_digest, sealed.artifact_digest);

    fs.appendFileSync(integrationPath, '\nchanged after judgment\n');
    assert.throws(
      () => roleArtifact.validate({
        ...sealInput(value, undefined, {
          role: 'integrator',
          phase: INTEGRATION_PHASE,
          ticketSet: tickets,
          artifactPath: sealed.artifact_ref,
          artifactDigest: sealed.artifact_digest,
        }),
      }),
      (error) => error && error.code === 'ARTIFACT_DIGEST_MISMATCH',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('integrator findings state the ticket and fix_ticket contract with a named remedy', () => {
  const tickets = ['T-33-01'];
  const value = fixture('integrator', (root) => phaseSubject(root, tickets));
  try {
    const identity = revision(value.root);
    const integrationPath = evidence(value.root, path.relative(value.root, integrationEvidencePath(value.root)), 'complete integration evidence');
    const base = {
      outcome: 'needs-fix',
      head: identity.head,
      head_tree: identity.headTree,
      base: identity.base,
      base_tree: identity.baseTree,
      ticket_set: tickets,
      ticket_set_digest: crypto.createHash('sha256').update(JSON.stringify(tickets)).digest('hex'),
      blocking_count: 1,
      summary: 'fix required',
    };
    const sealOpts = { role: 'integrator', phase: INTEGRATION_PHASE, ticketSet: tickets, evidencePath: integrationPath };

    assert.throws(
      () => roleArtifact.seal(sealInput(value, {
        ...base,
        findings: [{ id: 'F1', type: 'fix-ticket', blocking: true, summary: 'seam' }],
      }, sealOpts)),
      (error) => error && error.code === 'INCOMPLETE_FINDING' && /fix_ticket is required/.test(error.message),
    );

    assert.throws(
      () => roleArtifact.seal(sealInput(value, {
        ...base,
        findings: [{ id: 'F1', type: 'fix-ticket', blocking: true, summary: 'seam',
          fix_ticket: { title: 'Fix title', scope: 'scope text', files: [] } }],
      }, sealOpts)),
      (error) => error && error.code === 'INCOMPLETE_FINDING' && /fix_ticket\.files/.test(error.message),
    );

    assert.throws(
      () => roleArtifact.seal(sealInput(value, {
        ...base,
        findings: [{ id: 'F1', type: 'informational', blocking: true, summary: 'seam', ticket: 42 }],
      }, sealOpts)),
      (error) => error && error.code === 'INVALID_RESULT' && /\.ticket is a number/.test(error.message) && /remedy:/.test(error.message),
    );

    assert.throws(
      () => roleArtifact.seal(sealInput(value, {
        ...base,
        findings: [{ id: 'F1', type: 'informational', blocking: true, summary: 'seam', ticket: null,
          fix_ticket: { title: 'Fix title', scope: 'scope text', files: ['a.cjs'] } }],
      }, sealOpts)),
      (error) => error && error.code === 'INVALID_RESULT' && /only valid on a fix-ticket finding/.test(error.message),
    );

    const sealed = roleArtifact.seal(sealInput(value, {
      ...base,
      findings: [
        { id: 'F1', type: 'fix-ticket', blocking: true, summary: 'seam summary', ticket: null,
          fix_ticket: { title: 'Fix title', scope: 'scope text', files: ['a.cjs'], depends_on: [] } },
      ],
    }, sealOpts));
    assert.equal(sealed.envelope.outcome, 'needs-fix');
    assert.equal(sealed.envelope.blocking_count, 1);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('integrator fix_ticket decision seals unchanged when valid and is refused by name when malformed', () => {
  const tickets = ['T-33-01'];
  const finding = decision => ({ id: 'F1', type: 'fix-ticket', blocking: true, summary: 'seam summary', ticket: null,
    fix_ticket: { title: 'Fix title', scope: 'scope text', files: ['a.cjs'], depends_on: [], ...(decision === undefined ? {} : { decision }) } });
  const sealed = (findings, check) => {
    const value = fixture('integrator', (root) => phaseSubject(root, tickets));
    try {
      const identity = revision(value.root);
      const integrationPath = evidence(value.root, path.relative(value.root, integrationEvidencePath(value.root)), 'complete integration evidence');
      const sealOpts = { role: 'integrator', phase: INTEGRATION_PHASE, ticketSet: tickets, evidencePath: integrationPath };
      const result = {
        outcome: 'needs-fix', head: identity.head, head_tree: identity.headTree, base: identity.base, base_tree: identity.baseTree,
        ticket_set: tickets, ticket_set_digest: crypto.createHash('sha256').update(JSON.stringify(tickets)).digest('hex'),
        blocking_count: 1, summary: 'fix required', findings,
      };
      check(() => roleArtifact.seal(sealInput(value, result, sealOpts)),
        artifact => roleArtifact.read(sealInput(value, undefined, { ...sealOpts, artifactPath: artifact.artifact_ref, artifactDigest: artifact.artifact_digest })));
    } finally {
      fs.rmSync(value.root, { recursive: true, force: true });
    }
  };

  const valid = { touches: [{ adr: 'ADR-040', label: 'R-12' }], changes: 'changed' };
  sealed([finding(valid)], (seal, read) => {
    const artifact = seal();
    assert.equal(artifact.envelope.blocking_count, 1);
    assert.deepStrictEqual(read(artifact).findings.findings[0].fix_ticket.decision, valid);
  });
  const none = { touches: [], changes: 'none' };
  sealed([finding(none)], (seal, read) => {
    assert.deepStrictEqual(read(seal()).findings.findings[0].fix_ticket.decision, none);
  });
  sealed([finding()], (seal, read) => {
    assert.equal(Object.hasOwn(read(seal()).findings.findings[0].fix_ticket, 'decision'), false);
  });

  for (const bad of [{ touches: [], changes: 'maybe' }, { touches: [], changes: 'none', extra: 1 },
    { touches: [{ adr: 'adr-1', label: 'R-1' }], changes: 'changed' },
    { touches: Array(17).fill({ adr: 'ADR-1', label: 'D-1' }), changes: 'changed' }, 'none', null, []]) {
    sealed([finding(bad)], (seal) => assert.throws(seal,
      (error) => error && error.code === 'INCOMPLETE_FINDING' && /fix_ticket\.decision/.test(error.message)));
  }
});

test('integrator refuses missing or empty complete integration evidence', () => {
  const tickets = [];
  const value = fixture('integrator', (root) => phaseSubject(root, tickets));
  try {
    const identity = revision(value.root);
    const result = {
      outcome: 'passed',
      head: identity.head,
      head_tree: identity.headTree,
      base: identity.base,
      base_tree: identity.baseTree,
      ticket_set: [],
      ticket_set_digest: crypto.createHash('sha256').update('[]').digest('hex'),
      blocking_count: 0,
      summary: 'passed',
      findings: [],
    };
    const integrationPath = integrationEvidencePath(value.root);
    fs.mkdirSync(path.dirname(integrationPath), { recursive: true });
    fs.writeFileSync(integrationPath, '');
    assert.throws(
      () => roleArtifact.seal(sealInput(value, result, {
        role: 'integrator',
        phase: INTEGRATION_PHASE,
        ticketSet: [],
        evidencePath: integrationPath,
      })),
      (error) => error && error.code === 'MISSING_ARTIFACT',
    );
    assert.throws(
      () => roleArtifact.seal(sealInput(value, result, {
        role: 'integrator',
        phase: INTEGRATION_PHASE,
        ticketSet: [],
        evidencePath: path.join(value.root, 'missing-INTEGRATION.md'),
      })),
      (error) => error && error.code === 'ARTIFACT_IDENTITY_MISMATCH',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('a changed combined base refuses an already passed integrator result', () => {
  const tickets = ['T-33-01'];
  const value = fixture('integrator', (root) => phaseSubject(root, tickets));
  try {
    const identity = revision(value.root);
    const integrationPath = evidence(value.root, path.relative(value.root, integrationEvidencePath(value.root)), 'complete integration evidence');
    const result = {
      outcome: 'passed',
      head: identity.head,
      head_tree: identity.headTree,
      base: identity.base,
      base_tree: identity.baseTree,
      ticket_set: tickets,
      ticket_set_digest: crypto.createHash('sha256').update(JSON.stringify(tickets)).digest('hex'),
      blocking_count: 0,
      summary: 'passed',
      findings: [],
    };
    const sealed = roleArtifact.seal(sealInput(value, result, {
      role: 'integrator',
      phase: INTEGRATION_PHASE,
      ticketSet: tickets,
      evidencePath: integrationPath,
    }));
    fs.writeFileSync(path.join(value.root, 'base-new.txt'), 'base moved\n');
    git(value.root, ['switch', '--quiet', 'main']);
    git(value.root, ['add', 'base-new.txt']);
    git(value.root, ['commit', '--quiet', '-m', 'move integration base']);
    git(value.root, ['update-ref', 'refs/remotes/origin/main', git(value.root, ['rev-parse', 'main'])]);
    git(value.root, ['switch', '--quiet', value.branchName]);
    assert.throws(
      () => roleArtifact.validate({
        ...sealInput(value, undefined, {
          role: 'integrator',
          phase: INTEGRATION_PHASE,
          ticketSet: tickets,
          artifactPath: sealed.artifact_ref,
          artifactDigest: sealed.artifact_digest,
        }),
      }),
      (error) => error && error.code === 'STALE_ARTIFACT',
    );
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('integrator resolves a bare reported base with the live origin preference', () => {
  const tickets = ['T-33-01'];
  const value = fixture('integrator', (root) => phaseSubject(root, tickets));
  try {
    fs.writeFileSync(path.join(value.root, 'base-new.txt'), 'base moved forward\n');
    git(value.root, ['switch', '--quiet', 'main']);
    git(value.root, ['add', 'base-new.txt']);
    git(value.root, ['commit', '--quiet', '-m', 'move remote integration base']);
    const remoteBase = git(value.root, ['rev-parse', 'main']);
    const remoteBaseTree = git(value.root, ['rev-parse', `${remoteBase}^{tree}`]);
    git(value.root, ['update-ref', 'refs/remotes/origin/main', remoteBase]);
    git(value.root, ['switch', '--quiet', value.branchName]);

    const result = {
      outcome: 'passed',
      head: git(value.root, ['rev-parse', 'HEAD']),
      head_tree: git(value.root, ['rev-parse', 'HEAD^{tree}']),
      base: 'main',
      base_tree: remoteBaseTree,
      ticket_set: tickets,
      ticket_set_digest: crypto.createHash('sha256').update(JSON.stringify(tickets)).digest('hex'),
      blocking_count: 0,
      summary: 'passed',
      findings: [],
    };
    const sealed = roleArtifact.seal(sealInput(value, result, {
      role: 'integrator',
      phase: INTEGRATION_PHASE,
      base: 'origin/main',
      ticketSet: tickets,
      evidencePath: evidence(value.root, path.relative(value.root, integrationEvidencePath(value.root)), 'complete integration evidence'),
    }));
    assert.equal(sealed.envelope.reviewed_base, 'origin/main');
    assert.equal(sealed.envelope.reviewed_base_tree, remoteBaseTree);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test('code-review tracer validates in plain, spaced and non-ASCII worktrees and refuses tampering', () => {
  const { fixture: reviewFixture } = require('../fixtures/code-review/artifact-fixture.cjs');
  for(const suffix of ['plain','with space','українська']) {
    const f = withOriginalPlanning(reviewFixture(suffix));
    try {
      const binding=f.advance(1), input=f.input(binding), sealed=roleArtifact.sealJudgment(input);
      const validated=roleArtifact.validateJudgmentManifest({...input,artifactPath:sealed.artifact_ref,artifactDigest:sealed.artifact_digest});
      assert.equal(validated.manifest.repository_identity,require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs').repositoryIdentity(f.root));
      assert.equal(f.lookup().verdict,'needs-fix'); assert.equal(f.lookup().blocking_count,1);
      fs.appendFileSync(path.join(f.root,'.shipyard-code-review-evidence.md'),'altered');
      assert.throws(()=>roleArtifact.validateJudgmentManifest({...input,artifactPath:sealed.artifact_ref,artifactDigest:sealed.artifact_digest}));
    } finally { f.cleanup(); }
  }
});

test('code-review artifact rejects false passes, invalid citations and missing repair evidence', () => {
  const { fixture: reviewFixture } = require('../fixtures/code-review/artifact-fixture.cjs');
  const f=withOriginalPlanning(reviewFixture());
  try {
    const binding=f.advance(1);
    for(const mutate of [
      r=>{r.verdict='pass';}, r=>{r.verdict='pass';r.review_completeness='incomplete';},
      r=>{delete r.findings[0].fix_ticket;},r=>{delete r.findings[0].identity;},
      r=>{r.findings[0].line_text=null;},r=>{r.findings[0].occurrence=null;},
      r=>{r.findings[0].citation='unmatched';},r=>{r.findings[0].citation='missing';},
      r=>{r.id='T-52-01';},r=>{r.head='a'.repeat(40);},
      r=>{r.base_commit='a'.repeat(40);},
    ]) {const input=f.input(binding);mutate(input.result);assert.throws(()=>roleArtifact.sealJudgment(input));}
    const raw=JSON.parse(fs.readFileSync(path.join(__dirname,'../fixtures/code-review/review.json'),'utf8'));
    raw.review_completeness='incomplete';raw.limitations=['Unread source'];
    const input=f.input(binding,1,null,raw);roleArtifact.sealJudgment(input);
    assert.equal(f.lookup().review_completeness,'incomplete'); assert.equal(f.lookup().verdict,'incomplete');
  } finally {f.cleanup();}
});

test('code-review suppressed index survives sealing, while evidence and findings tampering cannot authenticate', () => {
  const { fixture: reviewFixture } = require('../fixtures/code-review/artifact-fixture.cjs');
  const core = require('../../plugins/delivery-pipeline/scripts/code-review-core.cjs');
  const f=withOriginalPlanning(reviewFixture());
  try {
    const original=f.input(f.advance(1));
    roleArtifact.sealJudgment(original);
    const history=sealedReviewHistory(f,original.dispatchId), current=history.findings[0];
    const first=f.input(f.advance(2),2,history.head);
    const prior=core.carryPriorFindings({priorFindings:history,deltaDiff:'',readSource:file=>fs.readFileSync(path.join(f.root,file),'utf8'),disagreements:{[current.identity]:{reason:'Caller guarantees acknowledgement',recorded_by:'operator'}}});
    const normalized=core.normalizeResult({review_completeness:'complete',limitations:[],unresolved_sources:[],findings:[],dispositions:[]},{round:2,scope:'delta',priorFindings:prior,readSource:file=>fs.readFileSync(path.join(f.root,file),'utf8')});
    first.result={...first.result,...normalized};
    require('../fixtures/code-review/artifact-fixture.cjs').setOriginalReview(first, { review_completeness: 'complete',
      limitations: [], unresolved_sources: [], findings: [], dispositions: [] }, prior);
    retainPlanningInput(f, first);
    for (const disagreement_identity of [null, {}, ['a'.repeat(64)], 'a'.repeat(63), 'A'.repeat(64)]) {
      const invalid = structuredClone(first.result);
      invalid.findings[0].disagreement_identity = disagreement_identity;
      assert.throws(() => roleArtifact.sealJudgment({ ...first, result: invalid }), error => error.code === 'INCOMPLETE_FINDING');
    }
    const duplicate = structuredClone(first.result);
    duplicate.findings[1] = { ...duplicate.findings[1], classification: 'prior', ref: 'P-02',
      disagreement_identity: duplicate.findings[0].disagreement_identity };
    assert.throws(() => roleArtifact.sealJudgment({ ...first, result: duplicate }), error => error.code === 'JUDGMENT_OUTCOME_MISMATCH');
    const sealed=roleArtifact.sealJudgment(first);
    const checked=roleArtifact.validateJudgmentManifest({...first,artifactPath:sealed.artifact_ref,artifactDigest:sealed.artifact_digest});
    assert.equal(checked.findings.findings[0].suppressed,true);
    assert.equal(f.lookup().disagreement_suppressed,1); assert.equal(f.lookup().verdict,'pass');
    fs.appendFileSync(path.join(f.root,checked.manifest.files.findings.path),' ');
    assert.equal(f.lookup(),null);
    assert.throws(()=>roleArtifact.validateJudgmentManifest({...first,artifactPath:sealed.artifact_ref,artifactDigest:sealed.artifact_digest}));
  } finally {f.cleanup();}
});

test('code-review seals a recorded WARNING returned with BLOCKER severity without repair fields', () => {
  const { fixture: reviewFixture } = require('../fixtures/code-review/artifact-fixture.cjs');
  const core = require('../../plugins/delivery-pipeline/scripts/code-review-core.cjs');
  const f = withOriginalPlanning(reviewFixture());
  try {
    const seed = f.input(f.advance(1));
    const readSource = file => fs.readFileSync(path.join(f.root, file), 'utf8');
    const reported = structuredClone(seed.result.findings[0]);
    const warning = { ...reported, severity: 'WARNING', blocking: false };
    delete warning.fix_ticket;
    const firstRaw = { review_completeness: 'complete', limitations: [], unresolved_sources: [],
      findings: [warning], dispositions: [] };
    Object.assign(seed.result, core.normalizeResult(firstRaw, { round: 1, scope: 'full', readSource }));
    require('../fixtures/code-review/artifact-fixture.cjs').setOriginalReview(seed, firstRaw);
    retainPlanningInput(f, seed);
    roleArtifact.sealJudgment(seed);
    const history = sealedReviewHistory(f, seed.dispatchId);
    const input = f.input(f.advance(2), 2, history.head);
    const priorFindings = core.carryPriorFindings({ priorFindings: history, deltaDiff: '', readSource,
      disagreements: { [history.findings[0].identity]: { reason: 'Caller handles this case', recorded_by: 'operator' } } });
    const original = { review_completeness: 'complete', limitations: [], unresolved_sources: [],
      findings: [reported], dispositions: [] };
    const normalized = core.normalizeResult(original, { round: 2, scope: 'delta', priorFindings, readSource });
    input.result = { ...input.result, ...normalized };
    require('../fixtures/code-review/artifact-fixture.cjs').setOriginalReview(input, original, priorFindings);
    retainPlanningInput(f, input);
    const sealed = roleArtifact.sealJudgment(input);
    const validated = roleArtifact.validateJudgmentManifest({ ...input, artifactPath: sealed.artifact_ref, artifactDigest: sealed.artifact_digest });
    assert.equal(validated.findings.findings[0].severity, 'WARNING');
    assert.equal(validated.findings.findings[0].suppressed, true);
    assert.equal(validated.findings.findings[0].fix_ticket, undefined);
    assert.equal(f.lookup().verdict, 'pass');
  } finally { f.cleanup(); }
});

test('code-review refuses a complete verdict whose coverage lists an unreviewed partition', () => {
  const { fixture: reviewFixture } = require('../fixtures/code-review/artifact-fixture.cjs');
  const f = withOriginalPlanning(reviewFixture());
  try {
    const input = f.input(f.advance(1));
    input.result.coverage = [{ partition: 1, status: 'not-reviewed' }];
    assert.throws(() => roleArtifact.sealJudgment(input), error => error.code === 'JUDGMENT_OUTCOME_MISMATCH');
  } finally { f.cleanup(); }
});

test('code-review seals colliding 128-byte labels after normalization', () => {
  const { fixture: reviewFixture } = require('../fixtures/code-review/artifact-fixture.cjs');
  const core = require('../../plugins/delivery-pipeline/scripts/code-review-core.cjs');
  for (const id of ['x'.repeat(128), 'é'.repeat(64), '界'.repeat(42) + 'ab']) {
    const f = withOriginalPlanning(reviewFixture());
    try {
      const seed = f.input(f.advance(1));
      const first = { ...seed.result.findings[0], id };
      const readSource = file => fs.readFileSync(path.join(f.root, file), 'utf8');
      const firstRaw = { review_completeness: 'complete', limitations: [], unresolved_sources: [],
        findings: [first], dispositions: [] };
      Object.assign(seed.result, core.normalizeResult(firstRaw, { round: 1, scope: 'full', readSource }));
      require('../fixtures/code-review/artifact-fixture.cjs').setOriginalReview(seed, firstRaw);
      retainPlanningInput(f, seed);
      roleArtifact.sealJudgment(seed);
      const history = sealedReviewHistory(f, seed.dispatchId);
      const input = f.input(f.advance(2), 2, history.head);
      const priorFindings = core.carryPriorFindings({ priorFindings: history, deltaDiff: '', readSource });
      const original = { review_completeness: 'complete', limitations: [], unresolved_sources: [],
        findings: [{ id, severity: 'WARNING', path: 'source.js', line: 101, summary: 'Another statement' }],
        dispositions: [{ ref: 'P-01', disposition: 'unresolved', justification: 'Still fails' }] };
      const result = core.normalizeResult(original, { round: 2, scope: 'delta', priorFindings, readSource });
      input.result = { ...input.result, ...result };
      require('../fixtures/code-review/artifact-fixture.cjs').setOriginalReview(input, original, priorFindings);
      retainPlanningInput(f, input);
      const sealed = roleArtifact.sealJudgment(input);
      const validated = roleArtifact.validateJudgmentManifest({ ...input, artifactPath: sealed.artifact_ref, artifactDigest: sealed.artifact_digest });
      assert.equal(validated.findings.findings.length, 2);
      assert.equal(new Set(validated.findings.findings.map(finding => finding.id)).size, 2);
      assert(validated.findings.findings.every(finding => Buffer.byteLength(finding.id) <= 128));
    } finally { f.cleanup(); }
  }
});

test('code-review incomplete first round cannot authorize a complete delta pass', () => {
  const { fixture: reviewFixture } = require('../fixtures/code-review/artifact-fixture.cjs');
  const f=withOriginalPlanning(reviewFixture());
  try {
    const raw={review_completeness:'incomplete',limitations:['unread diff'],unresolved_sources:[],findings:[],dispositions:[]};
    const first=f.input(f.advance(1),1,null,raw);roleArtifact.sealJudgment(first);
    const second=f.input(f.advance(2),2,first.result.head,{...raw,review_completeness:'complete',limitations:[]});
    assert.throws(()=>roleArtifact.sealJudgment(second),error=>error.code==='JUDGMENT_OUTCOME_MISMATCH');
  } finally {f.cleanup();}
});


test('D35 complete native answer rejects independent semantic and host substitutions', () => {
  const fixtures = require('../fixtures/code-review/artifact-fixture.cjs');
  const core = require('../../plugins/delivery-pipeline/scripts/code-review-core.cjs');
  const f = withOriginalPlanning(fixtures.fixture('d35-substitution'));
  try {
    const input = f.input(f.advance(1));
    const mutations = [
      r => { r.summary = 'Substituted summary'; },
      r => { r.findings[0].summary = 'Substituted finding'; },
      r => { r.findings[0].id = 'foreign-finding'; },
      r => { r.findings[0].rule = 'foreign-rule'; },
      r => { r.findings[0].identity = 'a'.repeat(64); },
      r => { r.findings[0].line_text = 'Foreign source text'; },
      r => { r.findings[0].occurrence = 2; },
      r => { r.findings[0].fix_ticket.scope = 'Substituted repair scope'; },
      r => { r.findings[0].fix_ticket.files = ['foreign.js']; },
      r => { r.review_completeness = 'incomplete'; r.verdict = 'incomplete'; r.limitations = ['Substituted limitation']; },
      r => { r.review_completeness = 'incomplete'; r.verdict = 'incomplete'; r.unresolved_sources = ['foreign.js']; },
      r => { r.dispositions = [{ ref: 'P-99', disposition: 'disputed', source: 'reviewer', justification: 'Foreign disposition' }]; },
      r => { r.info_dropped++; },
      r => { r.coverage = [{ partition: 1, status: 'reviewed' }]; },
      r => { r.prior_head = f.base; },
      r => { r.review_round = 2; },
      r => { r.review_scope = 'delta'; r.prior_head = f.base; },
      r => { r.dispositions_digest = 'a'.repeat(64); },
      r => { r.contract_digest = 'a'.repeat(64); r.reuse_key = core.reuseKey({ head: r.head, baseCommit: f.base, contractDigest: r.contract_digest }); },
    ];
    for (const key of ['focused', 'selected_refs', 'planning_reference', 'original_packet', 'graph_dir', 'source_root',
      'phase_repo', 'evidence_sha256']) mutations.push(r => { r.host_context = { [key]: 'foreign' }; });
    for (const mutate of mutations) {
      const result = structuredClone(input.result); mutate(result);
      assert.throws(() => roleArtifact.sealJudgment({ ...input, result }), error => error.code === 'REVIEW_NATIVE_INVALID');
    }
    const evidencePath = path.join(f.root, '.shipyard-code-review-evidence.md'), evidence = fs.readFileSync(evidencePath);
    fs.writeFileSync(evidencePath, Buffer.concat([evidence, Buffer.from('Substituted evidence')]));
    assert.throws(() => roleArtifact.sealJudgment(input), error => error.code === 'REVIEW_NATIVE_INVALID');
    fs.writeFileSync(evidencePath, evidence);
    const sealed = roleArtifact.sealJudgment(input);
    assert.equal(roleArtifact.validateJudgmentManifest({ ...input, artifactPath: sealed.artifact_ref,
      artifactDigest: sealed.artifact_digest }).findings.verdict, 'needs-fix');
    const manifestBytes = fs.readFileSync(sealed.artifact_ref), downgraded = JSON.parse(manifestBytes);
    delete downgraded.current_review;
    const changed = Buffer.from(JSON.stringify(downgraded) + '\n'); fs.writeFileSync(sealed.artifact_ref, changed);
    assert.throws(() => roleArtifact.validateJudgmentManifest({ ...input, artifactPath: sealed.artifact_ref,
      artifactDigest: crypto.createHash('sha256').update(changed).digest('hex') }), error => error.code === 'REVIEW_COVERAGE_INVALID');
    fs.writeFileSync(sealed.artifact_ref, manifestBytes);
    assert.equal(roleArtifact.validateJudgmentManifest({ ...input, artifactPath: sealed.artifact_ref,
      artifactDigest: sealed.artifact_digest }).findings.verdict, 'needs-fix');
  } finally { f.cleanup(); }
});

test('code-review planning inventory accepts the plans plus the named ADR refs only', () => {
  const ref = file => ({ path: file, sha256: 'a'.repeat(64), bytes: 1, content: 'x' });
  const packet = (refs, adr = ['.planning/architecture/ADR-014-test.md']) => ({
    required_refs: refs.map(ref),
    role_context: { planning_reference: { id: 'p' }, adr_refs: adr.map(file => ({ path: file })),
      ticket_set: [{ row: { plan: '.planning/phases/1/1-01-PLAN.md' } }] } });
  const plan = '.planning/phases/1/1-01-PLAN.md', adr = '.planning/architecture/ADR-014-test.md';
  const context = roleArtifact.codeReviewPlanningContext(packet([plan, adr]));
  assert.deepEqual(context.selected_refs.map(item => item.path), [plan]);
  const refused = refs => assert.throws(() => roleArtifact.codeReviewPlanningContext(packet(refs)),
    error => error.code === 'REVIEW_NATIVE_INVALID');
  refused([adr]);
  refused([plan, adr, '.planning/architecture/ADR-099-other.md']);
  refused([plan, plan, adr]);
});

done();
