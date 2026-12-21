#!/usr/bin/env node
'use strict';

// Gate 1 structural validator for an investigation package.
//
//   validate-inv.cjs <INV-dir>
//
// Checks structure only (content quality is the human gate):
//   - all required artifacts exist and have non-stub content
//   - OPEN-QUESTIONS.md has no unchecked "- [ ]" items
//   - DECISIONS.md contains at least one decision entry ("## ")
// Exit 0 = structurally ready to close; non-zero lists what is missing.

const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
if (!dir) {
  console.error('usage: validate-inv.cjs <path-to-INV-dir>');
  process.exit(2);
}
if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
  console.error(`validate-inv: not a directory: ${dir}`);
  process.exit(1);
}

const REQUIRED = ['PROBLEM.md', 'RESEARCH.md', 'OPTIONS.md', 'RISKS.md', 'OPEN-QUESTIONS.md', 'DECISIONS.md'];
const MIN_BODY_CHARS = 200; // below this an artifact is still a template stub

const errors = [];

function sectionContent(text, heading) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => heading.test(l));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,2}\s/.test(l));
  return body((end < 0 ? rest : rest.slice(0, end)).join('\n')).trim();
}

// @contract: the level ladder is checked by headings and bold labels only; its content is the human gate.
function levelErrors(file, text) {
  const found = [];
  if (file === 'OPTIONS.md') {
    if (!/^##\s+Option\b[^\n]*\bminimal\b/im.test(text)) {
      found.push('OPTIONS.md: no Minimal option (expected "## Option A — Minimal: <the smallest change that meets every Must criterion>")');
    }
    const sufficiency = sectionContent(text, /^##\s+Sufficiency check\b/i);
    if (!sufficiency) {
      found.push('OPTIONS.md: no filled "## Sufficiency check" (state whether Minimal meets every Must criterion)');
    }
  }
  if (file === 'DECISIONS.md') {
    const level = /\*\*Architecture level:\*\*\s*(minimal|balanced|full)\b/i.exec(text);
    if (!level) {
      found.push('DECISIONS.md: no "**Architecture level:** minimal | balanced | full" decision');
    } else if (level[1].toLowerCase() !== 'minimal') {
      const why = /\*\*Why not smaller:\*\*[ \t]*([^\n]*)/i.exec(text);
      if (!why || !why[1].trim() || /^n\/?a\b/i.test(why[1].trim())) {
        found.push(`DECISIONS.md: level ${level[1].toLowerCase()} needs "**Why not smaller:** <the Must criterion the smaller level fails>"`);
      }
    }
  }
  return found;
}

function body(text) {
  // Measure REAL content: drop the frontmatter block (PROBLEM.md ships a status
  // stub, which would otherwise count towards the threshold), then headings,
  // HTML comments and blank lines.
  const withoutFrontmatter = text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '');
  return withoutFrontmatter
    .split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('#') && !l.trim().startsWith('<!--') && !l.trim().startsWith('-->'))
    .join('\n');
}

for (const f of REQUIRED) {
  const p = path.join(dir, f);
  if (!fs.existsSync(p)) {
    errors.push(`${f}: missing`);
    continue;
  }
  const text = fs.readFileSync(p, 'utf8');
  if (body(text).length < MIN_BODY_CHARS && f !== 'OPEN-QUESTIONS.md') {
    errors.push(`${f}: looks like an unfilled stub (<${MIN_BODY_CHARS} chars of content)`);
  }
  if (f === 'OPEN-QUESTIONS.md') {
    const open = text.split('\n').filter((l) => /^\s*-\s*\[ \]/.test(l));
    if (open.length) {
      errors.push(`OPEN-QUESTIONS.md: ${open.length} question(s) still open:`);
      for (const q of open) errors.push(`    ${q.trim()}`);
    }
  }
  errors.push(...levelErrors(f, text));
  if (f === 'DECISIONS.md' && !/^##\s+/m.test(text)) {
    errors.push('DECISIONS.md: no decision entries (expected "## <decision title>" sections)');
  }
}

if (errors.length) {
  console.error(`validate-inv: NOT READY (${errors.length} issue(s))`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`validate-inv: OK — ${path.basename(dir)} is structurally ready for Gate 1 close`);
