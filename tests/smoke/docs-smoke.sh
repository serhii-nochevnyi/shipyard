#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

fail() {
  echo "docs smoke: $*" >&2
  exit 1
}

[[ -f README.md ]] || fail "README.md is missing"
[[ -f Makefile ]] || fail "Makefile is missing"

for word in docker container kubernetes k8s dockerfile compose image entrypoint; do
  if grep -Eiq "(^|[^[:alnum:]_])$word([^[:alnum:]_]|$)" README.md; then
    fail "README still documents the retired $word path"
  fi
done

for retired in \
  Dockerfile Dockerfile.base docker-compose.yml .env.example config/mcp-config.default.json \
  k8s scripts/dev.sh scripts/entrypoint.sh scripts/install-claude-plugins.sh \
  scripts/bootstrap-atlassian-rovo-oauth.sh scripts/shipyard-trust.sh \
  scripts/sync-karpathy-skills.sh scripts/sync-local-ssh-config.sh \
  tests/smoke/base-image-smoke.sh tests/smoke/overlay-image-smoke.sh \
  tests/smoke/runtime-smoke.sh tests/smoke/mcp-runtime-smoke.sh \
  tests/smoke/k8s-manifest-smoke.sh tests/smoke/ssh-sync-smoke.sh
 do
  [[ ! -e "$retired" ]] || fail "retired execution path remains: $retired"
done

for cmd in route investigate decompose deliver bench; do
  grep -q "/shipyard:$cmd" README.md || fail "README misses /shipyard:$cmd"
  grep -q "\$shipyard:shipyard-$cmd" README.md || fail "README misses marketplace skill shipyard-$cmd"
done

node -e 'const fs = require("node:fs");
const path = require("node:path");

const root = process.cwd();
const plugin = JSON.parse(fs.readFileSync(path.join(root, "plugins/delivery-pipeline/.claude-plugin/plugin.json"), "utf8"));
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
for (const command of plugin.commands) {
  const name = path.basename(command, ".md");
  if (!readme.includes("/shipyard:" + name)) throw new Error("README misses plugin command " + name);
}
const capability = JSON.parse(fs.readFileSync(
  path.join(root, "capabilities/delivery-pipeline/capability.json"), "utf8"
));
const match = readme.match(/"codex_models":\s*"([^"]+)"/);
if (!match) throw new Error("README misses the Codex palette example");
if (match[1] !== capability.config["delivery_pipeline.codex_models"].default) {
  throw new Error("README Codex palette differs from capability.json");
}'

node <<'NODE'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const launcher = 'bash scripts/ensure-gsd-core.sh --launch-marketplace';
for (const [file, count] of [['README.md', 2]]) {
  const text = fs.readFileSync(file, 'utf8');
  const examples = [...text.matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)].flatMap(match => match[1].split('\n'));
  const routes = examples.filter(line => /install-shipyard-marketplace\.cjs|--launch-marketplace/.test(line));
  assert.equal(routes.length, count, file + ' primary marketplace example count');
  for (const route of routes) assert.equal(route, launcher + ' codex --source "$PWD"', file + ' must preserve guarded runtime/source');
}
const make = fs.readFileSync('Makefile', 'utf8');
assert.ok(make.includes('package-shipyard-codex:\n\tsource scripts/ensure-gsd-core.sh --library && validate_isolated_node_options && node scripts/package-shipyard-codex.cjs\n'));
assert.ok(make.includes('install-shipyard-codex: package-shipyard-codex\n'));
assert.ok(make.includes('dogfood_root = $(shell source scripts/ensure-gsd-core.sh --library && validate_isolated_node_options && SHIPYARD_DOGFOOD_RUNTIME='));
for (const [target, runtime, source] of [
  ['install-shipyard-marketplace-codex', 'codex', ''],
  ['install-shipyard-marketplace-claude', 'claude', ''],
  ['install-shipyard-codex', 'codex', ' --source "$(CURDIR)"'],
]) {
  const recipe = make.match(new RegExp('^' + target + '(?:: package-shipyard-codex|:)\\n((?:\\t[^\\n]*\\n)+)', 'm'));
  assert.ok(recipe, target + ' recipe missing');
  const lines = recipe[1].trim().split('\n').map(line => line.trim());
  assert.deepEqual(lines.filter(line => /install-shipyard-marketplace\.cjs|--launch-marketplace/.test(line)),
    [launcher + ' ' + runtime + source], target + ' must preserve guarded runtime/source');
  if (source) {
    assert.deepEqual(lines, [
      launcher + ' ' + runtime + source,
    ], target + ' must validate before package Node startup and retain generation');
  }
}
NODE

while IFS= read -r target; do
  [[ -z "$target" ]] && continue
  grep -qE "^$target:" Makefile || fail "README references missing make target: $target"
done < <(grep -oE 'make [a-z][a-z0-9-]+' README.md | awk '{print $2}' | sort -u)

grep -q '^### Launch and upgrade$' README.md || fail "README misses the Launch and upgrade section"
grep -q -- '--preflight' README.md || fail "README misses --preflight"
for host in claude-delivery-host claude-investigation-host claude-decompose-host claude-role-host \
  codex-delivery-host codex-decompose-host codex-planning-context-host; do
  grep -q "$host\.cjs" README.md || fail "README does not name host entry $host.cjs"
done
while IFS= read -r script; do
  [[ -z "$script" ]] && continue
  [[ -f "plugins/delivery-pipeline/scripts/$script" ]] || fail "README names a missing host script: $script"
done < <(grep -oE '(claude|codex)-[a-z-]+-host\.cjs' README.md | sort -u)
grep -q 'make test-installed-launch' CLAUDE.md || fail "CLAUDE.md misses make test-installed-launch"
grep -qE '^test-installed-launch:' Makefile || fail "Makefile misses test-installed-launch"
if grep -nE 'still needs `?SHIPYARD_CODEX_CAPABILITIES_FILE' README.md; then
  fail "README says a dogfood launch needs SHIPYARD_CODEX_CAPABILITIES_FILE"
fi
launch_section="$(awk '/^### Launch and upgrade$/{on=1; next} on && /^#+ /{exit} on' README.md)"
[[ -n "$launch_section" ]] || fail "README Launch and upgrade section is empty"
grep -qE 'needs neither `CODEX_HOME` nor `SHIPYARD_CODEX_CAPABILITIES_FILE`' <<<"$launch_section" \
  || fail "Launch and upgrade must say a launch needs no exported CODEX_HOME or capability path"
grep -qE 'reads that evidence from `codex debug models` itself' <<<"$launch_section" \
  || fail "Launch and upgrade must say the direct installer finds Codex capability evidence itself"
grep -q 'wins over discovery' <<<"$launch_section" \
  || fail "Launch and upgrade must say an explicit capability file wins over discovery"
if grep -qE 'These are the only cases that do|direct installer run' <<<"$launch_section"; then
  fail "Launch and upgrade still lists the retired manual-evidence cases"
fi

grep -q 'make test-fast-rest' .github/workflows/test.yml || fail "CI must run the non-unit part of make test-fast"
grep -q 'UNIT_SHARD' .github/workflows/test.yml || fail "CI must run the sharded unit suite"
grep -qE '^  test-fast:' .github/workflows/test.yml || fail "CI must report a single test-fast job"
grep -q "node-version: '24.15.0'" .github/workflows/test.yml || fail "CI Node version is not pinned"
if grep -Eiq 'docker|container|k8s|kubernetes|dockerfile|image|entrypoint' .github/workflows/test.yml; then
  fail "CI still names a retired execution path"
fi

grep -q 'STOP_DIR=' scripts/install-shipyard-claude-hook.sh || fail "Claude installer has no stable hook bundle"
grep -q 'copy_stop_bundle' scripts/install-shipyard-claude-hook.sh || fail "Claude installer does not copy dependencies"
grep -q 'OLD_STOP_CMD' scripts/install-shipyard-claude-hook.sh || fail "Claude installer does not migrate the old hook"
grep -q 'usage-attribution\.cjs' README.md || fail "README misses usage attribution"
grep -q 'usage-report\.cjs' README.md || fail "README misses usage report"

grants_section="$(awk '/^### Per-repository sandbox grants$/{on=1; next} on && /^#+ /{exit} on' README.md | tr '\n' ' ' | tr -s ' ')"
for statement in \
  'combined with automatic approval is refused' \
  'outbound access is not proven denied' \
  'read path that covers a protected path, the kept output included, is refused' \
  'same repository configured twice is refused' \
  '~/.local/state/shipyard/verification-output' \
  'unredacted' \
  'private to the account' \
  'at most 1 MiB per stream' \
  'removed after 14 days at the next write' \
  'Only the repair excerpt is redacted, and only for known shapes' \
  'Model sandboxes and Claude file tools are denied that directory' \
  'refused when the check can see it' \
  'otherwise the grant applies with a warning and the launch evidence records `cloud_policy: "not-detectable"`' \
  '`codex-cli 0.180.0`' \
  'no signed-in app-server and no enterprise-managed account'
do
  grep -qF -- "$statement" <<<"$grants_section" || fail "README sandbox grants section misses: $statement"
done

echo "docs smoke passed"
