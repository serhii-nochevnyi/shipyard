#!/usr/bin/env node
'use strict';

const { isDevelopmentArtifact } = require('./development-artifacts.cjs');

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadConfig, repoValue } = require('./pipeline-config.cjs');

const MAX_MARKER_LENGTH = 120;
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

function scanText(text, language, extraMarkers = [], docblocks = null) {
  const spec = SPECS[language];
  if (!spec) throw new Error(`unsupported language: ${language}`);
  const lines = text.split('\n');
  const state = { block: null, quote: null };
  const scanned = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const fragments = [];
    let code = false;
    let i = 0;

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
    const cleanable = commentOnly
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
    const generatedPrefix = 'plugins/shipyard/host/';
    if (relative.startsWith(generatedPrefix)) {
      const source = relative.slice(generatedPrefix.length);
      if (!['scripts/', 'plugins/delivery-pipeline/', 'capabilities/delivery-pipeline/']
        .some(prefix => source.startsWith(prefix))) {
        throw new Error(`unrecognized generated Shipyard path: ${relative}`);
      }
      const canonical = contained(worktree, source);
      const canonicalContent = workingTree
        ? (fs.existsSync(canonical) && !fs.lstatSync(canonical).isSymbolicLink() ? fs.readFileSync(canonical) : null)
        : Buffer.from(git(worktree, ['show', `${head}:${source}`]));
      if (!canonicalContent || !content.equals(canonicalContent)) {
        throw new Error(`generated Shipyard package differs from canonical source: ${relative}`);
      }
      skipped.push({ path: relative, reason: 'verified-generated-copy' });
      continue;
    }
    if (content.includes(0)) {
      skipped.push({ path: relative, reason: 'binary-file' });
      continue;
    }
    const scanned = scanText(content.toString('utf8'), language, configuredMarkers, configuredDocblocks);
    let baseScanned = [];
    if (change.edited.size) {
      try {
        const baseContent = git(worktree, ['show', `${preimage}:${change.preimagePath}`]);
        baseScanned = scanText(baseContent, languageFor(change.preimagePath), configuredMarkers, configuredDocblocks);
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
  const valueFlags = new Set(['--worktree', '--base', '--project-root', '--head']);
  const positionals = argv.filter((value, index) => !value.startsWith('--') && !valueFlags.has(argv[index - 1]));
  const command = positionals[0];
  const ticket = positionals[1];
  if (!['check', 'clean'].includes(command) || !ticket) {
    throw new Error('usage: comment-policy.cjs check|clean <ticket> --worktree <path> --base <ref> [--project-root <path>] [--head <commit>|--working-tree] [--json] [--apply]');
  }
  const worktree = flag(argv, 'worktree');
  const base = flag(argv, 'base');
  if (!worktree || !base) throw new Error('usage: comment-policy.cjs check|clean <ticket> --worktree <path> --base <ref> [--project-root <path>] [--head <commit>|--working-tree] [--json] [--apply]');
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
  console.log(`comment-policy: ${ticket} removed ${removed.length} comment line(s); rerun verification, amend the commit, and run check again`);
  if (!result.ok) console.error('comment-policy: manual comments remain; remove or justify them before push');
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
    const scanned = scanText(content, file.language);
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
  if (input.command === 'clean' && input.apply && options.projectRoot) {
    const config = loadConfig(options.projectRoot);
    if (!config.valid) {
      const invalidConfigPath = config.error && config.error.file ? config.error.file : config.file;
      throw new Error(`clean --apply refused: invalid project config at ${invalidConfigPath}`);
    }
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
    requires_amend: removed.length > 0,
  };
  printClean(result, input.ticket, before, removed);
  return result.ok ? 0 : 1;
}

module.exports = {
  MAX_MARKER_LENGTH,
  repositorySlug,
  extraMarkers,
  languageFor,
  protectedComment,
  markerComment,
  scanText,
  parseDiff,
  analyze,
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
