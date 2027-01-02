#!/usr/bin/env node
'use strict';

const { isDevelopmentArtifact } = require('./development-artifacts.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadConfig, repoValue } = require('./pipeline-config.cjs');

const MAX_MARKER_LENGTH = 120;
const COMMENT_POLICY_SENTENCE = 'Keep added code comments to required directives, licence/generated markers, or one-line @invariant:, @security:, or @contract: markers of at most 120 characters. Do not add explanatory, historical, ticket, or multi-line comments; remove narration that repeats the code.';
const GENERATED_PREFIX = 'plugins/shipyard/host/';
const MAX_REMAINING_FINDINGS = 64;
const MARKER_PATTERN = /^@(invariant|security|contract)\s*:/i;
const BUILTIN_MARKERS = ['@invariant:', '@security:', '@contract:'];
const COMMENT_MARKER_REGEX_METACHARS = new Set(['\\', '^', '$', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|']);
const HISTORY_PATTERN =
  /(?:\b(?:todo|fixme|hack|workaround|temporary|ticket|issue|pull request|commit|history|legacy|previously|because)\b|#\d+\b|\b(?:adr|myd|pdf)-?\d+\b)/i;
const EXTENSIONS = new Map([
  ['.c', 'c-like'], ['.cc', 'c-like'], ['.cpp', 'c-like'], ['.cxx', 'c-like'],
  ['.h', 'c-like'], ['.hh', 'c-like'], ['.hpp', 'c-like'], ['.hxx', 'c-like'],
  ['.cs', 'c-like'], ['.dart', 'c-like'], ['.java', 'c-like'], ['.kt', 'c-like'],
  ['.kts', 'c-like'], ['.m', 'c-like'], ['.mm', 'c-like'], ['.php', 'c-like'],
  ['.rs', 'c-like'], ['.scala', 'c-like'], ['.swift', 'c-like'],
  ['.js', 'js'], ['.jsx', 'js'], ['.mjs', 'js'], ['.cjs', 'js'],
  ['.ts', 'js'], ['.tsx', 'js'], ['.vue', 'js'], ['.svelte', 'js'],
  ['.css', 'css'], ['.scss', 'css'], ['.less', 'css'],
  ['.py', 'hash'], ['.pyi', 'hash'], ['.rb', 'hash'], ['.rake', 'hash'],
  ['.pl', 'hash'], ['.pm', 'hash'], ['.ps1', 'hash'],
  ['.sh', 'hash'], ['.bash', 'hash'], ['.zsh', 'hash'], ['.fish', 'hash'],
  ['.yml', 'hash'], ['.yaml', 'hash'], ['.toml', 'hash'], ['.ini', 'hash'],
  ['.cfg', 'hash'], ['.conf', 'hash'], ['.properties', 'hash'], ['.env', 'hash'],
  ['.sql', 'sql'], ['.html', 'html'], ['.htm', 'html'], ['.xml', 'html'],
]);
const SPECIAL_FILES = new Map([
  ['Dockerfile', 'hash'], ['Makefile', 'hash'], ['GNUmakefile', 'hash'],
  ['.gitignore', 'hash'], ['.dockerignore', 'hash'], ['.env', 'hash'],
]);
const SPECS = {
  'c-like': { line: ['//'], block: ['/*', '*/'], quotes: ['\'', '"', '`'] },
  js: { line: ['//'], block: ['/*', '*/'], quotes: ['\'', '"', '`'] },
  css: { line: [], block: ['/*', '*/'], quotes: ['\'', '"'] },
  hash: { line: ['#'], block: [], quotes: ['\'', '"', '`'], triple: ['\'\'\'', '"""'] },
  sql: { line: ['--'], block: ['/*', '*/'], quotes: ['\'', '"', '`'] },
  html: { line: [], block: ['<!--', '-->'], quotes: ['\'', '"'] },
};

function languageFor(file) {
  const base = path.basename(file);
  if (SPECIAL_FILES.has(base)) return SPECIAL_FILES.get(base);
  return EXTENSIONS.get(path.extname(file).toLowerCase()) || null;
}

function commentBody(text) {
  return text
    .replace(/^\s*(?:\/\*+|\/\/|#|--|<!--)\s?/, '')
    .replace(/\s*(?:\*\/|-->|--)?\s*$/, '')
    .trim();
}

function protectedComment(text) {
  if (text.trimStart().startsWith('#!')) return true;
  const body = commentBody(text);
  return /^(?:SPDX-License-Identifier\b|copyright\b|\(c\)\b|@(?:ts-check|ts-ignore|ts-expect-error|generated)\b|eslint(?:-disable|-enable)?\b|biome-ignore\b|tslint(?::|-)\s*|prettier-ignore\b|jshint\b|c8\s+ignore\b|istanbul\s+ignore\b|coverage:\s*|shellcheck\b|noqa\b|nosec\b|nolint\b|lint:ignore\b|go:(?:build|generate|embed|linkname)\b|line\s+\S+:\d+\b|pragma\b|keep\b|shipyard(?:[-:]|\s)|gsd-sync\b|managed\s+by\b|do\s+not\s+edit\b|generated\s+file\b)/i.test(body);
}

function markerComment(text, extraMarkers = []) {
  const body = commentBody(text);
  const configuredMarker = extraMarkers.some((token) =>
    body.startsWith(token) && (body.length === token.length || /\s/.test(body[token.length])));
  return (
    (MARKER_PATTERN.test(body) || configuredMarker) &&
    text.trim().length <= MAX_MARKER_LENGTH &&
    !HISTORY_PATTERN.test(body)
  );
}

const TYPE_OPEN = '<[{(';
const TYPE_CLOSE = '>]})';

// @contract: a doc type ends at whitespace outside brackets and quotes, unless a union, intersection or colon spans it.
function docTypeLength(payload) {
  if (!/^[?\\A-Za-z_$(]/.test(payload)) return 0;
  const stack = [];
  let quote = null, i = 0;
  for (; i < payload.length; i++) {
    const ch = payload[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    const open = TYPE_OPEN.indexOf(ch);
    if (open !== -1) { stack.push(TYPE_CLOSE[open]); continue; }
    if (TYPE_CLOSE.includes(ch)) {
      if (stack.pop() !== ch) return 0;
      continue;
    }
    if (/\s/.test(ch)) {
      if (stack.length) continue;
      const before = payload.slice(0, i).trimEnd().slice(-1);
      if ('|&:'.includes(before) || /^(?:\||&(?!\$))/.test(payload.slice(i).trimStart())) continue;
      break;
    }
    if (!/[A-Za-z0-9_\\$,:|&?.-]/.test(ch)) return 0;
  }
  if (quote || stack.length) return 0;
  return payload.slice(0, i).trimEnd().length;
}

function annotationComment(body, rule, docblock = false) {
  if (!rule || body.length > 160) return false;
  const match = /^(@[A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*))?$/.exec(body);
  if (!match || !rule.tags.includes(match[1])) return false;
  const payload = match[2] || '';
  if (HISTORY_PATTERN.test(payload)) return false;
  if (match[1] === '@ai-generated') return !payload || /^[A-Za-z0-9_.:=/-]+(?:\s+[A-Za-z0-9_.:=/-]+)*$/.test(payload);
  if (match[1] === '@dataProvider') return docblock && /^[A-Za-z_\\][A-Za-z0-9_\\]*(?:::[A-Za-z_]\w*)?(?:\(\))?$/.test(payload);
  if (['@var', '@return', '@throws', '@param'].includes(match[1])) {
    if (!docblock) return false;
    const length = docTypeLength(payload);
    if (!length) return false;
    if (match[1] === '@param') return /^(?:\.\.\.)?&?\$[A-Za-z_]\w*(?:\s|$)/.test(payload.slice(length).trimStart());
    return true;
  }
  return Boolean(payload);

}

function protectDocblocks(scanned, rule) {
  if (!rule) return scanned;
  for (let i = 0; i < scanned.length; i++) {
    if (scanned[i].code || !scanned[i].fragments.some(fragment => fragment.block && fragment.openedHere
      && fragment.text.startsWith('/**'))) continue;
    let end = i;
    while (end < scanned.length && end - i < 32
      && !scanned[end].fragments.some(fragment => fragment.block && fragment.closedHere)) end++;
    if (end >= scanned.length || end - i >= 32 || scanned.slice(i, end + 1).some(row => row.code)) continue;
    const body = scanned.slice(i, end + 1).map(row => row.text).join('\n')
      .replace(/^\s*\/\*\*/, '').replace(/\*\/\s*$/, '').split('\n')
      .map(line => line.replace(/^\s*\*\s?/, '').trim());
    const next = scanned.slice(end + 1, end + 9).map(row => row.text).join('\n')
      .replace(/^(?:\s*#\[[^\n]*\]\s*)*/, '');
    const declaration = /^\s*((?:(?:public|static|final|abstract)\s+)+)function\b/i.exec(next);
    const publicMethod = rule.public_methods && declaration && /\bpublic\b/i.test(declaration[1]);
    if (!body.some(Boolean) || !body.every(line => line.length <= 160 && (!line
      || (line.startsWith('@') ? annotationComment(line, rule, true) : publicMethod && !HISTORY_PATTERN.test(line))))) continue;
    for (const row of scanned.slice(i, end + 1)) {
      row.comment = false;
      row.protected = true;
      row.cleanable = false;
      for (const fragment of row.fragments) fragment.protected = true;
    }
    i = end;
  }
  return scanned;
}

function previousCode(scanned) {
  const row = scanned.findLast((entry) => entry.code);
  return row ? row.fragments.reduce((text, fragment) => text.replace(fragment.text, ''), row.text) : '';
}

const REGEX_BEFORE = /(?:^|[(,=:[&|?{;]|(?<![\w$)\]])!|=>|(?<![.$\w])(?:return|typeof|case|in|of|do|else|void|yield|await))\s*$/;

// @contract: a slash where an expression may start opens a regex literal; it must close on the same line.
function regexLiteralEnd(line, start, scanned) {
  if (line[start] !== '/' || '/*>'.includes(line[start + 1] || '/')) return -1;
  const before = line.slice(0, start).trim() ? line.slice(0, start) : previousCode(scanned);
  if (!REGEX_BEFORE.test(before)) return -1;
  let inClass = false;
  for (let i = start + 1; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '[') inClass = true;
    else if (line[i] === ']') inClass = false;
    else if (line[i] === '/' && !inClass) return '/*'.includes(line[i + 1] || ' ') ? -1 : i + 1;
  }
  return -1;
}

const FILE_TYPES = new Map([
  ['.sh', 'shell'], ['.bash', 'shell'], ['.zsh', 'shell'], ['.fish', 'fish'], ['.php', 'php'],
  ['.rb', 'ruby'], ['.rake', 'ruby'], ['.pl', 'perl'], ['.pm', 'perl'], ['.ps1', 'powershell'],
  ['.yml', 'yaml'], ['.yaml', 'yaml'], ['.env', 'env'], ['.properties', 'properties'],
  ['.ini', 'ini'], ['.cfg', 'ini'], ['.conf', 'conf'],
]);
const SPECIAL_TYPES = new Map([
  ['Dockerfile', 'docker'], ['Makefile', 'make'], ['GNUmakefile', 'make'],
  ['.gitignore', 'ignore'], ['.dockerignore', 'ignore'], ['.env', 'env'],
]);
const HEREDOC_TYPES = new Set(['shell', 'ruby', 'perl', 'docker', 'make']);
const SUBSTITUTION_TYPES = new Set(['shell', 'docker', 'make', 'yaml-block']);
const VALUE_QUOTE_TYPES = new Set(['yaml', 'env', 'properties', 'ini', 'conf']);
const PAIRED_DELIMITERS = { '(': ')', '[': ']', '{': '}', '<': '>' };
const PHP_HEREDOC = /<<<[ \t]*(["']?)([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)\1\s*$/;
const YAML_BLOCK = /(?:^\s*|(?:^|\s)-\s+|[:?]\s+|^---\s+)(?:[&!]\S*\s+)*[|>][-+0-9]*\s*$/;
const MAKE_DEFINE = /^\s*(?:(?:override|export|private)\s+)*define\s/;

function fileType(file) {
  if (!file) return null;
  const base = path.basename(file);
  return SPECIAL_TYPES.get(base) || FILE_TYPES.get(path.extname(base).toLowerCase()) || null;
}

const indentOf = (line) => line.length - line.trimStart().length;

// @contract: only a quote that begins a value or list item opens a string in data files.
function opensValue(prefix, type) {
  if (type === 'yaml') return /(?:^\s*|(?:^|\s)-\s+|[:?]\s+|[[{,]\s*)(?:[&!]\S*\s+)*$/.test(prefix);
  if (type === 'conf' && /\s$/.test(prefix)) return true;
  return /(?:^\s*|[=:]\s*|(?:^|\s)-\s+|[[{,]\s*)$/.test(prefix);
}

function heredocOpener(line, start, type) {
  let i = start + 2;
  const dash = line[i] === '-';
  const squiggle = line[i] === '~' && (type === 'ruby' || type === 'perl');
  if (dash || squiggle) i++;
  const spaced = /^[ \t]*/.exec(line.slice(i))[0].length;
  if (spaced && (type === 'ruby' || (type === 'perl' && !/["'`]/.test(line[i + spaced] || '')))) return null;
  i += spaced;
  if (!(type === 'shell' ? /[^\s<>|&;()=]/ : /[A-Za-z_\\'"`]/).test(line[i] || '')) return null;
  let word = '';
  while (i < line.length && !/[\s<>|&;()]/.test(line[i])) {
    const ch = line[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const close = line.indexOf(ch, i + 1);
      if (close === -1) break;
      word += line.slice(i + 1, close);
      i = close + 1;
    } else if (ch === '\\') {
      word += line[i + 1] || '';
      i += 2;
    } else if ((type === 'ruby' || type === 'perl') && !/\w/.test(ch)) {
      break;
    } else {
      word += ch;
      i++;
    }
  }
  return word ? { word, dash, squiggle, end: i } : null;
}

function literalOpener(line, i, type) {
  const before = line[i - 1] || '';
  if (type === 'ruby' && line[i] === '%' && !/[\w)\]}]/.test(before)) {
    const match = /^%([qQwWiIxrs]?)([^\w\s])/.exec(line.slice(i));
    if (match && (match[1] || match[2] !== '=')) return { open: match[2], length: match[0].length };
  }
  if (type === 'perl' && line[i] === 'q' && !/[\w$@%&:>{-]/.test(before)) {
    const match = /^q[qwx]?(?:#|\s*[^\w\s=,;)\]}>#])/.exec(line.slice(i));
    if (match) return { open: match[0].slice(-1), length: match[0].length };
  }
  return null;
}

// @contract: tokenizes one line, carrying open strings in stack and heredoc openers in pending.
function scanRegionLine(line, type, stack, pending) {
  const substitution = SUBSTITUTION_TYPES.has(type);
  const heredocs = HEREDOC_TYPES.has(type) || type === 'yaml-block';
  const escape = type === 'powershell' ? '`' : '\\';
  let i = 0;
  while (i < line.length) {
    const top = stack[stack.length - 1] || { kind: 'code' };
    const ch = line[i];
    const literal = top.kind === 'code' ? literalOpener(line, i, type) : null;
    if (top.kind === 'sq') {
      if (top.escapes && ch === '\\') i++;
      else if (ch === '\'') stack.pop();
    } else if (top.kind === 'lit') {
      if (ch === '\\') i++;
      else if (ch === top.close && top.depth) top.depth--;
      else if (ch === top.close) stack.pop();
      else if (ch === top.open) top.depth++;
    } else if (top.kind === 'arith') {
      if (ch === '(') top.depth++;
      else if (ch === ')' && top.depth) top.depth--;
      else if (ch === ')') {
        stack.pop();
        if (line[i + 1] === ')') i++;
      }
    } else if (ch === escape) {
      i++;
    } else if (substitution && line.startsWith('$((', i)) {
      stack.push({ kind: 'arith', depth: 0 });
      i += 2;
    } else if (substitution && line.startsWith('$(', i)) {
      stack.push({ kind: 'code', close: ')', depth: 0 });
      i++;
    } else if (substitution && ch === '`') {
      if (top.close === '`') stack.pop();
      else stack.push({ kind: 'code', close: '`', depth: 0 });
    } else if (top.kind === 'dq') {
      if (ch === '"') stack.pop();
    } else if (ch === '#' && (i === 0 || /[\s;|&()]/.test(line[i - 1]))) {
      return i;
    } else if (type === 'powershell' && line.startsWith('<#', i)) {
      return i;
    } else if (literal) {
      const close = PAIRED_DELIMITERS[literal.open];
      stack.push({ kind: 'lit', open: close ? literal.open : null, close: close || literal.open, depth: 0 });
      i += literal.length - 1;
    } else if (ch === '\'' || ch === '"') {
      if (!VALUE_QUOTE_TYPES.has(type) || opensValue(line.slice(0, i), type)) {
        const escapes = ['fish', 'ruby', 'perl', 'ignore'].includes(type) || (substitution && line[i - 1] === '$');
        stack.push(ch === '"' ? { kind: 'dq' } : { kind: 'sq', escapes });
      }
    } else if (substitution && line.startsWith('((', i)) {
      stack.push({ kind: 'arith', depth: 0 });
      i++;
    } else if (ch === '(') {
      if (top.close === ')') top.depth++;
    } else if (ch === ')') {
      if (top.close === ')' && top.depth) top.depth--;
      else if (top.close === ')') stack.pop();
    } else if (line.startsWith('<<<', i)) {
      i += 2;
    } else if (heredocs && line.startsWith('<<', i)) {
      const opener = heredocOpener(line, i, type === 'yaml-block' ? 'shell' : type);
      if (opener) pending.push(opener);
      i = opener ? opener.end - 1 : i + 1;
    }
    i++;
  }
  return line.length;
}

function terminates(line, opener, type, indent) {
  let candidate = line.slice(Math.min(indent, indentOf(line))).replace(/\r$/, '');
  const word = opener.word.replace(/\r$/, '');
  if (type === 'php') {
    candidate = candidate.trimStart();
    return candidate.startsWith(word) && !/^[\w\u0080-\uffff]/.test(candidate.slice(word.length));
  }
  if (opener.squiggle || (opener.dash && type === 'ruby')) candidate = candidate.trimStart();
  else if (opener.dash) candidate = candidate.replace(/^\t+/, '');
  else if (type === 'make') candidate = candidate.replace(/^\t/, '');
  return candidate === word;
}

function yamlBlock(lines, index, head) {
  let ref = indentOf(lines[index]);
  if (/^---\s/.test(head)) ref = -1;
  else if (/^\s*(?:[&!]\S*\s+)*[|>]/.test(head)) {
    const key = lines.slice(0, index).findLast((entry) => entry.trim() && !entry.trimStart().startsWith('#'));
    ref = key === undefined ? -1 : indentOf(key);
  }
  return { ref, indent: null, stack: [] };
}

// @security: heredoc bodies are content; anything that may be string content must never be removed.
function findRegions(lines, type) {
  const content = new Set();
  const unsure = new Set();
  if (!type) return { content, unsure };
  const unsureFrom = (start) => {
    for (let rest = start; rest < lines.length; rest++) unsure.add(rest);
  };
  const stack = [];
  const pending = [];
  let until = null;
  let block = null;
  let defines = 0;
  let continued = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replace(/\r$/, '');

    if (block) {
      const ends = block.ref < 0 ? /^(?:---|\.\.\.)(?:\s|$)/.test(line) : line.trim() && indentOf(line) <= block.ref;
      if (ends) block = null;
    }
    if (block) {
      unsure.add(index);
      if (block.indent === null && line.trim()) block.indent = indentOf(line);
      scanRegionLine(line, 'yaml-block', block.stack, pending);
    } else if (until) {
      unsure.add(index);
      if (until.test(line)) until = null;
      continue;
    } else if (type === 'php') {
      const match = !/^\s*(?:\/\/|#|\*|\/\*)/.test(line) && PHP_HEREDOC.exec(line);
      if (match) pending.push({ word: match[2] });
    } else if (type === 'make' && (defines || MAKE_DEFINE.test(line))) {
      unsure.add(index);
      if (MAKE_DEFINE.test(line)) defines++;
      else if (/^\s*endef\b/.test(line)) defines--;
      continue;
    } else if (type === 'perl' && /^=[A-Za-z]/.test(line) && !/^=cut\b/.test(line)) {
      unsure.add(index);
      until = /^=cut\b/;
      continue;
    } else if ((type === 'ruby' || type === 'perl') && /^__(?:END|DATA)__\s*$/.test(line)) {
      unsureFrom(index);
      break;
    } else {
      let code = line;
      if (stack.length) unsure.add(index);
      if (type === 'properties') {
        if (continued) unsure.add(index);
        continued = /\\*$/.exec(line)[0].length % 2 === 1;
      }
      if (type === 'powershell') {
        const here = /@(["'])\s*$/.exec(line);
        if (here) {
          until = new RegExp(`^${here[1]}@`);
          code = line.slice(0, here.index);
        } else if (line.includes('<#')) {
          unsure.add(index);
          if (!line.slice(line.lastIndexOf('<#') + 2).includes('#>')) until = /#>(?!.*<#)/;
        }
      }
      const commentAt = scanRegionLine(code, type, stack, pending);
      const head = line.slice(0, commentAt);
      if (type === 'yaml' && !stack.length && YAML_BLOCK.test(head)) block = yamlBlock(lines, index, head);
    }

    if (!pending.length) continue;
    const top = stack[stack.length - 1];
    if ((top && top.kind !== 'code') || (type !== 'php' && /\\*$/.exec(line)[0].length % 2 === 1)) continue;
    const indent = block ? block.indent || 0 : 0;
    for (const opener of pending.splice(0)) {
      let end = index + 1;
      while (end < lines.length && !terminates(lines[end], opener, type, indent)) end++;
      if (end >= lines.length) {
        unsureFrom(index + 1);
        return { content, unsure };
      }
      for (let body = index + 1; body < end; body++) content.add(body);
      if (type !== 'php') content.add(end);
      index = type === 'php' ? end - 1 : end;
    }
  }
  return { content, unsure };
}

function scanText(text, language, extraMarkers = [], docblocks = null, file = null) {
  const spec = SPECS[language];
  if (!spec) throw new Error(`unsupported language: ${language}`);
  const lines = text.split('\n');
  const state = { block: null, quote: null };
  const scanned = [];
  const regions = findRegions(lines, fileType(file));

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const fragments = [];
    let code = false;
    let i = 0;

    if (regions.content.has(lineIndex)) {
      scanned.push({ line: lineIndex + 1, text: line, code: Boolean(line.trim()), comment: false,
        protected: false, cleanable: false, fragments });
      continue;
    }

    while (i < line.length) {
      if (state.block) {
        const close = line.indexOf(state.block.close, i);
        const end = close === -1 ? line.length : close + state.block.close.length;
        fragments.push({
          text: line.slice(i, end),
          protected: state.block.protected,
          block: true,
          openedHere: false,
          closedHere: close !== -1,
        });
        i = end;
        if (close === -1) break;
        state.block = null;
        continue;
      }

      if (state.quote) {
        code = true;
        if (state.quote.length > 1 && line.startsWith(state.quote, i)) {
          i += state.quote.length;
          state.quote = null;
          continue;
        }
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (state.quote.length === 1 && line[i] === state.quote) state.quote = null;
        i++;
        continue;
      }

      const lineToken = spec.line.find(
        (token) =>
          line.startsWith(token, i) &&
          (token !== '#' || i === 0 || /\s/.test(line[i - 1])),
      );
      if (lineToken) {
        const fragment = line.slice(i);
        fragments.push({
          text: fragment,
          protected:
            line.trimStart().startsWith('#!') ||
            protectedComment(fragment) ||
            markerComment(fragment, extraMarkers) || annotationComment(commentBody(fragment), docblocks, fragment.trim().startsWith('/**')),
          block: false,
          openedHere: true,
          closedHere: true,
        });
        break;
      }

      const blockOpen = spec.block[0] && line.startsWith(spec.block[0], i);
      if (blockOpen) {
        const close = line.indexOf(spec.block[1], i + spec.block[0].length);
        const end = close === -1 ? line.length : close + spec.block[1].length;
        const fragment = line.slice(i, end);
        const isProtected =
          protectedComment(fragment) || (close !== -1
            && (markerComment(fragment, extraMarkers) || annotationComment(commentBody(fragment), docblocks, fragment.trim().startsWith('/**'))));
        fragments.push({
          text: fragment,
          protected: isProtected,
          block: true,
          openedHere: true,
          closedHere: close !== -1,
        });
        if (close === -1) {
          state.block = { close: spec.block[1], protected: isProtected };
          break;
        }
        i = end;
        continue;
      }

      const regexEnd = language === 'js' ? regexLiteralEnd(line, i, scanned) : -1;
      if (regexEnd !== -1) {
        code = true;
        i = regexEnd;
        continue;
      }

      const tripleQuote = (spec.triple || []).find((token) => line.startsWith(token, i));
      if (tripleQuote) {
        code = true;
        state.quote = tripleQuote;
        i += tripleQuote.length;
        continue;
      }

      const quote = spec.quotes.find((token) => line[i] === token);
      if (quote) {
        code = true;
        state.quote = quote;
        i++;
        continue;
      }

      if (!/\s/.test(line[i])) code = true;
      i++;
    }

    if (state.quote && state.quote.length === 1 && state.quote !== '`') {
      const backslashes = (line.match(/\\+$/) || [''])[0].length;
      if (backslashes % 2 === 0) state.quote = null;
    }

    const normal = fragments.filter((fragment) => !fragment.protected);
    const hasComment = normal.length > 0;
    const protectedOnly = fragments.length > 0 && !hasComment;
    const commentOnly = hasComment && !code;
    const cleanable = commentOnly && !regions.unsure.has(lineIndex)
      && normal.every((fragment) => !fragment.block
        || (fragment.openedHere && fragment.closedHere));

    scanned.push({
      line: lineIndex + 1,
      text: line,
      code,
      comment: hasComment,
      protected: protectedOnly,
      cleanable,
      fragments,
    });
  }
  return protectDocblocks(scanned, ['c-like', 'js'].includes(language) ? docblocks : null);
}

function parseQuotedPath(value) {
  if (!value.startsWith('"')) return value;
  try { return JSON.parse(value); } catch { return value; }
}

function diffPath(value, prefix) {
  if (value === '/dev/null') return null;
  const decoded = parseQuotedPath(value);
  return decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
}

function parseDiff(diff) {
  const changes = new Map();
  let file = null;
  let oldFile = null;
  let hunk = null;
  const finishHunk = () => {
    if (!file || !hunk) return;
    const change = changes.get(file);
    if (!change) return;
    const pairs = Math.min(hunk.removed.length, hunk.added.length);
    for (let index = 0; index < pairs; index++) {
      change.edited.set(hunk.added[index], hunk.removed[index]);
    }
  };
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      finishHunk();
      file = null;
      oldFile = null;
      hunk = null;
      continue;
    }
    if (raw.startsWith('--- ') && !hunk) {
      oldFile = diffPath(raw.slice(4), 'a/');
      continue;
    }
    if (raw.startsWith('+++ ') && !hunk) {
      file = diffPath(raw.slice(4), 'b/');
      continue;
    }
    const header = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (header) {
      finishHunk();
      if (!file) {
        hunk = null;
        continue;
      }
      hunk = {
        oldLine: Number(header[1]),
        newLine: Number(header[2]),
        removed: [],
        added: [],
      };
      continue;
    }
    if (!file || !hunk || raw.length === 0) continue;
    if (raw[0] === '+') {
      if (!changes.has(file)) {
        changes.set(file, { additions: new Set(), edited: new Map(), preimagePath: oldFile || file });
      }
      const change = changes.get(file);
      change.additions.add(hunk.newLine);
      hunk.added.push(hunk.newLine);
      hunk.newLine++;
      continue;
    }
    if (raw[0] === '-') {
      hunk.removed.push(hunk.oldLine);
      hunk.oldLine++;
      continue;
    }
    if (raw[0] === ' ') {
      hunk.oldLine++;
      hunk.newLine++;
    }
  }
  finishHunk();
  return changes;
}

function git(worktree, args) {
  try {
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
    return execFileSync('git', ['-C', worktree, ...args], {
      env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const detail = error.stderr ? String(error.stderr).trim() : error.message;
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

function repositorySlug(root) {
  if (!root) return null;
  let remote;
  try { remote = git(root, ['remote', 'get-url', 'origin']).trim(); } catch { return null; }
  let remotePath = remote;
  const scp = remote.match(/^[^/]+@[^:]+:(.+)$/);
  if (scp) remotePath = scp[1];
  else {
    try {
      const url = new URL(remote);
      if (url.protocol !== 'file:') remotePath = url.pathname;
    } catch {}
  }
  const parts = remotePath.replace(/\.git$/i, '').split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return null;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function extraMarkers({ projectRoot, repo }) {
  if (!projectRoot || !repo) return [];
  try {
    const loaded = loadConfig(projectRoot);
    if (!loaded.valid) return [];
    const configured = repoValue(loaded, 'comment_markers', repo);
    if (!Array.isArray(configured)) return [];
    return configured.filter((token) => {
      const chars = typeof token === 'string' ? [...token] : [];
      return chars.length >= 1 && chars.length <= 64 && !/\s/.test(token)
        && !chars.some((char) => COMMENT_MARKER_REGEX_METACHARS.has(char));
    });
  } catch {
    return [];
  }
}

function docblockRules({ projectRoot, repo }) {
  if (!projectRoot || !repo) return null;
  const config = loadConfig(projectRoot);
  return config.valid ? repoValue(config, 'comment_docblocks', repo) : null;
}

function resolveBase(worktree, requested) {
  const candidates = requested.startsWith('refs/') || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(requested)
    ? [requested]
    : requested.startsWith('origin/')
      ? [requested, `refs/remotes/${requested}`]
      : [`refs/remotes/origin/${requested}`, requested, `refs/heads/${requested}`];
  for (const candidate of candidates) {
    try {
      const value = execFileSync('git', [
        '-C', worktree, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`,
      ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (value) return value;
    } catch {}
  }
  throw new Error(`base ref cannot be resolved in ${worktree}: ${requested}`);
}

function contained(worktree, relative) {
  const root = path.resolve(worktree);
  const candidate = path.resolve(root, relative);
  const fromRoot = path.relative(root, candidate);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
    throw new Error(`diff path escapes worktree: ${relative}`);
  }
  return candidate;
}

function diffFor(worktree, base, workingTree, head = 'HEAD', directRange = false) {
  const revision = workingTree ? base : directRange ? `${base}..${head}` : `${base}...${head}`;
  return git(worktree, [
    'diff', '--unified=0', '--no-color', '--no-ext-diff', '--find-renames',
    '--diff-filter=ACMR', revision, '--',
  ]);
}

function ratioFor(comments, code) {
  if (!comments) return 0;
  if (!code) return null;
  return comments / code;
}

function analyze(worktree, base, options = {}) {
  const resolvedBase = resolveBase(worktree, base);
  const workingTree = Boolean(options.workingTree);
  if (workingTree && options.head) throw new Error('a pinned commit cannot be checked in working-tree mode');
  const baseRevision = git(worktree, ['rev-parse', '--verify', `${resolvedBase}^{commit}`]).trim();
  const head = workingTree ? null : git(worktree, ['rev-parse', '--verify', `${options.head || 'HEAD'}^{commit}`]).trim();
  const diff = diffFor(worktree, baseRevision, workingTree, head, options.directRange);
  const preimage = workingTree || options.directRange
    ? baseRevision
    : git(worktree, ['merge-base', baseRevision, head]).trim();
  const changes = parseDiff(diff);
  const projectRoot = options.projectRoot || null;
  const repo = options.repo || repositorySlug(worktree);
  const configuredMarkers = extraMarkers({ projectRoot, repo });
  const configuredDocblocks = docblockRules({ projectRoot, repo });
  const allowedMarkers = [...new Set([...BUILTIN_MARKERS, ...configuredMarkers])];
  const files = [];
  const skipped = [];
  let totals = {
    added_lines: 0,
    code_lines: 0,
    comment_lines: 0,
    protected_comment_lines: 0,
    cleanable_comment_lines: 0,
    manual_comment_lines: 0,
  };

  for (const [relative, change] of changes) {
    if (isDevelopmentArtifact(relative)) {
      skipped.push({ path: relative, reason: 'development-artifact' });
      continue;
    }
    const language = languageFor(relative);
    if (!language) {
      skipped.push({ path: relative, reason: 'unsupported-file-type' });
      continue;
    }
    const file = contained(worktree, relative);
    if (workingTree || !options.head) {
      let stat;
      try { stat = fs.lstatSync(file); } catch (error) { throw new Error(`changed file cannot be read: ${relative}: ${error.message}`); }
      if (stat.isSymbolicLink()) throw new Error(`changed file is a symlink: ${relative}`);
      if (!stat.isFile()) throw new Error(`changed path is not a regular file: ${relative}`);
    }
    if (!workingTree) {
      const mode = git(worktree, ['ls-tree', head, '--', relative]);
      if (!/^100(?:644|755) blob /.test(mode)) throw new Error(`changed path is not a regular committed file: ${relative}`);
    }
    const content = workingTree ? fs.readFileSync(file) : Buffer.from(git(worktree, ['show', `${head}:${relative}`]));
    if (relative.startsWith(GENERATED_PREFIX)) {
      const source = relative.slice(GENERATED_PREFIX.length);
      if (!['scripts/', 'plugins/delivery-pipeline/', 'capabilities/delivery-pipeline/']
        .some(prefix => source.startsWith(prefix))) {
        throw new Error(`unrecognized generated Shipyard path: ${relative}`);
      }
      const canonical = contained(worktree, source);
      const canonicalContent = workingTree
        ? (fs.existsSync(canonical) && !fs.lstatSync(canonical).isSymbolicLink() ? fs.readFileSync(canonical) : null)
        : Buffer.from(git(worktree, ['show', `${head}:${source}`]));
      if (!canonicalContent || !content.equals(canonicalContent)) {
        throw Object.assign(new Error(`generated Shipyard package differs from canonical source: ${relative}`),
          { code: 'GENERATED_COPY_DIFFERS', path: relative });
      }
      skipped.push({ path: relative, reason: 'verified-generated-copy' });
      continue;
    }
    if (content.includes(0)) {
      skipped.push({ path: relative, reason: 'binary-file' });
      continue;
    }
    const scanned = scanText(content.toString('utf8'), language, configuredMarkers, configuredDocblocks, relative);
    let baseScanned = [];
    if (change.edited.size) {
      try {
        const baseContent = git(worktree, ['show', `${preimage}:${change.preimagePath}`]);
        baseScanned = scanText(baseContent, languageFor(change.preimagePath), configuredMarkers,
          configuredDocblocks, change.preimagePath);
      } catch {}
    }
    const findings = [];
    const counts = {
      added_lines: 0,
      code_lines: 0,
      comment_lines: 0,
      protected_comment_lines: 0,
      cleanable_comment_lines: 0,
      manual_comment_lines: 0,
    };
    for (const line of [...change.additions].sort((a, b) => a - b)) {
      const item = scanned[line - 1];
      if (!item) throw new Error(`diff line is outside file: ${relative}:${line}`);
      const previousLine = change.edited.get(line);
      const previous = previousLine ? baseScanned[previousLine - 1] : null;
      const wasComment = previous && (previous.comment || previous.protected);
      const isComment = item.comment || item.protected;
      if (wasComment && isComment) {
        findings.push({
          line,
          kind: 'edited_comment',
          text: item.text.trim().slice(0, 160),
        });
        continue;
      }
      counts.added_lines++;
      if (item.code) counts.code_lines++;
      if (item.comment) {
        counts.comment_lines++;
        if (item.cleanable) counts.cleanable_comment_lines++;
        else counts.manual_comment_lines++;
      } else if (item.protected) {
        counts.protected_comment_lines++;
      }
      if (item.comment) {
        findings.push({
          line,
          kind: item.cleanable ? 'cleanable' : 'manual',
          text: item.text.trim().slice(0, 160),
        });
      }
    }
    const violation = counts.comment_lines > 0;
    const entry = {
      path: relative,
      language,
      ...counts,
      ratio: ratioFor(counts.comment_lines, counts.code_lines),
      violation,
      findings,
    };
    files.push(entry);
    for (const key of Object.keys(totals)) totals[key] += counts[key];
  }

  const violations = files.filter((file) => file.violation);
  if (workingTree && diffFor(worktree, baseRevision, true, head) !== diff) {
    throw new Error('working tree changed during comment analysis; retry the check');
  }
  return {
    base: resolvedBase,
    requested_base: base,
    worktree,
    working_tree: Boolean(options.workingTree),
    policy: {
      mode: 'strict',
      max_marker_length: MAX_MARKER_LENGTH,
      allowed_markers: allowedMarkers,
      scope: 'non-allowed comments on added lines in supported code/config files',
      per_file: true,
    },
    ok: violations.length === 0,
    files,
    skipped,
    violations: violations.map((file) => file.path),
    totals: {
      ...totals,
      ratio: ratioFor(totals.comment_lines, totals.code_lines),
    },
  };
}

function flag(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`--${name} requires a value`);
  return value;
}

function argumentsFor(argv) {
  const valueFlags = new Set(['--worktree', '--base', '--project-root', '--head', '--graph']);
  const positionals = argv.filter((value, index) => !value.startsWith('--') && !valueFlags.has(argv[index - 1]));
  const command = positionals[0];
  const ticket = positionals[1];
  if (!['check', 'clean'].includes(command) || !ticket) {
    throw new Error('usage: comment-policy.cjs check|clean <ticket> --worktree <path> --base <ref> [--project-root <path>] [--head <commit>|--working-tree] [--graph <dir>] [--json] [--apply]');
  }
  const worktree = flag(argv, 'worktree');
  const base = flag(argv, 'base');
  if (!worktree || !base) throw new Error('usage: comment-policy.cjs check|clean <ticket> --worktree <path> --base <ref> [--project-root <path>] [--head <commit>|--working-tree] [--graph <dir>] [--json] [--apply]');
  return {
    command,
    ticket,
    worktree: path.resolve(worktree),
    base,
    json: argv.includes('--json'),
    apply: argv.includes('--apply'),
    workingTree: argv.includes('--working-tree'),
    head: flag(argv, 'head'),
  };
}

function resolveProjectRoot(argv) {
  const supplied = flag(argv, 'project-root');
  if (supplied) return path.resolve(supplied);
  if (process.env.SHIPYARD_PROJECT_ROOT) return path.resolve(process.env.SHIPYARD_PROJECT_ROOT);
  return null;
}

function printCheck(result, ticket) {
  if (result.ok) {
    console.log(`comment-policy: ${ticket} OK — ${result.totals.comment_lines} non-allowed comment line(s) / ${result.totals.code_lines} code line(s)`);
    if (result.skipped.length) console.log(`comment-policy: skipped ${result.skipped.length} unsupported or binary file(s)`);
    return;
  }
  console.error(`comment-policy: ${ticket} BLOCKED — added comments must be indispensable one-line markers or required directives in ${result.violations.length} file(s)`);
  for (const file of result.files.filter((entry) => entry.violation)) {
    console.error(`  - ${file.path}: ${file.comment_lines} non-allowed comment line(s); cleanable ${file.cleanable_comment_lines}, manual ${file.manual_comment_lines}`);
  }
  console.error(`comment-policy: run clean ${ticket} --worktree ${result.worktree} --base ${result.base} --json for a dry run`);
}

function printClean(result, ticket, before, removed = []) {
  if (result.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (before.ok) {
    console.log(`comment-policy: ${ticket} OK — no cleanup needed`);
    return;
  }
  const cleanable = before.files.flatMap((file) => file.findings
    .filter((finding) => finding.kind === 'cleanable')
    .map((finding) => `${file.path}:${finding.line}`));
  if (!removed.length) {
    console.error(`comment-policy: ${ticket} cleanup preview — ${cleanable.length} removable line(s)`);
    for (const item of cleanable) console.error(`  - ${item}`);
    if (before.files.some((file) => file.manual_comment_lines)) {
      console.error('comment-policy: manual comments remain; remove or justify them before push');
    }
    return;
  }
  console.log(`comment-policy: ${ticket} removed ${removed.length} comment line(s); rerun verification, commit the removal without amending, and run check again`);
  if (!result.ok) console.error('comment-policy: manual comments remain; remove or justify them before push');
}

function assertCleanupConfig(projectRoot) {
  const config = loadConfig(projectRoot);
  if (config.valid) return;
  const invalidConfigPath = config.error && config.error.file ? config.error.file : config.file;
  throw new Error(`clean --apply refused: invalid project config at ${invalidConfigPath}`);
}

function removalPlan(worktree, file, cleanable, markers, docblocks) {
  const target = contained(worktree, file.path);
  if (!fs.lstatSync(target).isFile()) return null;
  const bytes = fs.readFileSync(target);
  const content = bytes.toString('utf8');
  if (!Buffer.from(content).equals(bytes)) return null;
  const scanned = scanText(content, file.language, markers, docblocks, file.path);
  const lines = new Set();
  for (const finding of cleanable) {
    const item = scanned[finding.line - 1];
    if (!item || !item.comment || !item.cleanable || item.text.trim().slice(0, 160) !== finding.text) return null;
    lines.add(finding.line);
  }
  return { target, lines, next: content.split('\n').filter((_, index) => !lines.has(index + 1)).join('\n') };
}

const boundedFinding = (file, line, text) => ({ path: file.slice(0, 512), line, text: text.slice(0, 160) });

// @security: deletes only cleanable lines, only in declared files without a generated copy; creates no ref.
function cleanWorkingTree({ worktree, base, files_modified: declared, expectedHead, caseOnlyRenames, projectRoot = null }) {
  if (projectRoot) assertCleanupConfig(projectRoot);
  const { scopedTree, scopeMatcher } = require('./delivery-commit-finalizer.cjs');
  const snapshot = scopedTree({ worktree, files_modified: declared, expectedHead, caseOnlyRenames });
  const commit = git(worktree, ['-c', 'user.name=shipyard', '-c', 'user.email=shipyard@invalid',
    'commit-tree', snapshot.tree, '-p', snapshot.head, '-m', 'comment cleanup snapshot']).trim();
  let report;
  try {
    report = analyze(worktree, base, { head: commit, projectRoot });
  } catch (error) {
    if (error.code !== 'GENERATED_COPY_DIFFERS') throw error;
    return { removed: 0, remaining: [boundedFinding(error.path, 1,
      'generated copy differs from its source; regenerate the package')] };
  }
  let ignoreCase = false;
  try { ignoreCase = git(worktree, ['config', '--type=bool', '--get', 'core.ignorecase']).trim() === 'true'; } catch {}
  const { covered } = scopeMatcher(declared, ignoreCase);
  const repo = repositorySlug(worktree);
  const markers = extraMarkers({ projectRoot, repo });
  const docblocks = docblockRules({ projectRoot, repo });
  const plans = [];
  const remaining = [];
  for (const file of report.files.filter((entry) => covered(entry.path))) {
    const findings = file.findings.filter((finding) => finding.kind !== 'edited_comment');
    const generated = fs.existsSync(path.join(worktree, GENERATED_PREFIX, file.path));
    const cleanable = generated ? [] : findings.filter((finding) => finding.kind === 'cleanable');
    const plan = cleanable.length ? removalPlan(worktree, file, cleanable, markers, docblocks) : null;
    if (plan) plans.push(plan);
    let above = 0;
    for (const finding of findings) {
      if (plan && plan.lines.has(finding.line)) above++;
      else remaining.push(boundedFinding(file.path, finding.line - above, finding.text));
    }
  }
  for (const plan of plans) fs.writeFileSync(plan.target, plan.next);
  return { removed: plans.reduce((total, plan) => total + plan.lines.size, 0),
    remaining: remaining.slice(0, MAX_REMAINING_FINDINGS) };
}

function ticketFiles(argv, input, projectRoot) {
  const { resolveGraphDir, declaredFiles } = require('./graph-dir.cjs');
  const own = projectRoot && path.join(projectRoot, '.planning', 'graph');
  const explicit = argv.includes('--graph') || process.env.SHIPYARD_GRAPH_DIR;
  const graphDir = !explicit && own && fs.existsSync(path.join(own, 'tickets.json'))
    ? own : resolveGraphDir(argv, input.worktree).dir;
  let files;
  try {
    const graph = JSON.parse(fs.readFileSync(path.join(graphDir, 'tickets.json'), 'utf8'));
    files = declaredFiles(graph.tickets?.[input.ticket], input.ticket, graphDir);
  } catch (error) {
    throw new Error(`clean --working-tree --apply cannot read the ticket graph at ${graphDir}: ${error.message}`);
  }
  if (!files.length) throw new Error(`clean --working-tree --apply found no declared files for ${input.ticket} in ${graphDir}`);
  return files;
}

function cleanUncommitted(argv, input, projectRoot) {
  const outcome = cleanWorkingTree({ worktree: input.worktree, base: input.base,
    files_modified: ticketFiles(argv, input, projectRoot), projectRoot });
  const ok = !outcome.remaining.length;
  if (input.json) {
    console.log(JSON.stringify({ ticket: input.ticket, command: 'clean', apply: true, working_tree: true, ok, ...outcome }, null, 2));
  } else {
    console.log(`comment-policy: ${input.ticket} removed ${outcome.removed} comment line(s) from the working tree; nothing was committed`);
    if (!ok) console.error('comment-policy: findings remain; remove or rewrite them before push');
    for (const finding of outcome.remaining) console.error(`  - ${finding.path}:${finding.line} ${finding.text}`);
  }
  return ok ? 0 : 1;
}

function applyCleanup(input, before) {
  const dirty = git(input.worktree, ['status', '--porcelain', '--untracked-files=no']).trim();
  if (dirty) throw new Error('clean --apply requires a clean tracked worktree; commit the change before cleanup');
  const removed = [];
  for (const file of before.files) {
    const lines = file.findings
      .filter((finding) => finding.kind === 'cleanable')
      .map((finding) => finding.line)
      .sort((a, b) => b - a);
    if (!lines.length) continue;
    const target = contained(input.worktree, file.path);
    const content = fs.readFileSync(target, 'utf8');
    const scanned = scanText(content, file.language, [], null, file.path);
    for (const line of lines) {
      const item = scanned[line - 1];
      if (!item || !item.comment || !item.cleanable) throw new Error(`file changed while cleaning: ${file.path}:${line}`);
      scanned[line - 1].remove = true;
      removed.push({ path: file.path, line });
    }
    const next = content.split('\n').filter((_, index) => !scanned[index].remove).join('\n');
    fs.writeFileSync(target, next);
  }
  return removed;
}

function main(argv = process.argv.slice(2)) {
  const input = argumentsFor(argv);
  const options = {
    projectRoot: resolveProjectRoot(argv),
    repo: repositorySlug(input.worktree),
    workingTree: input.workingTree,
    head: input.head,
  };
  if (input.command === 'clean' && input.head) throw new Error('clean does not accept --head; check a pinned commit without changing disk');
  if (input.command === 'clean' && input.apply && options.projectRoot) assertCleanupConfig(options.projectRoot);
  if (input.command === 'clean' && input.apply && input.workingTree) {
    return cleanUncommitted(argv, input, options.projectRoot);
  }
  const before = analyze(input.worktree, input.base, options);
  if (input.command === 'check') {
    if (input.json) console.log(JSON.stringify({ ticket: input.ticket, ...before }, null, 2));
    else printCheck(before, input.ticket);
    return before.ok ? 0 : 1;
  }
  if (!input.apply) {
    const result = {
      ticket: input.ticket,
      command: 'clean',
      apply: false,
      ok: before.ok,
      json: input.json,
      before,
    };
    printClean(result, input.ticket, before);
    return before.ok ? 0 : 1;
  }
  const removed = applyCleanup(input, before);
  const after = analyze(input.worktree, input.base, { ...options, workingTree: true });
  const result = {
    ticket: input.ticket,
    command: 'clean',
    apply: true,
    removed,
    before,
    after,
    ok: after.ok,
    json: input.json,
  };
  printClean(result, input.ticket, before, removed);
  return result.ok ? 0 : 1;
}

module.exports = {
  MAX_MARKER_LENGTH,
  COMMENT_POLICY_SENTENCE,
  repositorySlug,
  extraMarkers,
  languageFor,
  protectedComment,
  markerComment,
  scanText,
  parseDiff,
  analyze,
  cleanWorkingTree,
  argumentsFor,
  main,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`comment-policy: ${error.message}\n`);
    process.exitCode = 2;
  }
}
