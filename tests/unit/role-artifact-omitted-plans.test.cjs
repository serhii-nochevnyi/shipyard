'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omitted-plan-home-')));
const { homedir, userInfo } = os;
const account = userInfo();
os.homedir = () => home;
os.userInfo = () => ({ ...account, homedir: home });
process.env.HOME = home;
delete process.env.SHIPYARD_GRAPH_DIR;
process.on('exit', () => { os.homedir = homedir; os.userInfo = userInfo; fs.rmSync(home, { recursive: true, force: true }); });

const artifact = require('../../plugins/delivery-pipeline/scripts/role-artifact.cjs');
const packets = require('../../plugins/delivery-pipeline/scripts/context-packet.cjs');
const { repositoryIdentity } = require('../../plugins/delivery-pipeline/scripts/architecture-target.cjs');
const { fixture, retainPlanningInput } = require('../fixtures/code-review/artifact-fixture.cjs');

const PLAN = '.planning/phases/52-review/52-01-PLAN.md';
const PLAN_BODY = '## Acceptance criteria\n- works\n\n## Notes\n' + 'Plan detail. '.repeat(8000);

function withRetained(runtime, run, alter) {
  const f = fixture('omitted-plan');
  try {
    const binding = f.advance(1);
    const plan = path.join(f.root, PLAN);
    fs.mkdirSync(path.dirname(plan), { recursive: true });
    fs.writeFileSync(plan, PLAN_BODY);
    let ref;
    const input = retainPlanningInput(f, f.input(binding), f.root, null, { runtime, mutateNative(rows, _stream, { packet }) {
      ref = packet.required_refs.find(entry => entry.path === PLAN);
      if (!alter) return;
      const altered = structuredClone(packet);
      alter(altered.required_refs.find(entry => entry.path === PLAN), f.root);
      rows[0].message.content = '<AUTHENTICATED_CONTEXT_PACKET>\n'
        + JSON.stringify(packets.encodeUniqueContent(altered)) + '\n</AUTHENTICATED_CONTEXT_PACKET>';
    } });
    assert.equal(ref.content, undefined);
    assert.equal(ref.content_omitted, true);
    return run({ f, plan, input });
  } finally { f.cleanup(); }
}

const validation = (input, sealed) => ({ ...input, artifactPath: sealed.artifact_ref, artifactDigest: sealed.artifact_digest });
const namesThePlan = error => error.message.includes('omitted plan ' + PLAN);

const DAMAGE = {
  changed: plan => fs.writeFileSync(plan, PLAN_BODY.replace('works', 'w0rks')),
  grown: plan => fs.appendFileSync(plan, '!'),
  missing: plan => fs.rmSync(plan),
  symlinked: plan => { fs.renameSync(plan, plan + '.moved'); fs.symlinkSync(plan + '.moved', plan); },
  'reached through a symlinked directory': plan => {
    const directory = path.dirname(plan);
    fs.renameSync(directory, directory + '.moved');
    fs.symlinkSync(directory + '.moved', directory);
  },
  'replaced by a directory': plan => { fs.rmSync(plan); fs.mkdirSync(plan); },
};

for (const runtime of ['claude', 'codex']) {
  test(`omitted plan review seals, validates and reads back on ${runtime}`, () => withRetained(runtime, ({ f, input }) => {
    const sealed = artifact.sealJudgment(input);
    assert.equal(artifact.validateJudgmentManifest(validation(input, sealed)).envelope.outcome, 'needs-fix');
    assert.equal(f.lookup().artifact_digest, sealed.artifact_digest);
  }));

  for (const [name, damage] of Object.entries(DAMAGE))
    test(`omitted plan file that is ${name} refuses the ${runtime} seal`, () => withRetained(runtime, ({ plan, input }) => {
      damage(plan);
      assert.throws(() => artifact.sealJudgment(input), namesThePlan);
    }));

  test(`omitted plan changed after the ${runtime} seal keeps history and withdraws the current verdict`, () =>
    withRetained(runtime, ({ f, plan, input }) => {
      const sealed = artifact.sealJudgment(input);
      DAMAGE.changed(plan);
      assert.throws(() => artifact.validateJudgmentManifest(validation(input, sealed)), namesThePlan);
      const history = artifact.priorCodeReviewVerdicts({ worktreePath: f.root, repository: repositoryIdentity(f.root),
        phaseDir: f.phase, graphDir: f.graphDir });
      assert.equal(history.length, 1);
      assert.equal(history[0].answer_authenticated, true);
      assert.equal(f.lookup(), null);
    }));
}

const DISAGREEMENTS = {
  'another path': ref => { ref.content_ref.path = '.planning/phases/52-review/other-PLAN.md'; },
  'another digest': ref => { ref.content_ref.sha256 = 'f'.repeat(64); },
  'another byte count': ref => { ref.content_ref.bytes += 1; },
  'no content_ref': ref => { delete ref.content_ref; },
  'inline content beside it': ref => { ref.content = PLAN_BODY; },
  'an escaping path': ref => { ref.path = ref.content_ref.path = '../outside-PLAN.md'; },
  'an absolute path': (ref, root) => { ref.path = ref.content_ref.path = path.join(root, PLAN); },
};

for (const [name, alter] of Object.entries(DISAGREEMENTS))
  test(`omitted plan reference with ${name} refuses the seal`, () => withRetained('claude', ({ input }) => {
    assert.throws(() => artifact.sealJudgment(input), /omitted plan /);
  }, alter));
