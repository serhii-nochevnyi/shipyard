'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { finalizeDeliveryCommit } = require('../../plugins/delivery-pipeline/scripts/delivery-commit-finalizer.cjs');
const { signerFingerprint } = require('../../plugins/delivery-pipeline/scripts/commit-signer.cjs');

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

function makeRepo(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-ci-diamond-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'repo');
  const graph = path.join(repo, '.planning', 'graph');
  const key = path.join(temp, 'signer');
  fs.mkdirSync(graph, { recursive: true });
  const expectedBranch = 'ticket/T-38-03';
  git(repo, 'init', '-q', '-b', expectedBranch);
  git(repo, 'config', 'user.name', 'CI Signing Fixture');
  git(repo, 'config', 'user.email', 'ci-signing@example.test');
  git(repo, 'config', 'gpg.format', 'ssh');
  git(repo, 'config', 'user.signingkey', key);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, '.gitignore'), '.planning/\n');
  fs.writeFileSync(path.join(repo, 'src', 'owned.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, 'outside.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  const options = { ticket: 'T-38-03', worktree: repo, expectedBranch, expectedBase: base,
    expectedSigner: signerFingerprint(repo), graphDir: graph, files_modified: ['src/*.txt'],
    verificationEvidenceDigest: 'a'.repeat(64) };
  return { repo, base, graph, options };
}

for (const imported of [false, true]) {
  test(`CI diamond scope requires real ancestry (${imported ? 'merged parent' : 'local overlay'})`, t => {
    const { repo, base, graph, options } = makeRepo(t);
    const epic = 'epic/diamond';
    const branch = options.expectedBranch;
    const commit = (...args) => git(repo, '-c', 'commit.gpgsign=false', 'commit', ...args);
    git(repo, 'checkout', '-qb', epic, base);
    fs.writeFileSync(path.join(repo, 'outside.txt'), 'secondary parent\n');
    commit('-qam', 'secondary change');
    const secondary = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'update-ref', `refs/remotes/origin/${epic}`, secondary);
    git(repo, 'checkout', '-q', branch);
    if (imported) {
      git(repo, 'merge', '--no-ff', '--no-gpg-sign', '-qm', 'import secondary', secondary);
    } else {
      fs.writeFileSync(path.join(repo, 'outside.txt'), 'secondary parent\n');
      commit('-qam', 'outside the declared scope');
      git(repo, 'replace', '--graft', 'HEAD', base, secondary);
    }
    const head = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(graph, 'tickets.json'), JSON.stringify({ tickets: {
      'T-38-03': { title: 'Validate CI diamond scope', branch, epic, phase: '38', depends_on: ['T-38-02'] },
      'T-38-02': { branch: 'ticket/T-38-02', epic, phase: '38' },
    } }));
    fs.writeFileSync(path.join(repo, 'src', 'owned.txt'), 'verified\n');
    const ci = { ...options, expectedHead: head, requireRawAncestry: true };
    if (imported) {
      git(repo, 'branch', `origin/${epic}`, base);
      git(repo, '-c', 'tag.gpgSign=false', 'tag', `origin/${epic}`, base);
      assert.equal(git(repo, 'rev-parse', `refs/remotes/origin/${epic}`), secondary);
      assert.deepEqual(finalizeDeliveryCommit(ci).changed, ['src/owned.txt']);
    } else {
      assert.throws(() => finalizeDeliveryCommit(ci), /out-of-scope paths: outside.txt/);
      assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
      assert.deepEqual(finalizeDeliveryCommit({ ...ci, requireRawAncestry: false }).changed, ['src/owned.txt']);
    }
  });
}
