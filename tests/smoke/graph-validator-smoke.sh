#!/usr/bin/env bash
set -euo pipefail

# End-to-end contract for Gate 2 (validate-graph.cjs) and its plan:post gate
# launcher (graph-gate.cjs), driven through fixture projects on disk.
#
# Fast: no network or GitHub. Run it on every edit to the validator.

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VALIDATOR="$ROOT/plugins/delivery-pipeline/scripts/validate-graph.cjs"
GATE="$ROOT/capabilities/delivery-pipeline/checks/graph-gate.cjs"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

pass=0
fail=0
ok()   { pass=$((pass + 1)); echo "  ✓ $1"; }
# `bad` must end on a ZERO status. Its last command is `[[ -n "${2:-}" ]]`, so a
# call with no detail argument returned 1 — and with `set -e` on, a failing
# `... || bad "x"` list then ended the whole run: no summary line, and every case
# after the first failure silently unreported. The suite collects every failure,
# like the validator it is testing.
bad()  { fail=$((fail + 1)); echo "  ✗ $1"; [[ -n "${2:-}" ]] && echo "$2" | sed 's/^/      /'; return 0; }

# plan <project> <file> <ticket> <deps> <files> <reqs> [risk] [checkpoint] \
#      [extra frontmatter line] [extra line INSIDE the delivery block]
plan() {
  local proj="$1" file="$2" ticket="$3" deps="$4" files="$5" reqs="$6"
  local risk="${7:-low}" cp="${8:-false}" extra="${9:-}" dextra="${10:-}"
  local dir="$WORK/$proj/.planning/phases/${file%%/*}"
  mkdir -p "$dir"
  {
    echo '---'
    echo "phase: ${file%%-*}"
    echo "title: \"Ticket $ticket\""
    echo 'type: implementation'
    echo "depends_on: [$deps]"
    echo "files_modified: [$files]"
    echo "requirements: [$reqs]"
    [[ -n "$extra" ]] && echo "$extra"
    echo 'delivery:'
    echo "  ticket: $ticket"
    echo "  risk: $risk"
    echo "  human_checkpoint: $cp"
    [[ -n "$dextra" ]] && echo "  $dextra"
    echo '---'
    echo '## Goal'
    echo 'x'
    echo '## Acceptance criteria'
    echo "- ${reqs:-The change} holds."
  } > "$WORK/$proj/.planning/phases/${file}"
}

# make a phase dir path helper: plan takes "<phasedir>/<name>-PLAN.md"
mkproj() { mkdir -p "$WORK/$1/.planning/phases"; }

# Stage the capability exactly as the host installers do:
# the gate plus the WHOLE .cjs set, so the validator can load its siblings.
CAP_STAGE="$WORK/capability/delivery-pipeline"
mkdir -p "$CAP_STAGE/checks"
cp -R "$ROOT/capabilities/delivery-pipeline/." "$CAP_STAGE/"
cp "$ROOT"/plugins/delivery-pipeline/scripts/*.cjs "$CAP_STAGE/checks/"
STAGED_GATE="$CAP_STAGE/checks/graph-gate.cjs"

run_validator() { ( cd "$WORK/$1" && node "$VALIDATOR" 2>&1 ); }
# HOME is redirected at a scratch dir so the host's real ~/.claude plugin cache
# (possibly holding an older shipyard release) can never be picked up instead.
run_gate() {
  mkdir -p "$WORK/fakehome"
  ( cd "$WORK/$1" && HOME="$WORK/fakehome" GSD_CAP_DIR="$CAP_STAGE" node "$STAGED_GATE" 2>&1 )
}

# `set -o pipefail` is on, so `run_validator x | grep …` would report the
# validator's own non-zero exit rather than the grep result. Capture, then match.
# rejects <project> <expected substring> <label>
rejects() {
  local out
  if out="$(run_validator "$1")"; then
    bad "$3" "expected a non-zero exit, got:
$out"
    return
  fi
  if grep -q "$2" <<<"$out"; then ok "$3"; else bad "$3 (wrong reason)" "$out"; fi
}

echo "graph-validator smoke"

# ── 1. the diamond regression ───────────────────────────────────────────────
# Apex has the LOWEST id, and the two mid tickets share a file with the root they
# both properly depend on. The old shared-visited memo cached an EMPTY ancestor
# set for the second branch and reported the ordered pair as unordered.
mkproj diamond
mkdir -p "$WORK/diamond/.planning/phases/01-x"
plan diamond '01-x/01-PLAN.md' T-01-01 'T-01-02, T-01-03' 'src/a.ts'      REQ-1
plan diamond '01-x/02-PLAN.md' T-01-02 'T-01-04'          'src/b.ts'      REQ-2
plan diamond '01-x/03-PLAN.md' T-01-03 'T-01-04'          'src/shared.ts' REQ-3
plan diamond '01-x/04-PLAN.md' T-01-04 ''                 'src/shared.ts' REQ-4
if out="$(run_validator diamond)"; then
  ok "a diamond with an ordered overlapping pair passes"
else
  bad "a diamond with an ordered overlapping pair passes" "$out"
fi

mkproj orderonly
mkdir -p "$WORK/orderonly/.planning/phases/01-x"
plan orderonly '01-x/01-PLAN.md' T-01-01 ''        'src/a.ts' REQ-1
plan orderonly '01-x/02-PLAN.md' T-01-02 'T-01-01' 'src/b.ts' REQ-2
if out="$(run_validator orderonly)"; then
  grep -q "T-01-02: depends_on T-01-01 shares no files_modified with it" <<<"$out" \
    && ok "a same-phase dependency sharing no files_modified is warned about" \
    || bad "a same-phase dependency sharing no files_modified is warned about" "$out"
else
  bad "a same-phase order-only dependency still validates (warn, not fail)" "$out"
fi

mkproj orderoverlap
mkdir -p "$WORK/orderoverlap/.planning/phases/01-x"
plan orderoverlap '01-x/01-PLAN.md' T-01-01 ''        'src/a.ts' REQ-1
plan orderoverlap '01-x/02-PLAN.md' T-01-02 'T-01-01' 'src/a.ts' REQ-2
if out="$(run_validator orderoverlap)"; then
  grep -q 'shares no files_modified' <<<"$out" \
    && bad "a same-phase dependency sharing a file is not warned about" "$out" \
    || ok "a same-phase dependency sharing a file is not warned about"
else
  bad "a same-phase overlapping dependency validates" "$out"
fi

mkproj orderonlycross
mkdir -p "$WORK/orderonlycross/.planning/phases/01-a" "$WORK/orderonlycross/.planning/phases/02-b"
plan orderonlycross '01-a/01-PLAN.md' T-01-01 ''        'src/a.ts' REQ-1
plan orderonlycross '02-b/01-PLAN.md' T-02-01 'T-01-01' 'src/b.ts' REQ-2
if out="$(run_validator orderonlycross)"; then
  grep -q 'shares no files_modified' <<<"$out" \
    && bad "a cross-phase dependency does not get the order-only warning" "$out" \
    || ok "a cross-phase dependency does not get the order-only warning"
else
  bad "a cross-phase order-only dependency validates" "$out"
fi

mkproj orderonlycrossrepo
mkdir -p "$WORK/orderonlycrossrepo/.planning/phases/01-a"
plan orderonlycrossrepo '01-a/01-PLAN.md' T-01-01 ''        'src/a.ts' REQ-1 low false '' 'repo: acme/webapp'
plan orderonlycrossrepo '01-a/02-PLAN.md' T-01-02 'T-01-01' 'src/b.ts' REQ-2
if out="$(run_validator orderonlycrossrepo)"; then
  grep -q 'shares no files_modified' <<<"$out" \
    && bad "a cross-repo dependency does not get the order-only warning" "$out" \
    || ok "a cross-repo dependency does not get the order-only warning"
else
  bad "a cross-repo order-only dependency validates" "$out"
fi

# ── 2. a genuinely unordered overlap must still be caught ───────────────────
mkproj overlap
mkdir -p "$WORK/overlap/.planning/phases/01-x"
plan overlap '01-x/01-PLAN.md' T-01-01 '' 'src/same.ts' REQ-1
plan overlap '01-x/02-PLAN.md' T-01-02 '' 'src/same.ts' REQ-2
if out="$(run_validator overlap)"; then
  bad "an unordered overlapping pair is rejected" "$out"
else
  grep -q 'dependency-unordered' <<<"$out" \
    && ok "an unordered overlapping pair is rejected" \
    || bad "an unordered overlapping pair is rejected (wrong reason)" "$out"
fi

# ── 2b. F01: ownership is EXACT, so overlap is decided on real intersection ──
# The old matcher cut a declaration at its first wildcard and compared the stump
# as a directory prefix, which was wrong in BOTH directions. `src/foo*.ts` became
# `src/foo`, so it did not contest `src/fooBar.ts` — two unordered tickets that
# genuinely collide passed. And `src/*.ts` became `src`, so it contested
# `src/a/b.ts` — two tickets that cannot collide were rejected.
mkproj f01pair
mkdir -p "$WORK/f01pair/.planning/phases/01-x"
plan f01pair '01-x/01-PLAN.md' T-01-01 '' '"src/foo*.ts"'  REQ-1
plan f01pair '01-x/02-PLAN.md' T-01-02 '' '"src/fooBar.ts"' REQ-2
rejects f01pair 'dependency-unordered' \
  "a segment glob and a path it matches are a contested pair"

# ...and the same pair, properly ordered, still passes: the fix must not turn a
# legitimate dependency into an error.
mkproj f01ordered
mkdir -p "$WORK/f01ordered/.planning/phases/01-x"
plan f01ordered '01-x/01-PLAN.md' T-01-01 ''          '"src/foo*.ts"'  REQ-1
plan f01ordered '01-x/02-PLAN.md' T-01-02 'T-01-01'   '"src/fooBar.ts"' REQ-2
if out="$(run_validator f01ordered)"; then
  ok "the same intersecting pair passes when it is dependency-ordered"
else
  bad "the same intersecting pair passes when it is dependency-ordered" "$out"
fi

# The other direction: a single-segment glob does NOT reach into a subdirectory,
# so these two tickets can never write the same path.
mkproj f01nested
mkdir -p "$WORK/f01nested/.planning/phases/01-x"
plan f01nested '01-x/01-PLAN.md' T-01-01 '' '"src/*.ts"'    REQ-1
plan f01nested '01-x/02-PLAN.md' T-01-02 '' '"src/a/b.ts"'  REQ-2
if out="$(run_validator f01nested)"; then
  ok "a one-segment glob does not contest a path in a subdirectory"
else
  bad "a one-segment glob does not contest a path in a subdirectory" "$out"
fi

# A declaration the matcher cannot answer EXACTLY is a Gate 2 error naming the
# entry — the same declaration decides overlap, the scope gate and base-merge's
# conflict resolution, so a guess there is a silent mutation (ADR-004 D1).
mkproj f01grammar
mkdir -p "$WORK/f01grammar/.planning/phases/01-x"
plan f01grammar '01-x/01-PLAN.md' T-01-01 '' '"src/**/x.ts"' REQ-1
rejects f01grammar 'src/\*\*/x\.ts' "a declaration outside the grammar is rejected, naming the entry"

# ── 3. trailing comments must not corrupt values ────────────────────────────
mkproj comments
mkdir -p "$WORK/comments/.planning/phases/01-x"
cat > "$WORK/comments/.planning/phases/01-x/01-PLAN.md" <<'EOF'
---
phase: 01
plan: 01
title: "Add API endpoint (v2): auth"
type: implementation
wave: 1                       # 1 + max(wave of dependencies)
depends_on: []
files_modified: [src/api/auth.ts, src/api/index.ts]   # what this plan touches
requirements: [REQ-1]         # from ROADMAP.md
delivery:
  ticket: T-01-01
  risk: low
  human_checkpoint: false
---
## Goal
x
<success_criteria>
- REQ-1 holds.
</success_criteria>
EOF
if out="$(run_validator comments)"; then
  files="$(node -e 'console.log(JSON.stringify(require(process.argv[1]).tickets["T-01-01"].files))' \
    "$WORK/comments/.planning/graph/tickets.json")"
  [[ "$files" == '["src/api/auth.ts","src/api/index.ts"]' ]] \
    && ok "inline # comments are stripped, not folded into the last path" \
    || bad "inline # comments are stripped" "got $files"
else
  bad "a plan with inline comments passes" "$out"
fi

# a '#' that really is inside a value stays an error rather than silent garbage
mkproj hashleak
mkdir -p "$WORK/hashleak/.planning/phases/01-x"
plan hashleak '01-x/01-PLAN.md' T-01-01 '' '"src/a.ts # note"' REQ-1
if out="$(run_validator hashleak)"; then
  bad "a '#' inside a quoted path is rejected" "$out"
else
  grep -q 'trailing comment leaked' <<<"$out" \
    && ok "a '#' inside a quoted path is rejected with an explicit reason" \
    || bad "a '#' inside a quoted path is rejected (wrong reason)" "$out"
fi

# ── 4. ticket-id normalisation ──────────────────────────────────────────────
mkproj padding
mkdir -p "$WORK/padding/.planning/phases/01-x"
plan padding '01-x/01-PLAN.md' T-01-01 ''       'src/a.ts' REQ-1
plan padding '01-x/02-PLAN.md' T-01-02 'T-1-1'  'src/b.ts' REQ-2
if out="$(run_validator padding)"; then
  ok "an unpadded dependency id (T-1-1) resolves to T-01-01"
else
  bad "an unpadded dependency id resolves" "$out"
fi

# ── 5. cycles, and no phantom cycle from a duplicated dependency ────────────
mkproj cycle
mkdir -p "$WORK/cycle/.planning/phases/01-x"
plan cycle '01-x/01-PLAN.md' T-01-01 'T-01-02' 'src/a.ts' REQ-1
plan cycle '01-x/02-PLAN.md' T-01-02 'T-01-01' 'src/b.ts' REQ-2
if out="$(run_validator cycle)"; then
  bad "a real cycle is rejected" "$out"
else
  grep -q 'cycle' <<<"$out" && ok "a real cycle is rejected" || bad "a real cycle is rejected" "$out"
fi

mkproj dupdep
mkdir -p "$WORK/dupdep/.planning/phases/01-x"
plan dupdep '01-x/01-PLAN.md' T-01-01 ''                    'src/a.ts' REQ-1
plan dupdep '01-x/02-PLAN.md' T-01-02 'T-01-01, T-01-01'    'src/b.ts' REQ-2
if out="$(run_validator dupdep)"; then
  grep -q 'more than once' <<<"$out" \
    && ok "a duplicated dependency warns instead of faking a cycle" \
    || bad "a duplicated dependency warns" "$out"
else
  bad "a duplicated dependency does not fake a cycle" "$out"
fi

mkproj selfdep
mkdir -p "$WORK/selfdep/.planning/phases/01-x"
plan selfdep '01-x/01-PLAN.md' T-01-01 'T-01-01' 'src/a.ts' REQ-1
run_validator selfdep >/dev/null 2>&1 \
  && bad "a self-dependency is rejected" \
  || ok "a self-dependency is rejected"

# ── 6. the hard contract fields ─────────────────────────────────────────────
mkproj noreq
mkdir -p "$WORK/noreq/.planning/phases/01-x"
plan noreq '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' ''
rejects noreq 'requirements' "an empty requirements[] blocks Gate 2"

mkproj nofiles
mkdir -p "$WORK/nofiles/.planning/phases/01-x"
plan nofiles '01-x/01-PLAN.md' T-01-01 '' '' REQ-1
rejects nofiles 'files_modified is empty' "an empty files_modified blocks Gate 2"

mkproj risky
mkdir -p "$WORK/risky/.planning/phases/01-x"
plan risky '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high false
rejects risky 'human_checkpoint' "high risk without human_checkpoint blocks Gate 2"

# @contract: review remains a high-risk stop, while true retains merge mode.
for mode in review true merge; do
  mkproj "checkpoint-$mode"
  mkdir -p "$WORK/checkpoint-$mode/.planning/phases/01-x"
  plan "checkpoint-$mode" '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high "$mode"
  if out="$(run_validator "checkpoint-$mode")"; then
    expected="$mode"
    [[ "$mode" == true ]] && expected=merge
    node - "$WORK/checkpoint-$mode/.planning/graph/tickets.json" "$expected" <<'NODE' \
      && ok "$mode checkpoint validates and carries $expected in tickets.json" \
      || bad "$mode checkpoint carries $expected in tickets.json"
const t = require(process.argv[2]).tickets['T-01-01'];
if (t.human_checkpoint !== true || t.checkpoint !== process.argv[3]) process.exit(1);
NODE
    if grep -q "^    checkpoint: $expected$" "$WORK/checkpoint-$mode/.planning/graph/tickets.yaml"; then
      ok "$mode checkpoint carries $expected in tickets.yaml"
    else
      bad "$mode checkpoint carries $expected in tickets.yaml"
    fi
  else
    bad "$mode checkpoint validates" "$out"
  fi
done

mkproj checkpoint-yes
mkdir -p "$WORK/checkpoint-yes/.planning/phases/01-x"
plan checkpoint-yes '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high yes
rejects checkpoint-yes 'true, false, review or merge' "unknown checkpoint value blocks Gate 2"

mkproj badrisk
mkdir -p "$WORK/badrisk/.planning/phases/01-x"
plan badrisk '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 critical false
rejects badrisk 'is not one of low|medium|high' "an unknown delivery.risk blocks Gate 2"

# ── 6b. delivery.preauthorized — the record of a plan-time approval (ADR-001 D6)
# The field authorizes a merge nobody watches, so every REJECT below is paired
# with the ACCEPT case it must not catch: a rule that refuses everything reports
# safety without discriminating.

# ACCEPT: the construct the field exists for — a declared stop, approved early.
mkproj preauth
mkdir -p "$WORK/preauth/.planning/phases/01-x"
plan preauth '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high true '' 'preauthorized: true'
if out="$(run_validator preauth)"; then
  ok "preauthorized: true beside human_checkpoint: true validates"
  node -e '
    const t = require(process.argv[1]).tickets;
    if (t["T-01-01"].preauthorized !== true) {
      throw new Error("preauthorized not carried, got " + JSON.stringify(t["T-01-01"].preauthorized));
    }
  ' "$WORK/preauth/.planning/graph/tickets.json" \
    && ok "preauthorized: true lands in tickets.json" \
    || bad "preauthorized: true lands in tickets.json"
  if grep -q '^    preauthorized: true$' "$WORK/preauth/.planning/graph/tickets.yaml"; then
    ok "preauthorized lands in the tickets.yaml view too"
  else
    bad "preauthorized lands in the tickets.yaml view too" \
      "$(grep preauthorized "$WORK/preauth/.planning/graph/tickets.yaml" || echo '(absent)')"
  fi
else
  bad "preauthorized: true beside human_checkpoint: true validates" "$out"
fi

# NEGATIVE CONTROL for the whole field: a plan that never mentions it defaults
# to false and says NOTHING — no error, and no warning either. Without this the
# checks above would still pass if the validator complained at every plan.
mkproj nopreauth
mkdir -p "$WORK/nopreauth/.planning/phases/01-x"
plan nopreauth '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high true
if out="$(run_validator nopreauth)"; then
  node -e '
    const t = require(process.argv[1]).tickets;
    if (t["T-01-01"].preauthorized !== false) {
      throw new Error("an absent field must default to false, got " + JSON.stringify(t["T-01-01"].preauthorized));
    }
  ' "$WORK/nopreauth/.planning/graph/tickets.json" \
    && ok "an absent preauthorized defaults to false in tickets.json" \
    || bad "an absent preauthorized defaults to false in tickets.json"
  grep -q 'preauthorized' <<<"$out" \
    && bad "an absent preauthorized is silent (no error, no warning)" "$out" \
    || ok "an absent preauthorized is silent (no error, no warning)"
else
  bad "a plan without preauthorized still validates" "$out"
fi

# ACCEPT control for the type check: an explicit false is representable, so it
# passes. The rule refuses what it cannot represent, not everything != true.
mkproj preauthfalse
mkdir -p "$WORK/preauthfalse/.planning/phases/01-x"
plan preauthfalse '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high true '' 'preauthorized: false'
if out="$(run_validator preauthfalse)"; then
  node -e '
    const t = require(process.argv[1]).tickets;
    if (t["T-01-01"].preauthorized !== false) throw new Error("an explicit false must survive as false");
  ' "$WORK/preauthfalse/.planning/graph/tickets.json" \
    && ok "an explicit preauthorized: false validates and stays false" \
    || bad "an explicit preauthorized: false validates and stays false"
else
  bad "an explicit preauthorized: false validates" "$out"
fi

# REJECT: `yes` is a plain string to this parser. Read as false it is a silent
# wait; read as true it merges unapproved work. Refuse it and name it.
mkproj preauthyes
mkdir -p "$WORK/preauthyes/.planning/phases/01-x"
plan preauthyes '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high true '' 'preauthorized: yes'
rejects preauthyes 'T-01-01: delivery.preauthorized' \
  "a non-boolean preauthorized blocks Gate 2, naming the ticket and the field"
rejects preauthyes '"yes"' "and quotes the value it refused back to the author"

# REJECT: a QUOTED true — the spelling most likely to be read as authorization
mkproj preauthquoted
mkdir -p "$WORK/preauthquoted/.planning/phases/01-x"
plan preauthquoted '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high true '' 'preauthorized: "true"'
rejects preauthquoted 'T-01-01: delivery.preauthorized' "a quoted \"true\" is a string and blocks Gate 2"

# REJECT: a number. The error message claims numbers are refused; pin it.
mkproj preauthnum
mkdir -p "$WORK/preauthnum/.planning/phases/01-x"
plan preauthnum '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high true '' 'preauthorized: 1'
rejects preauthnum 'got 1' "a numeric preauthorized blocks Gate 2"

# REJECT: a key with no value parses to null, which is not an answer
mkproj preauthempty
mkdir -p "$WORK/preauthempty/.planning/phases/01-x"
plan preauthempty '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high true '' 'preauthorized:'
rejects preauthempty 'got null' "an empty preauthorized value blocks Gate 2"

# REJECT: authorizing a stop the ticket does not declare
mkproj preauthnostop
mkdir -p "$WORK/preauthnostop/.planning/phases/01-x"
plan preauthnostop '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 low false '' 'preauthorized: true'
rejects preauthnostop 'delivery.preauthorized is true but delivery.human_checkpoint is not' \
  "preauthorized without a declared human_checkpoint blocks Gate 2"

# ACCEPT control for that rule: the same low risk, with the stop declared. The
# rule is about the checkpoint, not about the risk class.
mkproj preauthlowstop
mkdir -p "$WORK/preauthlowstop/.planning/phases/01-x"
plan preauthlowstop '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 low true '' 'preauthorized: true'
if out="$(run_validator preauthlowstop)"; then
  ok "a low-risk ticket that declares a checkpoint may pre-authorize it"
else
  bad "a low-risk ticket that declares a checkpoint may pre-authorize it" "$out"
fi

# The two flags stay distinct: pre-authorization records that the judgement was
# supplied early, it does not remove the ticket's obligation to declare that
# judgement is needed. High risk without a checkpoint is still the SAME error.
mkproj preauthhighnostop
mkdir -p "$WORK/preauthhighnostop/.planning/phases/01-x"
plan preauthhighnostop '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 high false '' 'preauthorized: true'
rejects preauthhighnostop 'risk is high but delivery.human_checkpoint is not true' \
  "pre-authorization does not excuse the high-risk checkpoint requirement"

mkproj badbranch
mkdir -p "$WORK/badbranch/.planning/phases/01-x"
plan badbranch '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1
# inject an invalid explicit branch
node - "$WORK/badbranch/.planning/phases/01-x/01-PLAN.md" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('  risk: low', '  branch: "bad branch name"\n  risk: low'));
NODE
rejects badbranch 'invalid characters' "an invalid explicit delivery.branch blocks Gate 2"

mkproj dupticket
mkdir -p "$WORK/dupticket/.planning/phases/01-x"
plan dupticket '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1
plan dupticket '01-x/02-PLAN.md' T-01-01 '' 'src/b.ts' REQ-2
rejects dupticket 'duplicate ticket id' "two plans claiming one ticket id block Gate 2"

mkproj missingdep
mkdir -p "$WORK/missingdep/.planning/phases/01-x"
plan missingdep '01-x/01-PLAN.md' T-01-01 'T-09-09' 'src/a.ts' REQ-1
rejects missingdep 'does not exist' "a dangling dependency blocks Gate 2"

mkproj brokenfm
mkdir -p "$WORK/brokenfm/.planning/phases/01-x"
cat > "$WORK/brokenfm/.planning/phases/01-x/01-PLAN.md" <<'EOF'
---
phase: 01
files_modified: [src/a.ts
requirements: [REQ-1]
delivery:
  ticket: T-01-01
---
x
<success_criteria>
- REQ-1 holds.
</success_criteria>
EOF
rejects brokenfm 'unterminated flow' "a malformed frontmatter line is reported with its location"

# ── 7. cross-phase dependency is surfaced, not silently reinterpreted ───────
mkproj crossphase
mkdir -p "$WORK/crossphase/.planning/phases/01-a" "$WORK/crossphase/.planning/phases/02-b"
plan crossphase '01-a/01-PLAN.md' T-01-01 ''        'src/a.ts' REQ-1
plan crossphase '02-b/02-PLAN.md' T-02-01 'T-01-01' 'src/b.ts' REQ-2
if out="$(run_validator crossphase)"; then
  grep -q 'cross-phase dependency' <<<"$out" \
    && ok "a cross-phase dependency is warned about" \
    || bad "a cross-phase dependency is warned about" "$out"
else
  bad "a cross-phase dependency still validates" "$out"
fi

# ── 7b. multi-repo tickets (delivery.repo) ──────────────────────────────────
# A ticket in a sibling repository is a normal part of a phase. Getting the repo
# boundary wrong is what made a merged PR read as `pending` forever and pointed a
# cascade base at a branch that does not exist in the ticket's repo.
mkproj tworepos
mkdir -p "$WORK/tworepos/.planning/phases/01-a"
plan tworepos '01-a/01-PLAN.md' T-01-01 '' 'src/shared/x.ts' REQ-1 low false '' ''
plan tworepos '01-a/02-PLAN.md' T-01-02 '' 'src/shared/x.ts' REQ-2 low false '' 'repo: acme/webapp'
if out="$(run_validator tworepos)"; then
  ok "identical paths in DIFFERENT repos are not an overlap conflict"
  j="$WORK/tworepos/.planning/graph/tickets.json"
  node -e '
    const t = require(process.argv[1]).tickets;
    if (t["T-01-02"].repo !== "acme/webapp") throw new Error("repo not carried into tickets.json");
    if (t["T-01-01"].repo !== null) throw new Error("a same-repo ticket must have repo: null");
  ' "$j" && ok "delivery.repo lands in tickets.json (null for this repo)" \
         || bad "delivery.repo lands in tickets.json"
  node -e '
    const g = require(process.argv[1]);
    const repos = g.epics["1"].repos || [];
    if (!repos.includes(null) || !repos.includes("acme/webapp")) {
      throw new Error("epic must list every repo the phase touches, got " + JSON.stringify(repos));
    }
  ' "$j" && ok "the epic records every repo the phase spans" \
         || bad "the epic records every repo the phase spans"
else
  bad "a two-repo phase validates" "$out"
fi

# same repo, same path, dependency-unordered → still a Gate 2 error
mkproj samerepo
mkdir -p "$WORK/samerepo/.planning/phases/01-a"
plan samerepo '01-a/01-PLAN.md' T-01-01 '' 'src/shared/x.ts' REQ-1 low false '' 'repo: acme/webapp'
plan samerepo '01-a/02-PLAN.md' T-01-02 '' 'src/shared/x.ts' REQ-2 low false '' 'repo: acme/webapp'
rejects samerepo 'contested path "src/shared/x.ts"' "identical paths in the SAME foreign repo are still rejected"
rejects samerepo 'T-01-01, T-01-02' "the contested-path error names every ticket touching it, not one pair"
rejects samerepo 'add a dependency between them' "a SAME-phase clash may be resolved by a dependency"

# A clash ACROSS phases must not be told to add a dependency: delivery-rules §7
# says a cross-phase dependency cannot cascade, so the old blanket advice sent the
# reader straight into the construct the validator warns about one check later.
mkproj crossphase
plan crossphase '01-a/01-PLAN.md' T-01-01 '' 'src/shared/hot.ts' REQ-1
plan crossphase '02-b/01-PLAN.md' T-02-01 '' 'src/shared/hot.ts' REQ-2
rejects crossphase 'RE-SLICE' "a cross-phase contested path demands a re-slice"
rejects crossphase 'cannot cascade' "and says why a dependency would not work"
rejects crossphase 'cross_phase_contention to merge-on-land' "the block refusal names the merge-on-land mode"

mkproj landorder
plan landorder '02-b/01-PLAN.md' T-02-01 '' 'src/shared/hot.ts' REQ-2
plan landorder '10-c/01-PLAN.md' T-10-01 '' 'src/shared/hot.ts' REQ-3
echo '{"delivery_pipeline":{"cross_phase_contention":"merge-on-land"}}' > "$WORK/landorder/.planning/config.json"
if out="$(run_validator landorder)"; then
  grep -q 'merge-on-land: phase 2 lands first, and each later phase (10) adapts' <<<"$out" \
    && ok "merge-on-land turns a cross-phase clash into a warning with a numeric landing order" \
    || bad "merge-on-land warning names the landing order" "$out"
  grep -q 'a conflict in that merge stops for a person' <<<"$out" \
    && ok "the warning says a landing conflict still stops for a person" \
    || bad "the warning says a landing conflict still stops for a person" "$out"
else
  bad "merge-on-land accepts a cross-phase clash" "$out"
fi
mkproj landsame
plan landsame '01-a/01-PLAN.md' T-01-01 '' 'src/shared/hot.ts' REQ-1
plan landsame '01-a/02-PLAN.md' T-01-02 '' 'src/shared/hot.ts' REQ-2
plan landsame '02-b/01-PLAN.md' T-02-01 '' 'src/shared/hot.ts' REQ-3
echo '{"delivery_pipeline":{"cross_phase_contention":"merge-on-land"}}' > "$WORK/landsame/.planning/config.json"
rejects landsame 'contested path "src/shared/hot.ts"' "merge-on-land keeps an unordered same-phase pair an error"
mkproj landtypo
plan landtypo '01-a/01-PLAN.md' T-01-01 '' 'src/shared/hot.ts' REQ-1
plan landtypo '02-b/01-PLAN.md' T-02-01 '' 'src/shared/hot.ts' REQ-2
echo '{"delivery_pipeline":{"cross_phase_contention":"rebase-on-land"}}' > "$WORK/landtypo/.planning/config.json"
rejects landtypo 'RE-SLICE' "an unknown contention mode falls back to block"

# A DELIVERED phase must not own its files forever. Same clash as `crossphase`
# above, except phase 01 is already merged: its diff has landed, so there is
# nothing left for it to write and nothing to collide with. Without this, the
# second phase to touch any module is rejected and the reader is sent at a
# remedy that cannot exist — the path legitimately belongs to both phases, at
# different times.
mkproj mergedphase
plan mergedphase '01-a/01-PLAN.md' T-01-01 '' 'src/shared/hot.ts' REQ-1
plan mergedphase '02-b/01-PLAN.md' T-02-01 '' 'src/shared/hot.ts' REQ-2
mkdir -p "$WORK/mergedphase/.planning/graph"
printf '{"tickets":{"T-01-01":{"status":"merged"}}}\n' \
  > "$WORK/mergedphase/.planning/graph/delivery-state.json"
if out="$(run_validator mergedphase)"; then
  grep -q 'validate-graph: OK' <<<"$out" \
    && ok "a merged ticket does not contest a path a later phase needs" \
    || bad "a merged ticket does not contest a path a later phase needs (wrong reason)" "$out"
else
  bad "a merged ticket does not contest a path a later phase needs" "expected exit 0, got:
$out"
fi

# ...but only `merged`. Live work with an unwritten diff still contests, or the
# gate would switch itself off for every ticket that merely has a branch.
mkproj openphase
plan openphase '01-a/01-PLAN.md' T-01-01 '' 'src/shared/hot.ts' REQ-1
plan openphase '02-b/01-PLAN.md' T-02-01 '' 'src/shared/hot.ts' REQ-2
mkdir -p "$WORK/openphase/.planning/graph"
printf '{"tickets":{"T-01-01":{"status":"pr-open"}}}\n' \
  > "$WORK/openphase/.planning/graph/delivery-state.json"
rejects openphase 'contested path' "an OPEN ticket still contests — only merged work is spent"

# A state file that is missing, empty or corrupt must leave every ticket LIVE.
# Failing open here would let an unreadable byte disable the file-overlap
# guarantee for a whole project, silently.
mkproj corruptstate
plan corruptstate '01-a/01-PLAN.md' T-01-01 '' 'src/shared/hot.ts' REQ-1
plan corruptstate '02-b/01-PLAN.md' T-02-01 '' 'src/shared/hot.ts' REQ-2
mkdir -p "$WORK/corruptstate/.planning/graph"
printf 'not json at all' > "$WORK/corruptstate/.planning/graph/delivery-state.json"
rejects corruptstate 'contested path' "an unreadable delivery-state leaves every ticket live"

out="$(run_validator crossphase 2>&1 || true)"
if grep -q 'add a dependency between them' <<<"$out"; then
  bad "a cross-phase clash must NOT suggest adding a dependency" "$out"
else
  ok "a cross-phase clash must NOT suggest adding a dependency"
fi

# One contested file touched by three tickets is ONE error, not three pairs —
# a real graph produced 52 lines restating a handful of files.
mkproj hotfile
plan hotfile '01-a/01-PLAN.md' T-01-01 '' 'evals/qa/cases.mjs' REQ-1
plan hotfile '01-a/02-PLAN.md' T-01-02 '' 'evals/qa/cases.mjs' REQ-2
plan hotfile '01-a/03-PLAN.md' T-01-03 '' 'evals/qa/cases.mjs' REQ-3
out="$(run_validator hotfile 2>&1 || true)"
n="$(grep -c 'contested path' <<<"$out" || true)"
if [[ "$n" == "1" ]]; then
  ok "three tickets contesting one path produce ONE grouped error"
else
  bad "three tickets contesting one path produce ONE grouped error" "got $n lines:
$out"
fi
grep -q 'T-01-01, T-01-02, T-01-03' <<<"$out" \
  && ok "the grouped error names all three tickets" \
  || bad "the grouped error names all three tickets" "$out"

# a cross-repo dependency cannot cascade: no primary parent, base stays the epic
mkproj crossrepo
mkdir -p "$WORK/crossrepo/.planning/phases/01-a"
plan crossrepo '01-a/01-PLAN.md' T-01-01 ''        'packages/api/types.ts' REQ-1 low false '' 'repo: acme/webapp'
plan crossrepo '01-a/02-PLAN.md' T-01-02 'T-01-01' 'src/consumer.ts'       REQ-2
if out="$(run_validator crossrepo)"; then
  grep -q 'crosses a repository boundary' <<<"$out" \
    && ok "a cross-repo dependency is warned about" \
    || bad "a cross-repo dependency is warned about" "$out"
  node -e '
    const t = require(process.argv[1]).tickets;
    const c = t["T-01-02"];
    if (c.primary_parent !== null) throw new Error("a foreign parent must not become the cascade parent");
    if (c.pr_base !== c.epic) throw new Error("pr_base must stay the epic, got " + c.pr_base);
    if (!c.cross_repo_deps.includes("T-01-01")) throw new Error("cross_repo_deps not recorded");
  ' "$WORK/crossrepo/.planning/graph/tickets.json" \
    && ok "a cross-repo parent never becomes a cascade base" \
    || bad "a cross-repo parent never becomes a cascade base"
else
  bad "a cross-repo dependency still validates" "$out"
fi

# paths that escape the repo root: warn + flag, but do NOT fail the whole gate
mkproj escapes
mkdir -p "$WORK/escapes/.planning/phases/01-a"
plan escapes '01-a/01-PLAN.md' T-01-01 '' '"../other-repo/src/x.ts", "src/ok.ts"' REQ-1
if out="$(run_validator escapes)"; then
  grep -q 'point OUTSIDE the repo' <<<"$out" \
    && ok "a path escaping the repo is surfaced" \
    || bad "a path escaping the repo is surfaced" "$out"
  node -e '
    const t = require(process.argv[1]).tickets;
    if (t["T-01-01"].unreachable_paths !== true) throw new Error("unreachable_paths flag missing");
  ' "$WORK/escapes/.planning/graph/tickets.json" \
    && ok "the ticket is flagged unreachable_paths (state-sync parks it)" \
    || bad "the ticket is flagged unreachable_paths"
else
  bad "an escaping path parks ONE ticket instead of failing Gate 2 for all" "$out"
fi

# a declared path that cannot exist: warn + flag, and NEVER on a wildcard
# T-27-08 was dispatched against `plugins/delivery-pipeline/scripts/
# gen-codex-shipyard.cjs`, which is not where that script lives — a contract no
# edit could fulfil, and Gate 2 had nothing to say about it because it never
# asks whether a declared file EXISTS. It still must not FAIL: an implementation
# plan legitimately declares files it is about to create, so a hard error here
# would reject most of the graph. And the check must be blind to wildcards — a
# glob matching nothing today is the ordinary shape of a to-be-created
# declaration, so warning on one fires on every glob in every project.
mkproj missingpaths
mkdir -p "$WORK/missingpaths/.planning/phases/01-a" "$WORK/missingpaths/src"
: > "$WORK/missingpaths/src/exists.ts"
plan missingpaths '01-a/01-PLAN.md' T-01-01 '' \
  '"src/exists.ts", "src/typo-nobody-caught.ts", "docs/*.md"' REQ-1
if out="$(run_validator missingpaths)"; then
  ok "a declared path that does not exist still validates (a plan may CREATE it)"
  grep -q 'src/typo-nobody-caught.ts' <<<"$out" \
    && ok "…and the warning names the entry that does not exist" \
    || bad "the warning names the missing entry" "$out"
  grep -q 'src/exists.ts' <<<"$out" \
    && bad "an entry that DOES exist must not be warned about" "$out" \
    || ok "…and says nothing about the entry that does exist"
  grep -q 'docs/\*\.md' <<<"$out" \
    && bad "a wildcard entry matching nothing must NOT be warned about" "$out" \
    || ok "…and nothing about the wildcard entry that matches nothing"
  node -e '
    const t = require(process.argv[1]).tickets;
    if (t["T-01-01"].missing_paths !== true) throw new Error("missing_paths flag not set");
  ' "$WORK/missingpaths/.planning/graph/tickets.json" \
    && ok "the ticket carries the missing_paths flag" \
    || bad "the ticket carries the missing_paths flag"
else
  bad "a plan declaring a file it will create must not fail Gate 2" "$out"
fi

# …and a graph whose wildcard-free paths all exist carries neither
mkproj allexist
mkdir -p "$WORK/allexist/.planning/phases/01-a" "$WORK/allexist/src"
: > "$WORK/allexist/src/a.ts"
plan allexist '01-a/01-PLAN.md' T-01-01 '' '"src/a.ts"' REQ-1
if out="$(run_validator allexist)"; then
  grep -q 'do not exist in this repo\|does not exist in this repo' <<<"$out" \
    && bad "no missing-path warning when every declared path exists" "$out" \
    || ok "no missing-path warning when every declared path exists"
  node -e '
    const t = require(process.argv[1]).tickets;
    if (t["T-01-01"].missing_paths !== false) throw new Error("missing_paths must be false, got " + t["T-01-01"].missing_paths);
  ' "$WORK/allexist/.planning/graph/tickets.json" \
    && ok "…and the flag is present and false, not absent" \
    || bad "the flag is present and false"
else
  bad "a graph whose declared paths all exist validates" "$out"
fi

# a cross-repo ticket is exempt: its paths are relative to ANOTHER repo's root,
# so this file system says nothing about them (the boundary state-sync and the
# overlap check already draw).
mkproj foreignpaths
mkdir -p "$WORK/foreignpaths/.planning/phases/01-a"
plan foreignpaths '01-a/01-PLAN.md' T-01-01 '' '"src/only-over-there.ts"' REQ-1 \
  low false '' 'repo: acme/other'
if out="$(run_validator foreignpaths)"; then
  grep -q 'only-over-there' <<<"$out" \
    && bad "a cross-repo ticket's paths are not measured against THIS repo" "$out" \
    || ok "a cross-repo ticket's paths are not measured against this repo"
else
  bad "a cross-repo ticket validates" "$out"
fi

# a malformed repo slug is a hard error — it would silently target nothing
mkproj badrepo
mkdir -p "$WORK/badrepo/.planning/phases/01-a"
plan badrepo '01-a/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1 low false '' 'repo: not-a-slug'
rejects badrepo 'is not an owner/name slug' "an invalid delivery.repo value is rejected"

mkproj hygieneproject
mkdir -p "$WORK/hygieneproject/.planning/phases/01-search" "$WORK/hygieneproject/.planning/phases/02-crash-fix"
cat > "$WORK/hygieneproject/.planning/phases/01-search/01-PLAN.md" <<'EOF'
---
phase: 01
plan: 01
title: "Add search filters"
type: implementation
depends_on: []
files_modified: [src/a.ts]
requirements: [REQ-1]
delivery:
  ticket: T-01-01
  risk: low
  human_checkpoint: false
---
Goal: x
<success_criteria>
- REQ-1 holds.
</success_criteria>
EOF
cat > "$WORK/hygieneproject/.planning/phases/02-crash-fix/01-PLAN.md" <<'EOF'
---
phase: 02
plan: 01
title: "Patch a crash on load"
type: fix
depends_on: []
files_modified: [src/b.ts]
requirements: [REQ-2]
delivery:
  ticket: T-02-01
  risk: low
  human_checkpoint: false
  jira: MYD-123
---
Goal: x
<success_criteria>
- REQ-2 holds.
</success_criteria>
EOF
if out="$(run_validator hygieneproject)"; then
  j="$WORK/hygieneproject/.planning/graph/tickets.json"
  node -e '
    const b = require(process.argv[1]).tickets["T-01-01"].branch;
    if (b !== "feat/add-search-filters") throw new Error("got " + b);
  ' "$j" && ok "a target-project ticket with no jira gets a feat/<slug> branch" \
         || bad "a target-project ticket with no jira gets a feat/<slug> branch"
  node -e '
    const b = require(process.argv[1]).tickets["T-02-01"].branch;
    if (b !== "fix/MYD-123-patch-a-crash-on-load") throw new Error("got " + b);
  ' "$j" && ok "a target-project ticket with a jira key gets a fix/<JIRA>-<slug> branch" \
         || bad "a target-project ticket with a jira key gets a fix/<JIRA>-<slug> branch"
  node -e '
    const b = require(process.argv[1]).epics["1"].branch;
    if (b !== "feat/search") throw new Error("got " + b);
  ' "$j" && ok "a target-project phase epic is feat/<slug>, never epic/<phase-dir>" \
         || bad "a target-project phase epic is feat/<slug>"
else
  bad "a target-project graph (no shipyard manifest) validates" "$out"
fi

mkproj shipyardproject
mkdir -p "$WORK/shipyardproject/plugins/delivery-pipeline/.claude-plugin" "$WORK/shipyardproject/.planning/phases/01-x"
printf '{"name":"shipyard"}' > "$WORK/shipyardproject/plugins/delivery-pipeline/.claude-plugin/plugin.json"
cat > "$WORK/shipyardproject/.planning/phases/01-x/01-PLAN.md" <<'EOF'
---
phase: 01
plan: 01
title: "Add search filters"
type: implementation
depends_on: []
files_modified: [src/a.ts]
requirements: [REQ-1]
delivery:
  ticket: T-01-01
  risk: low
  human_checkpoint: false
---
Goal: x
<success_criteria>
- REQ-1 holds.
</success_criteria>
EOF
if out="$(run_validator shipyardproject)"; then
  node -e '
    const g = require(process.argv[1]);
    if (g.tickets["T-01-01"].branch !== "ticket/T-01-01-add-search-filters") throw new Error("branch: got " + g.tickets["T-01-01"].branch);
    if (g.epics["1"].branch !== "epic/01-x") throw new Error("epic: got " + g.epics["1"].branch);
  ' "$WORK/shipyardproject/.planning/graph/tickets.json" \
    && ok "a Shipyard-manifest fixture keeps ticket/… and epic/… names" \
    || bad "a Shipyard-manifest fixture keeps ticket/… and epic/… names"
else
  bad "a Shipyard-manifest project graph validates" "$out"
fi

mkproj dupslug
mkdir -p "$WORK/dupslug/.planning/phases/01-x"
cat > "$WORK/dupslug/.planning/phases/01-x/01-PLAN.md" <<'EOF'
---
phase: 01
plan: 01
title: "Refresh the shared cache layer"
type: implementation
depends_on: []
files_modified: [src/a.ts]
requirements: [REQ-1]
delivery:
  ticket: T-01-01
  risk: low
  human_checkpoint: false
---
Goal: x
<success_criteria>
- REQ-1 holds.
</success_criteria>
EOF
cat > "$WORK/dupslug/.planning/phases/01-x/02-PLAN.md" <<'EOF'
---
phase: 01
plan: 02
title: "Refresh The Shared Cache Layer"
type: implementation
depends_on: []
files_modified: [src/b.ts]
requirements: [REQ-2]
delivery:
  ticket: T-01-02
  risk: low
  human_checkpoint: false
---
Goal: x
<success_criteria>
- REQ-2 holds.
</success_criteria>
EOF
rejects dupslug 'DUPLICATE_BRANCH' "two tickets whose titles collapse to the same slug fail with DUPLICATE_BRANCH"
rejects dupslug 'T-01-01, T-01-02' "…and the error names both colliding ticket ids"

mkproj legacypr
mkdir -p "$WORK/legacypr/.planning/phases/01-x" "$WORK/legacypr/.planning/graph"
plan legacypr '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1
printf '{"tickets":{"T-01-01":{"pr":42,"matched_by":"marker","pr_branch":"ticket/T-01-01-original-slug"}}}' \
  > "$WORK/legacypr/.planning/graph/delivery-state.json"
if out="$(run_validator legacypr)"; then
  node -e '
    const b = require(process.argv[1]).tickets["T-01-01"].branch;
    if (b !== "ticket/T-01-01-original-slug") throw new Error("got " + b);
  ' "$WORK/legacypr/.planning/graph/tickets.json" \
    && ok "a ticket with a recorded legacy PR keeps its ticket/… branch" \
    || bad "a ticket with a recorded legacy PR keeps its ticket/… branch"
else
  bad "a project with a recorded legacy PR still validates" "$out"
fi

# ── 8. the generated YAML view must be parseable ────────────────────────────
mkproj globs
mkdir -p "$WORK/globs/.planning/phases/01-x"
plan globs '01-x/01-PLAN.md' T-01-01 '' '"*.ts", "docs/*.md"' REQ-1
if run_validator globs >/dev/null 2>&1; then
  y="$WORK/globs/.planning/graph/tickets.yaml"
  files_line="$(grep '    files:' "$y" || true)"
  # an unquoted '*' at the start of a flow entry is a YAML alias indicator
  if grep -Eq "\[\*|, \*" <<<"$files_line"; then
    bad "generated tickets.yaml quotes glob values" "$files_line"
  else
    ok "generated tickets.yaml quotes glob values"
  fi
  if grep -q "^    files: \['\*\.ts', 'docs/\*\.md'\]$" <<<"$files_line"; then
    ok "generated tickets.yaml renders globs as single-quoted scalars"
  else
    bad "generated tickets.yaml renders globs as single-quoted scalars" "$files_line"
  fi
else
  bad "a plan with glob paths validates" "$(run_validator globs || true)"
fi

# @contract: a sparseplan fixture lists only the criteria passed as its last argument.
sparseplan() {
  mkdir -p "$WORK/$1/.planning/phases/${2%%/*}"
  printf -- '---\nphase: %s\ntitle: "Ticket %s"\ntype: implementation\ndepends_on: []\nfiles_modified: [src/a.ts]\nrequirements: [%s]\ndelivery:\n  ticket: %s\n  risk: low\n  human_checkpoint: false\n---\n## Goal\nx\n%b' \
    "${2%%-*}" "$3" "$4" "$3" "${5:-}" > "$WORK/$1/.planning/phases/$2"
}

mkproj nocriteria
sparseplan nocriteria '01-x/01-PLAN.md' T-01-01 REQ-1
rejects nocriteria '01-x/01-PLAN.md: lists no acceptance criterion' "a fresh phase refuses a plan that lists no criterion"

mkproj delivered
sparseplan delivered '01-x/01-PLAN.md' T-01-01 REQ-1
mkdir -p "$WORK/delivered/.planning/graph"
echo '{"tickets":{"T-01-01":{"status":"merged"}}}' > "$WORK/delivered/.planning/graph/delivery-state.json"
if out="$(run_validator delivered)"; then
  ok "the same plan in a phase with a delivered ticket passes"
else
  bad "the same plan in a phase with a delivered ticket passes" "$out"
fi

mkproj uncited
sparseplan uncited '01-x/01-PLAN.md' T-01-01 'REQ-1, REQ-2' '## Acceptance criteria\n- REQ-1 holds.\n'
rejects uncited 'requirement REQ-2 is cited by no acceptance criterion' "a plan requirement that no criterion cites is refused"

mkproj uncarried
plan uncarried '01-x/01-PLAN.md' T-01-01 '' 'src/a.ts' REQ-1
printf '### Phase 1: X\n**Requirements**: REQ-1, REQ-9\n' > "$WORK/uncarried/.planning/ROADMAP.md"
rejects uncarried 'ROADMAP requirement REQ-9 is in no plan' "a ROADMAP phase requirement that no plan carries is refused"

# ── 9. graph-gate applicability (it runs at plan:post in EVERY GSD project) ──
echo "graph-gate applicability"

mkdir -p "$WORK/empty"
run_gate empty >/dev/null 2>&1 \
  && ok "a project with no .planning/phases passes (nothing to gate)" \
  || bad "a project with no .planning/phases passes" "$(run_gate empty)"

# a plain GSD project: plans exist, but no delivery: block anywhere
mkdir -p "$WORK/plaingsd/.planning/phases/01-x"
cat > "$WORK/plaingsd/.planning/phases/01-x/01-PLAN.md" <<'EOF'
---
phase: 01
plan: 01
title: "A plain GSD plan"
type: implementation
depends_on: []
---
## Goal
Nothing to do with the delivery conveyor.
EOF
if out="$(run_gate plaingsd)"; then
  grep -q 'not a delivery-conveyor project' <<<"$out" \
    && ok "a plain GSD project is NOT blocked at plan:post" \
    || ok "a plain GSD project is not blocked at plan:post"
else
  bad "a plain GSD project is not blocked at plan:post" "$out"
fi

# a conveyor project with an invalid graph MUST still be blocked (fail closed)
run_gate nofiles >/dev/null 2>&1 \
  && bad "a conveyor project with an invalid graph is blocked" \
  || ok "a conveyor project with an invalid graph is blocked (fail closed)"

# a conveyor project with a valid graph passes
run_gate diamond >/dev/null 2>&1 \
  && ok "a conveyor project with a valid graph passes" \
  || bad "a conveyor project with a valid graph passes" "$(run_gate diamond)"

# explicit opt-out — the GSD-native key is the capability's own declared one
mkdir -p "$WORK/optout/.planning/phases/01-x"
cp "$WORK/nofiles/.planning/phases/01-x/01-PLAN.md" "$WORK/optout/.planning/phases/01-x/01-PLAN.md"
echo '{"delivery_pipeline":{"graph_gate":false}}' > "$WORK/optout/.planning/config.json"
run_gate optout >/dev/null 2>&1 \
  && ok "delivery_pipeline.graph_gate:false opts a project out (GSD-native key)" \
  || bad "delivery_pipeline.graph_gate:false opts a project out" "$(run_gate optout)"

# the legacy shipyard-namespaced key still works
echo '{"pipeline":{"graph_gate":false}}' > "$WORK/optout/.planning/config.json"
run_gate optout >/dev/null 2>&1 \
  && ok "pipeline.graph_gate:false still opts out (legacy alias)" \
  || bad "pipeline.graph_gate:false still opts out" "$(run_gate optout)"

# ...and the GSD-native key wins when the two disagree
echo '{"delivery_pipeline":{"graph_gate":true},"pipeline":{"graph_gate":false}}' > "$WORK/optout/.planning/config.json"
run_gate optout >/dev/null 2>&1 \
  && bad "delivery_pipeline.graph_gate:true overrides the legacy opt-out" \
  || ok "delivery_pipeline.graph_gate:true overrides the legacy opt-out"

mkproj verif
plan verif "01-x/01-PLAN.md" T-01-01 "" "a.txt" "R1"
printf '%s\n' '## Verification commands' '- `node -e "const c=1;process.exit(0)"`' \
  '- `node --test tests/unit/a.test.cjs`' >> "$WORK/verif/.planning/phases/01-x/01-PLAN.md"
if out="$(run_validator verif)"; then ok "quoted inline JavaScript passes Gate 2 without approval"; else bad "quoted inline JavaScript passes Gate 2 without approval" "$out"; fi
if out="$(run_gate verif)"; then ok "the staged plan:post gate admits quoted inline code"; else bad "the staged plan:post gate admits quoted inline code" "$out"; fi
printf '%s\n' '- `node --test a.cjs && node --test b.cjs`' >> "$WORK/verif/.planning/phases/01-x/01-PLAN.md"
rejects verif '"&" is unquoted' "implicit shell composition fails instead of silently skipping the second check"
python3 - "$WORK/verif/.planning/phases/01-x/01-PLAN.md" <<'PYFIX'
import sys
path = sys.argv[1]
text = open(path).read().replace('- `node --test a.cjs && node --test b.cjs`\n', '')
text += '- `bash -c "true && false"`\n'
open(path, 'w').write(text)
PYFIX
if out="$(run_validator verif)"; then ok "an explicit shell is admitted without host authority"; else bad "an explicit shell is admitted without host authority" "$out"; fi
echo '{"pipeline":{"verification_commands":{"default":[{"argv":["node","--test"]}]}}}' > "$WORK/verif/.planning/config.json"
if out="$(run_validator verif)"; then ok "an approved command passes Gate 2"; else bad "an approved command passes Gate 2" "$out"; fi
echo '{"pipeline":{"verification_commands":{"default":[{"argv":["make","check"]}]}}}' > "$WORK/verif/.planning/config.json"
if out="$(run_validator verif)"; then ok "unlisted commands pass in sandbox"; else bad "unlisted commands pass in sandbox" "$out"; fi
echo '{broken' > "$WORK/verif/.planning/config.json"
rejects verif '.planning/config.json is invalid' "invalid config cannot pass through automatic sandbox admission"

mkproj verifrepo
plan verifrepo "01-x/01-PLAN.md" T-01-01 "" "a.txt" "R1" low false "" "repo: acme/web"
printf '%s\n' '## Verification commands' '- `node --test tests/unit/a.test.cjs`' >> "$WORK/verifrepo/.planning/phases/01-x/01-PLAN.md"
echo '{"pipeline":{"verification_commands":{"default":[{"argv":["node","--test"]}],"acme/web":[{"argv":["make","check"]}]}}}' > "$WORK/verifrepo/.planning/config.json"
if out="$(run_validator verifrepo)"; then ok "repository commands need no new approval"; else bad "repository commands need no new approval" "$out"; fi
echo '{"pipeline":{"verification_commands":{"default":[{"argv":["make","check"]}],"acme/web":[{"argv":["node","--test"]}]}}}' > "$WORK/verifrepo/.planning/config.json"
if out="$(run_validator verifrepo)"; then ok "the repository's own allow-list entry admits the command"; else bad "the repository's own allow-list entry admits the command" "$out"; fi

mkproj nearmiss
plan nearmiss "01-x/01-PLAN.md" T-01-01 "" "a.txt" "R1"
plan nearmiss "01-x/02-PLAN.md" T-01-02 "" "b.txt" "R2"
plan nearmiss "01-x/03-PLAN.md" T-01-03 "" "c.txt" "R3"
printf '%s\n' '## Verification commands' '- `node --test a.test.cjs`' >> "$WORK/nearmiss/.planning/phases/01-x/01-PLAN.md"
printf '%s\n' '## Verification commands' '- `node --test a.test.cjs b.test.cjs`' >> "$WORK/nearmiss/.planning/phases/01-x/02-PLAN.md"
printf '%s\n' '## Verification commands' '- `node --test a.test.cjs b.test.cjs c.test.cjs`' >> "$WORK/nearmiss/.planning/phases/01-x/03-PLAN.md"
printf '%s\n' '{"pipeline":{"verification_commands":{"default":[{"argv":["node","--test","a.test.cjs","b.test.cjs"],"profile":"host"}]}}}' > "$WORK/nearmiss/.planning/config.json"
near_text='near miss of the configured host command `node --test a.test.cjs b.test.cjs`'
rejects nearmiss "T-01-01: .*\`node --test a.test.cjs\` would be refused.*$near_text" "a strict prefix of a host command blocks Gate 2 while no ticket of its phase is merged"
rejects nearmiss "T-01-03: .*\`node --test a.test.cjs b.test.cjs c.test.cjs\` would be refused.*$near_text" "a strict extension of a host command blocks Gate 2 while no ticket of its phase is merged"
mkdir -p "$WORK/nearmiss/.planning/graph"
printf '%s\n' '{"tickets":{"T-01-02":{"status":"merged"}}}' > "$WORK/nearmiss/.planning/graph/delivery-state.json"
if out="$(run_validator nearmiss)"; then
  grep -q "warning: T-01-01: .*\`node --test a.test.cjs\` .*$near_text" <<<"$out" \
    && ok "a strict prefix is a warning once a sibling ticket is merged" \
    || bad "a strict prefix is a warning once a sibling ticket is merged" "$out"
  grep -q "warning: T-01-03: .*\`node --test a.test.cjs b.test.cjs c.test.cjs\` .*$near_text" <<<"$out" \
    && ok "a strict extension is a warning once a sibling ticket is merged" \
    || bad "a strict extension is a warning once a sibling ticket is merged" "$out"
else
  bad "a near miss in a phase with a merged ticket does not fail Gate 2" "$out"
fi

mkproj unmatched
plan unmatched "01-x/01-PLAN.md" T-01-01 "" "a.txt" "R1"
printf '%s\n' '## Verification commands' '- `node --test other.test.cjs`' >> "$WORK/unmatched/.planning/phases/01-x/01-PLAN.md"
printf '%s\n' '{"pipeline":{"verification_commands":{"default":[{"argv":["make","check"]}]}}}' > "$WORK/unmatched/.planning/config.json"
if out="$(run_validator unmatched)"; then
  grep -q 'warning: T-01-01: .*`node --test other.test.cjs` .*matches no configured verification command' <<<"$out" \
    && ok "an unmatched command is a warning and not an error" \
    || bad "an unmatched command is a warning and not an error" "$out"
else
  bad "an unmatched command does not fail Gate 2" "$out"
fi

mkproj casetwin
plan casetwin "01-x/01-PLAN.md" T-01-01 "" "tests/main_unit/package/**" "R1"
git -C "$WORK/casetwin" init -q
twin_blob="$(echo a | git -C "$WORK/casetwin" hash-object -w --stdin)"
git -C "$WORK/casetwin" update-index --add --cacheinfo "100644,$twin_blob,tests/main_unit/Package/a.ts"
git -C "$WORK/casetwin" update-index --add --cacheinfo "100644,$twin_blob,tests/main_unit/package/b.ts"
out="$(run_validator casetwin)" || true
grep -q 'tests/main_unit/Package and tests/main_unit/package, tracked side by side' <<<"$out" \
  && ok "two tracked directories that differ only in case are warned about when a plan touches them" \
  || bad "two tracked directories that differ only in case are warned about when a plan touches them" "$out"
plan casetwin "01-x/01-PLAN.md" T-01-01 "" "src/other.ts" "R1"
out="$(run_validator casetwin)" || true
grep -q 'differing only in letter case' <<<"$out" \
  && bad "a plan that does not touch the twins gets no case warning" "$out" \
  || ok "a plan that does not touch the twins gets no case warning"

echo
echo "$pass passed, $fail failed"
[[ "$fail" -eq 0 ]] || exit 1
echo "graph validator smoke passed"
