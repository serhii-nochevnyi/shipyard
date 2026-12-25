'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SCRIPTS = path.join(__dirname, '..', '..', 'plugins', 'delivery-pipeline', 'scripts');

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
}

test('every computeFront call carries the board holds', () => {
  const calls = [];
  for (const name of fs.readdirSync(SCRIPTS).filter(f => f.endsWith('.cjs')).sort()) {
    const src = stripComments(fs.readFileSync(path.join(SCRIPTS, name), 'utf8'));
    const re = /computeFront\)?\(/g;
    let m;
    while ((m = re.exec(src))) {
      if (/function\s+$/.test(src.slice(0, m.index))) continue;
      let depth = 0;
      let end = m.index + m[0].indexOf('(');
      for (; end < src.length; end++) {
        if (src[end] === '(') depth++;
        else if (src[end] === ')' && --depth === 0) break;
      }
      let tail = end + 1;
      if (m[0].includes(')')) {
        depth = 0;
        for (tail = m.index + m[0].length - 1; tail < src.length; tail++) {
          if (src[tail] === '(') depth++;
          else if (src[tail] === ')' && --depth === 0) break;
        }
      }
      calls.push({ name, body: src.slice(m.index, Math.max(end, tail) + 1) });
    }
  }
  assert.ok(calls.length >= 6, `expected at least six computeFront calls, found ${calls.length}`);
  for (const call of calls) assert.ok(call.body.includes('boardHolds('), `${call.name}: a computeFront call omits boardHolds(`);
});
