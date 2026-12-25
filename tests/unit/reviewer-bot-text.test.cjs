'use strict';

const fs = require('fs');
const path = require('path');
const { suite, test, done, assert } = require('./assert-harness.cjs');

const PLUGIN = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline');

function promptFiles() {
  const out = [];
  for (const dir of ['commands', 'references']) {
    for (const f of fs.readdirSync(path.join(PLUGIN, dir))) {
      if (f.endsWith('.md')) out.push(path.join(PLUGIN, dir, f));
    }
  }
  const skills = path.join(PLUGIN, 'skills');
  for (const d of fs.readdirSync(skills)) {
    const f = path.join(skills, d, 'SKILL.md');
    if (fs.existsSync(f)) out.push(f);
  }
  out.push(path.join(PLUGIN, 'scripts', 'auto-route.cjs'));
  out.push(path.join(PLUGIN, 'workflows', 'fix-round.mjs'));
  return out;
}

function flatText(file) {
  let text = fs.readFileSync(file, 'utf8');
  if (file.endsWith('fix-round.mjs')) {
    text = text.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  }
  return text.replace(/\s+/g, ' ');
}

const FORBIDDEN = [
  /coderabbit|copilot/i,
  /re-?request/i,
  /re-?init(?!Script)/i,
  /reviewed in isolation/,
];

suite('reviewer-bot text — runtime prompts name no reviewer bot');

for (const file of promptFiles()) {
  test(`${path.relative(PLUGIN, file)} names no reviewer bot and asks none`, () => {
    const flat = flatText(file);
    for (const re of FORBIDDEN) {
      const m = flat.match(re);
      assert.ok(!m, `${path.relative(PLUGIN, file)} matches ${re}: …${m ? flat.slice(Math.max(0, m.index - 40), m.index + 60) : ''}…`);
    }
  });
}

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f, out);
    else if (e.isFile()) out.push(f);
  }
  return out;
}

for (const sub of ['scripts', 'workflows', 'hooks']) {
  for (const file of walk(path.join(PLUGIN, sub), [])) {
    if (path.basename(file) === 'reviewer-bot-text.test.cjs') continue;
    test(`${path.relative(PLUGIN, file)} names no reviewer product`, () => {
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(!/coderabbit|copilot/i.test(text), `${path.relative(PLUGIN, file)} names a reviewer product`);
    });
  }
}

for (const f of ['claude-role-host.cjs', 'dispatch-boundary.cjs']) {
  test(`${f} lists no rerequest action`, () => {
    assert.ok(!/\brerequest\b/.test(fs.readFileSync(path.join(PLUGIN, 'scripts', f), 'utf8')));
  });
}

test('review-fix still services threads from every reviewer alike', () => {
  assert.match(flatText(path.join(PLUGIN, 'references', 'review-fix.md')), /from every reviewer alike/);
});

done();
