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

test('review-fix still services threads from every reviewer alike', () => {
  assert.match(flatText(path.join(PLUGIN, 'references', 'review-fix.md')), /from every reviewer alike/);
});

done();
