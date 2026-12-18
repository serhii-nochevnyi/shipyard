#!/usr/bin/env bash
set -euo pipefail

# Deterministic worktree lifecycle for ticket executors.
#
#   ticket-worktree.sh create <ticket-id> <branch> <base-ref>   # cuts from origin/<base-ref> when it exists, else the given ref
#   ticket-worktree.sh remove <ticket-id>
#   ticket-worktree.sh path   <ticket-id>
#   ticket-worktree.sh list            # human: `git worktree list`
#   ticket-worktree.sh list --json     # machine: [{"ticket","path","branch"}]
#   ticket-worktree.sh gc              # classify every pipeline worktree (report only)
#   ticket-worktree.sh gc --prune      # …and remove the ones proven safe
#   ticket-worktree.sh gc --json       # machine-readable classification
#   ticket-worktree.sh root            # print the worktree root directory
#
# Worktrees live in <repo>/../.wt-<repo-name>/<ticket-id> so parallel executors
# never touch each other's checkout or the main working tree. Override the
# location with SHIPYARD_WORKTREE_ROOT (needed when the repo's parent directory
# is not writable — e.g. a repo checked out directly at /projects).
#
# create/remove are IDEMPOTENT: re-running a partially finished delivery must not
# fail on "already exists"/"nothing to remove", because the babysit loop and the
# reaper both re-enter after an interrupted run.
#
# `gc` exists because the reaper cannot see everything: it walks the CURRENT
# tickets.json and removes what delivery-state marks `reapable`, so a worktree
# whose ticket was re-decomposed away, one left by a run that died, or one from a
# phase delivered months ago is invisible to it and accumulates forever. That is
# not cosmetic — a large enough worktree set makes the sandbox profile exceed the
# argv limit (E2BIG) and every sandboxed command starts failing. gc reports by
# default and prunes only what it can PROVE is safe — delivery-state saying the
# ticket is merged, never the mere absence of a remote branch, which is also what
# an unpushed commit looks like; SHIPYARD_WORKTREE_WARN_AT (default 20) is when
# it starts saying the set is too big.

cmd="${1:-}"
ticket="${2:-}"

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "not inside a git repository" >&2; exit 1; }
repo_name="$(basename "$repo_root")"
wt_base="${SHIPYARD_WORKTREE_ROOT:-$(dirname "$repo_root")/.wt-${repo_name}}"
scripts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
reachability_script="$scripts_dir/run-reachability.cjs"
diamond_script="$scripts_dir/diamond-parents.cjs"
scratch_script="$scripts_dir/conveyor-scratch.cjs"
ticket_base_script="$scripts_dir/ticket-base.cjs"
guard_script="$scripts_dir/lock.cjs"

git_guard() { node "$guard_script" "$1" "$repo_root" "$$" "${@:2}"; }

case "$cmd" in
  create|remove|cleanup|gc)
    if [[ -z "${SHIPYARD_GIT_GUARD_KEY:-}" ]]; then
      exec node "$guard_script" git-run "$repo_root" ticket-worktree "$@"
    fi
    git_guard git-enter
    git() { command git -c maintenance.auto=false -c gc.auto=0 "$@"; }
    trap 'exit 130' INT
    trap 'exit 143' TERM
    ;;
esac

# WHICH EDITION of <base> a worktree is cut from: ORIGIN's, whenever it exists.
#
# A base ref may exist only on the remote — a bare branch name does not resolve
# through `git rev-parse` unless a local ref exists, so a second delivery run (or
# a fresh clone, or a machine that never created the epic locally) used to die
# with "base ref not found" on every root ticket. That is the case this function
# was written for, and it is the LOUD one.
#
# The quiet one is worse, and it is why origin now comes FIRST: a bare name
# resolves refs/heads before refs/remotes, so a stale local `epic/<phase>` — the
# state every session checkout is in after the sentinel squash-merges through the
# GitHub API, since nothing moves the local ref — silently won the lookup, and
# `create` cut the worktree from the pre-merge tip while reporting success. Four
# separate times in one session, against epics 27 and 31 commits behind the base,
# each containing none of the predicates the plans were written against.
#
# So the board's edition wins, and a divergent local ref is REPORTED rather than
# obeyed: the PR's base and scope-gate both measure `origin/<base>` (see
# graph-dir.cjs's resolveBaseRef), so a worktree cut from a local ref that is
# AHEAD of origin carries commits the base does not have and scope-gate flags
# them as violations — a false failure of the kind that gets a gate switched off.
# The full refs/remotes/ probe makes SHAs and already-prefixed refs fall through.
#
# Prints "<ref-name>\t<sha>"; the NAME is what callers print, because a silently
# substituted base would be a new invisible behaviour.
resolve_base() {
  local ref="$1" out origin_sha local_sha candidate
  origin_sha="$(git -C "$repo_root" rev-parse --verify --quiet "refs/remotes/origin/$ref^{commit}" 2>/dev/null || true)"
  if [[ -n "$origin_sha" ]]; then
    local_sha="$(git -C "$repo_root" rev-parse --verify --quiet "refs/heads/$ref^{commit}" 2>/dev/null || true)"
    if [[ -n "$local_sha" && "$local_sha" != "$origin_sha" ]]; then
      echo "base $ref: measuring origin/$ref (${origin_sha:0:7}); the LOCAL ref of that name is at ${local_sha:0:7} and is not what this worktree is cut from" >&2
    fi
    printf '%s\t%s' "origin/$ref" "$origin_sha"
    return 0
  fi
  # No origin edition at all: a local branch, a sha, a tag, an already-prefixed
  # ref. Nothing here can be stale relative to something that does not exist.
  for candidate in "$ref" "refs/heads/$ref"; do
    if out="$(git -C "$repo_root" rev-parse --verify --quiet "${candidate}^{commit}" 2>/dev/null)"; then
      printf '%s\t%s' "$candidate" "$out"
      return 0
    fi
  done
  return 1
}

# How far a branch this script is about to REUSE stands from the base it was
# supposed to be cut from. Reuse is the normal resumed-run path and it used to be
# silent, so a branch cut before three ticket merges landed looked identical to
# one cut a second ago. Reported, never acted on: merging the base in is the
# fixer's job (base-merge.cjs) and re-cutting the branch would discard work.
reuse_distance() { # <branch> <base-ref-name>
  local branch="$1" base_name="$2" counts behind ahead
  [[ -n "$base_name" ]] || { printf '%s' "the base does not resolve here, so its distance is unknown"; return 0; }
  counts="$(git -C "$repo_root" rev-list --left-right --count "$base_name...$branch" 2>/dev/null || true)"
  [[ -n "$counts" ]] || { printf '%s' "distance from $base_name unknown (the branch and the base share no history)"; return 0; }
  behind="$(printf '%s' "$counts" | cut -f1)"
  ahead="$(printf '%s' "$counts" | cut -f2)"
  printf '%s commit(s) behind %s, %s ahead' "$behind" "$base_name" "$ahead"
}

# The pipeline's own worktrees, keyed by ticket id, as JSON. Shared by `list --json`
# and `gc` so both see exactly the same set.
#
# `git worktree list` prints RESOLVED paths, so the prefix we compare against must
# be resolved too — otherwise a root reached through a symlink (a macOS
# /var -> /private/var TMPDIR, a symlinked home) matches nothing and the caller
# concludes there are no worktrees at all.
list_json() {
  local list_base="$wt_base"
  [[ -d "$wt_base" ]] && list_base="$(cd "$wt_base" && pwd -P)"
  # the root is passed as an argv, not an env prefix: a `VAR=x a | b`
  # assignment applies to `a` only, so `node` would never have seen it.
  git -C "$repo_root" worktree list --porcelain | node -e '
    let raw = "";
    process.stdin.on("data", (d) => (raw += d)).on("end", () => {
      const base = String(process.argv[1] || "").replace(/\/+$/, "");
      const out = [];
      let cur = {};
      const flush = () => {
        if (!cur.worktree) return;
        const p = cur.worktree;
        if (p === base || !p.startsWith(base + "/")) { cur = {}; return; }
        const rest = p.slice(base.length + 1);
        if (rest.includes("/")) { cur = {}; return; }
        out.push({ ticket: rest, path: p, branch: (cur.branch || "").replace(/^refs\/heads\//, "") || null });
        cur = {};
      };
      for (const line of raw.split("\n")) {
        if (line === "") { flush(); continue; }
        const sp = line.indexOf(" ");
        const k = sp === -1 ? line : line.slice(0, sp);
        const v = sp === -1 ? "" : line.slice(sp + 1);
        cur[k] = v;
      }
      flush();
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    });
  ' "$list_base"
}

case "$cmd" in
  create)
    branch="${3:-}"
    base="${4:-}"
    [[ "$ticket" =~ ^T-[0-9]+-[0-9]+$ && -n "$branch" && -n "$base" ]] || {
      echo "usage: ticket-worktree.sh create <ticket-id> <branch> <base-ref> [--graph <dir> [--base-ref <ref> --base-oid <oid> [--claim <attempt> [--retire-head <oid>]]]]" >&2
      exit 2
    }
    graph_dir=""; pinned_ref=""; pinned_oid=""; claim=""; retire_head=""
    shift 4
    while (( $# )); do
      [[ -n "${2:-}" ]] || exit 2
      case "$1" in
        --graph|--graph-dir) [[ -z "$graph_dir" ]] || exit 2; graph_dir="$2" ;;
        --base-ref) [[ -z "$pinned_ref" ]] || exit 2; pinned_ref="$2" ;;
        --base-oid) [[ -z "$pinned_oid" ]] || exit 2; pinned_oid="$2" ;;
        --claim) [[ -z "$claim" ]] || exit 2; claim="$2" ;;
        --retire-head) [[ -z "$retire_head" ]] || exit 2; retire_head="$2" ;;
        *) echo "unknown create option: $1" >&2; exit 2 ;;
      esac
      shift 2
    done
    pinned=false
    if [[ -n "$pinned_ref" || -n "$pinned_oid" ]]; then
      [[ -n "$graph_dir" && "$pinned_ref" == refs/remotes/origin/* &&
         "$pinned_oid" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || {
        echo "pinned create requires a canonical graph, full origin tracking ref and commit OID" >&2
        exit 2
      }
      pinned=true
    fi
    if [[ -n "$claim" ]] && ! $pinned; then
      echo "claimed create requires a pinned base" >&2
      exit 2
    fi
    if [[ -n "$retire_head" && ( -z "$claim" || ! "$retire_head" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ) ]]; then
      echo "retiring a stale branch requires a claimed create and the exact retired head" >&2
      exit 2
    fi
    if [[ -n "$graph_dir" ]]; then
      graph_dir="$(git_guard git-graph "$graph_dir" "$ticket" "$branch")"
    else
      graph_dir="$repo_root/.planning/graph"
    fi
    wt_dir="$wt_base/$ticket"
    git_guard git-target "$branch" "$ticket" "$wt_dir"
    selected=""
    checked_ref="$pinned_ref"; checked_oid="$pinned_oid"; landing_oid=""
    if [[ -n "$claim" ]]; then
      selected="$(node "$ticket_base_script" resolve --graph-dir "$graph_dir" --ticket "$ticket" --requested-base "$base" --claim "$claim")"
      base="$(printf '%s' "$selected" | node -e '
        const selected = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const [graph, ref, oid] = process.argv.slice(1);
        if (selected.graph_dir !== graph || selected.ref !== ref || selected.oid !== oid) {
          process.stderr.write("pinned create differs from the durable claim\n");
          process.exit(10);
        }
        process.stdout.write(selected.base);
      ' "$graph_dir" "$pinned_ref" "$pinned_oid")"
    elif [[ -f "$graph_dir/tickets.json" ]]; then
      legacy_selection="$(node "$ticket_base_script" resolve --graph-dir "$graph_dir" --ticket "$ticket" --requested-base "$base" --for-create)"
      legacy_fields="$(printf '%s' "$legacy_selection" | node -e '
        const { base, ref, oid, proof } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        if (/[\t\r\n]/.test(base)) process.exit(2);
        console.log([base, ref, oid, proof?.landingOid].join("\t"));
      ')"
      IFS=$'\t' read -r base resolved_ref resolved_oid landing_oid <<< "$legacy_fields"
      if [[ -n "$resolved_ref" && -n "$checked_ref" && ( "$checked_ref" != "$resolved_ref" || "$checked_oid" != "$resolved_oid" ) ]]; then
        echo "pinned create differs from the graph-resolved base proof" >&2
        exit 10
      fi
      checked_ref="${resolved_ref:-$checked_ref}"
      checked_oid="${resolved_oid:-$checked_oid}"
    fi
    remote_base="${base#refs/remotes/origin/}"
    if [[ "$remote_base" == "$base" ]]; then remote_base="${base#origin/}"; fi
    if [[ "$remote_base" == "$base" ]]; then remote_base="${base#refs/heads/}"; fi
    git_guard git-branch "$remote_base"
    if [[ -n "$checked_ref" && "$checked_ref" != "refs/remotes/origin/$remote_base" ]]; then
      echo "pinned base ref differs from the graph-resolved base" >&2
      exit 2
    fi
    if ! $pinned; then
      fetched_oid="$(git_guard git-fetch "$remote_base")"
      if [[ -n "$checked_oid" && "$fetched_oid" != "$checked_oid" ]]; then
        echo "fetched base differs from the committed base proof" >&2
        exit 10
      fi
    fi
    if [[ -n "$landing_oid" ]] && ! git -C "$repo_root" merge-base --is-ancestor "$landing_oid" "$checked_oid"; then
      echo "the verified carrier does not contain the primary parent's landing commit" >&2
      exit 10
    fi
    # @invariant: A retired branch and its worktree are moved aside, never deleted.
    if [[ -n "$retire_head" ]]; then
      archive_branch="archive/$ticket-stale-${retire_head:0:12}"
      archive_dir="$wt_base/$ticket.stale-${retire_head:0:12}"
      git_guard git-target "$archive_branch"
      current_head="$(git -C "$repo_root" rev-parse --verify -q "refs/heads/$branch^{commit}" || true)"
      archived_head="$(git -C "$repo_root" rev-parse --verify -q "refs/heads/$archive_branch^{commit}" || true)"
      if [[ -n "$current_head" && ( "$current_head" != "$retire_head" || -n "$archived_head" ) ]] ||
          [[ -z "$current_head" && -n "$archived_head" && "$archived_head" != "$retire_head" ]]; then
        echo "the stale branch $branch no longer matches the retired head ${retire_head:0:12} — nothing was archived" >&2
        exit 10
      fi
      if [[ -e "$wt_dir" ]]; then
        if [[ -e "$archive_dir" || "$(git -C "$wt_dir" rev-parse --verify -q HEAD || true)" != "$retire_head" ]] ||
            ! node -e '
              const status = require(process.argv[1]).statusIgnoringScratch(process.argv[2], { forJudge: false });
              process.exit(status.ok && status.entries.length === 0 ? 0 : 1);
            ' "$scratch_script" "$wt_dir"; then
          echo "the stale worktree $wt_dir is not the clean retired head — nothing was archived" >&2
          exit 10
        fi
        git -C "$repo_root" worktree move "$wt_dir" "$archive_dir" 1>&2
      fi
      if [[ -n "$current_head" ]]; then
        git -C "$repo_root" branch -m -- "$branch" "$archive_branch" 1>&2
        echo "archived the stale $branch (${retire_head:0:7}) as $archive_branch" >&2
      fi
    fi
    proof_args=(prove --repo "$repo_root" --base "$base" --branch "$branch" --worktree "$wt_dir" --json)
    diamond_epic=""
    diamond_parents=""
    diamond_cascade=""
    if [[ -f "$graph_dir/tickets.json" ]] && node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(j.tickets && j.tickets[process.argv[2]] ? 0 : 1)' "$graph_dir/tickets.json" "$ticket" 2>/dev/null; then
      proof_args+=(--ticket "$ticket" --graph "$graph_dir")
      diamond_json="$(node "$diamond_script" non-primary "$ticket" --graph "$graph_dir" --json)"
      diamond_parents="$(printf '%s' "$diamond_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).non_primary.join(", ")))')"
      diamond_epic="$(printf '%s' "$diamond_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).epic||""))')"
      diamond_cascade="$(printf '%s' "$diamond_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write((JSON.parse(s).cascade||[]).join("\n")))')"
      if [[ -n "$claim" ]]; then
        printf '%s' "$selected" | node -e '
          const fs = require("node:fs");
          const { inherited } = JSON.parse(fs.readFileSync(0, "utf8"));
          const { non_primary, epic, cascade, cascade_heads } = JSON.parse(process.argv[1]);
          const refs = new Set(non_primary.length ? [epic, ...cascade] : []);
          if (refs.size !== Object.keys(inherited).length || [...refs].some(ref => !Object.hasOwn(inherited, ref))
              || Object.entries(cascade_heads).some(([branch, head]) => inherited[branch] !== head)) {
            process.stderr.write("diamond dependencies differ from the durable claim\n");
            process.exit(10);
          }
        ' "$diamond_json"
      fi
      if ! $pinned && [[ -n "$diamond_parents" && -n "$diamond_epic" && ! -e "$wt_dir" ]] &&
          ! git -C "$repo_root" show-ref --verify --quiet "refs/heads/$branch"; then
        while IFS= read -r inherited; do
          [[ -n "$inherited" && "$inherited" != "$remote_base" ]] || continue
          git_guard git-fetch "$inherited" >/dev/null || {
            echo "diamond child $ticket cannot verify origin/$inherited" >&2
            exit 13
          }
        done <<< "$diamond_epic"$'\n'"$diamond_cascade"
      fi
      if [[ -z "$claim" && ! -e "$wt_dir" ]] && ! git -C "$repo_root" show-ref --verify --quiet "refs/heads/$branch"; then
        while IFS=$'\t' read -r inherited expected_head; do
          [[ -n "$inherited" ]] || continue
          if [[ "$(git -C "$repo_root" rev-parse --verify -q "refs/remotes/origin/$inherited^{commit}")" != "$expected_head" ]]; then
            echo "diamond child $ticket: origin/$inherited differs from the committed carrier head" >&2
            exit 13
          fi
        done < <(printf '%s' "$diamond_json" | node -e '
          const { cascade_heads } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          for (const [branch, head] of Object.entries(cascade_heads)) console.log(branch + "\t" + head);
        ')
      fi
    fi
    diamond_reuse_warning() {
      local ref="$1"
      [[ -n "$diamond_parents" && -n "$diamond_epic" ]] || return 0
      if ! git -C "$repo_root" merge-base --is-ancestor "origin/$diamond_epic" "$ref" 2>/dev/null; then
        echo "warning: $ticket is a diamond child (non-primary parents $diamond_parents) and origin/$diamond_epic is not in $ref — run base-merge.cjs $ticket --worktree $wt_dir --base $diamond_epic" >&2
      fi
    }
    emit_create() {
      if $pinned; then
        printf '%s' "$proof_json" | node -e '
          const fs = require("node:fs");
          const proof = JSON.parse(fs.readFileSync(0, "utf8"));
          const [worktree, selected, report] = process.argv.slice(1);
          const body = JSON.stringify({ worktree: selected ? fs.realpathSync(worktree) : worktree, proof,
            ...(selected ? { selected: JSON.parse(selected) } : {}) }) + "\n";
          if (report) fs.writeFileSync(report, body, { flag: "wx", mode: 0o600 });
          else process.stdout.write(body);
        ' "$wt_dir" "$selected" "${selected:+${SHIPYARD_PREPARE_REPORT:-}}"
      else
        printf '%s\n' "$wt_dir"
      fi
    }
    if proof_json="$(node "$reachability_script" "${proof_args[@]}" 2>/dev/null)"; then
      base_name="$(printf '%s' "$proof_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).origin.ref))')"
      base_sha="$(printf '%s' "$proof_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).origin.sha))')"
      proven=true
    else
      proof_status=$?
      proven=false
      proof_code="$(printf '%s' "$proof_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).reason.code||"")}catch{}})')"
      reusable=false
      [[ -e "$wt_dir" ]] && reusable=true
      git -C "$repo_root" show-ref --verify --quiet "refs/heads/$branch" && reusable=true
      if ! $pinned && [[ "$proof_status" == "10" && "$proof_code" == "BASE_NOT_ANCESTOR" && "$reusable" == true ]]; then
        if resolved="$(resolve_base "$base")"; then
          base_name="${resolved%%$'\t'*}"; base_sha="${resolved##*$'\t'}"
          echo "reachability pending for $ticket: $proof_code — preserving the existing branch and worktree for base-merge" >&2
        else
          printf '%s\n' "$proof_json" >&2
          exit "$proof_status"
        fi
      else
        printf '%s\n' "$proof_json" >&2
        exit "$proof_status"
      fi
    fi
    if [[ -n "$checked_ref" && ( "refs/remotes/$base_name" != "$checked_ref" || "$base_sha" != "$checked_oid" ) ]]; then
      echo "pinned base differs from the live reachability proof" >&2
      exit 10
    fi
    if $proven; then
      echo "reachability proven for $ticket from $base_name (${base_sha:0:7})" >&2
    fi

    # Measured BEFORE the reuse branches, because both of them report a distance
    # against it — but not fatally here: a resumed run whose base branch has
    # since been reaped must still be able to reuse its own worktree. The create
    # path below is where a base that resolves to nothing is a hard error.
    # Already there? Reuse it when it holds the right branch; refuse only on a
    # genuine mismatch, which is a state a human has to look at.
    if [[ -e "$wt_dir" ]]; then
      current="$(git -C "$wt_dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '')"
      if [[ "$current" == "$branch" ]]; then
        echo "reusing existing worktree for $ticket ($wt_dir, branch $branch) — $(reuse_distance "$branch" "$base_name")" >&2
        diamond_reuse_warning "$branch"
        emit_create
        exit 0
      fi
      echo "worktree $wt_dir exists but is on '${current:-unknown}', expected '$branch' — resolve by hand" >&2
      exit 1
    fi

    [[ -n "$base_sha" ]] || {
      echo "base ref not found: $base (looked for origin/$base, $base, refs/heads/$base)" >&2
      exit 1; }

    if ! mkdir -p "$wt_base" 2>/dev/null; then
      echo "cannot create the worktree root $wt_base — set SHIPYARD_WORKTREE_ROOT to a writable path" >&2
      exit 1
    fi
    [[ -w "$wt_base" ]] || {
      echo "worktree root $wt_base is not writable — set SHIPYARD_WORKTREE_ROOT to a writable path" >&2
      exit 1; }

    git_guard git-target "$branch" "$ticket" "$wt_dir"
    diamond_oid() {
      local ref="$1"
      if [[ -n "$claim" ]]; then
        printf '%s' "$selected" | node -e '
          const { inherited } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
          const ref = process.argv[1];
          if (!Object.hasOwn(inherited, ref)) process.exit(10);
          process.stdout.write(inherited[ref]);
        ' "$ref"
      else
        git -C "$wt_dir" rev-parse --verify -q "refs/remotes/origin/$ref^{commit}"
      fi
    }
    # git worktree add chats on stdout; keep stdout clean — it is the API
    # (the orchestrator consumes the printed path).
    if git -C "$repo_root" show-ref --verify --quiet "refs/heads/$branch"; then
      # An existing local branch is reused AS IT STANDS — it may hold committed
      # work that exists nowhere else, so it is never re-cut onto the base. Say
      # how far from the base it is instead of reusing it silently.
      echo "reusing existing branch $branch — $(reuse_distance "$branch" "$base_name")" >&2
      git -C "$repo_root" worktree add -- "$wt_dir" "$branch" 1>&2
      diamond_reuse_warning "$branch"
    else
      git -C "$repo_root" worktree add --no-track -b "$branch" -- "$wt_dir" "$base_sha" 1>&2
      # track the remote base's branch name so `git push` / `@{u}` behave
      git -C "$wt_dir" branch --set-upstream-to="refs/remotes/origin/$branch" -- "$branch" 1>&2 2>/dev/null || true
      if [[ -n "$diamond_parents" ]]; then
        discard_fresh() {
          git -C "$repo_root" worktree remove --force -- "$wt_dir" >&2 &&
            git -C "$repo_root" branch -D -- "$branch" >&2
        }
        if [[ -z "$diamond_epic" ]] || ! epic_sha="$(diamond_oid "$diamond_epic")"; then
          discard_fresh
          echo "diamond child $ticket needs origin/${diamond_epic:-<epic>} for non-primary parents $diamond_parents, and it does not resolve — nothing was created" >&2
          exit 13
        fi
        if ! git -C "$wt_dir" merge --no-ff --no-edit --no-autostash -m "Merge $diamond_epic into $branch" "$epic_sha" 1>&2 2>/dev/null; then
          conflicts="$(git -C "$wt_dir" diff --name-only --diff-filter=U 2>/dev/null | tr '\n' ' ')"
          git -C "$wt_dir" merge --abort 1>&2 2>/dev/null || true
          discard_fresh
          echo "diamond child $ticket: merging origin/$diamond_epic conflicts in ${conflicts:-unknown paths} (non-primary parents $diamond_parents) — nothing was created" >&2
          exit 13
        fi
        if ! git -C "$wt_dir" merge-base --is-ancestor "$epic_sha" HEAD; then
          discard_fresh
          echo "diamond child $ticket: origin/$diamond_epic is not an ancestor of HEAD after the merge — nothing was created" >&2
          exit 13
        fi
        echo "base-merged $diamond_epic (${epic_sha:0:7}) — non-primary parents $diamond_parents are in this tree" >&2
        while IFS= read -r carrier; do
          [[ -n "$carrier" ]] || continue
          if ! carrier_sha="$(diamond_oid "$carrier")"; then
            discard_fresh
            echo "diamond child $ticket needs origin/$carrier to cascade from a non-primary parent, and it does not resolve — nothing was created" >&2
            exit 13
          fi
          if ! git -C "$wt_dir" merge --no-ff --no-edit --no-autostash -m "Merge $carrier into $branch" "$carrier_sha" 1>&2 2>/dev/null; then
            conflicts="$(git -C "$wt_dir" diff --name-only --diff-filter=U 2>/dev/null | tr '\n' ' ')"
            git -C "$wt_dir" merge --abort 1>&2 2>/dev/null || true
            discard_fresh
            echo "diamond child $ticket: merging origin/$carrier conflicts in ${conflicts:-unknown paths} — nothing was created" >&2
            exit 13
          fi
          echo "cascade-merged $carrier (${carrier_sha:0:7}) — the PR merges only after its non-primary parent lands in $diamond_epic" >&2
        done <<< "$diamond_cascade"
      fi
    fi
    emit_create
    ;;
  remove|cleanup)
    [[ "$ticket" =~ ^T-[0-9]+-[0-9]+$ ]] || { echo "an exact ticket ID is required" >&2; exit 2; }
    wt_dir="$wt_base/$ticket"
    if [[ "$cmd" == remove && ! -d "$wt_dir" ]]; then
      echo "no worktree for $ticket at $wt_dir — nothing to remove" >&2
      exit 0
    fi
    if [[ "$cmd" == cleanup && "$#" -eq 5 && "$5" == --resume-ref ]]; then
      git_guard git-cleanup-ref "$3" "$ticket" "$wt_dir" "$4"
      echo "finished cleanup for $wt_dir"
      exit 0
    fi
    branch="$(git_guard git-worktree '' "$ticket" "$wt_dir" "${4:-}")"
    if [[ "$cmd" == cleanup ]]; then
      [[ "$#" -eq 4 && "$branch" == "$3" && "$4" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ &&
         "$(git -C "$repo_root" rev-parse --verify "refs/heads/$branch")" == "$4" ]] || {
        echo "cleanup requires the attributed worktree branch and its pinned OID" >&2; exit 75; }
      git -C "$repo_root" worktree remove -- "$wt_dir" >&2
      git -C "$repo_root" update-ref -d "refs/heads/$branch" "$4" >&2
    else
      git -C "$repo_root" worktree remove --force -- "$wt_dir" >&2
    fi
    echo "removed $wt_dir"
    ;;
  path)
    [[ -n "$ticket" ]] || { echo "usage: ticket-worktree.sh path <ticket-id>" >&2; exit 2; }
    echo "$wt_base/$ticket"
    ;;
  root)
    echo "$wt_base"
    ;;
  list)
    # `list --json` reports only the PIPELINE's worktrees, keyed by ticket id, so
    # the reaper can act on data instead of parsing `git worktree list` prose.
    if [[ "${2:-}" == "--json" ]]; then
      list_json
    else
      git -C "$repo_root" worktree list
    fi
    ;;
  gc)
    scratch_names="$(node "$scratch_script" list)" || { echo "conveyor scratch list is unavailable" >&2; exit 2; }
    [[ -n "$scratch_names" ]] || { echo "conveyor scratch list is empty" >&2; exit 2; }
    do_prune=false; as_json=false
    for arg in "${@:2}"; do
      case "$arg" in
        --prune) do_prune=true ;;
        --json)  as_json=true ;;
        *) echo "usage: ticket-worktree.sh gc [--prune] [--json]" >&2; exit 2 ;;
      esac
    done

    warn_at="${SHIPYARD_WORKTREE_WARN_AT:-20}"
    [[ "$warn_at" =~ ^[0-9]+$ ]] || {
      echo "SHIPYARD_WORKTREE_WARN_AT must be a non-negative integer, got '$warn_at'" >&2; exit 2; }

    # Which tickets the CURRENT graph knows about. Its absence is the fail-closed
    # case: with no graph every worktree looks foreign, and "delete everything the
    # graph does not name" is precisely the mistake that loses a colleague's work.
    graph="$repo_root/.planning/graph/tickets.json"
    known=""; graph_present=false
    if [[ -f "$graph" ]]; then
      if known="$(node -e '
        const t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const ids = t && t.tickets ? Object.keys(t.tickets) : [];
        process.stdout.write(ids.join("\n"));
      ' "$graph" 2>/dev/null)"; then
        graph_present=true
      else
        echo "warning: $graph is unreadable — classifying every worktree as 'review' (nothing will be pruned)" >&2
      fi
    fi

    # POSITIVE EVIDENCE that a worktree's work has landed. The absence of
    # origin/<branch> is not evidence of anything: it is equally what an executor
    # looks like between committing its work and pushing it, which is the normal
    # mid-ticket state of EVERY ticket — so the rule that read "in the graph,
    # clean, no remote branch" as landed force-removed unpushed commits that
    # existed nowhere else. Only delivery-state saying the ticket is merged proves
    # it landed, and when there is no delivery-state nothing is provable, so
    # nothing is landed. (`reapable` is state-sync's stricter flag — merged AND no
    # open PR still hanging off the branch — so it implies `merged`; both are
    # accepted because either one is the store asserting the work is in.)
    # `state_note` is what a ticket's reason says when the store could not answer
    # for it, and MISSING and UNREADABLE are different facts with different
    # remedies — one is "no delivery has run here", the other is "the store is
    # corrupt, repair it". Both mean nothing is provable, so both still fail
    # closed; only the wording differs, and this verdict exists to be read.
    dstate="$repo_root/.planning/graph/delivery-state.json"
    state_rows=""; merged_ids=""; state_present=false
    state_note="no delivery-state.json"
    if [[ -f "$dstate" ]]; then
      if state_rows="$(node -e '
        const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const rows = [];
        for (const [id, r] of Object.entries(s && typeof s === "object" ? s : {})) {
          if (!r || typeof r !== "object") continue;
          const status = typeof r.status === "string" ? r.status : "unknown";
          const landed = status === "merged" || r.reapable === true;
          rows.push([id, status, landed ? "landed" : "-"].join("\t"));
        }
        process.stdout.write(rows.join("\n"));
      ' "$dstate" 2>/dev/null)"; then
        state_present=true
        merged_ids="$(printf '%s\n' "$state_rows" | awk -F'\t' '$3 == "landed" { print $1 }')"
      else
        state_note="delivery-state.json present but unreadable"
        echo "warning: $dstate is unreadable — nothing can be proven landed, so nothing will be pruned" >&2
      fi
    fi

    rows=""; total=0; gone_count=0; landed_count=0
    while IFS=$'\t' read -r ticket wt_path branch; do
      [[ -n "$ticket" ]] || continue
      total=$((total + 1))
      verdict=""; reason=""; porcelain=""
      remote_state=unknown
      if [[ -n "$branch" ]] && $graph_present && printf '%s\n' "$known" | grep -qxF "$ticket"; then
        if git_guard git-probe "$branch" "$ticket" "$wt_path"; then
          remote_state=live
        elif [[ "$?" == 3 ]]; then
          remote_state=absent
        fi
      fi
      if [[ "$remote_state" == unknown ]]; then
        verdict="review"; reason="origin could not verify the branch"
      elif [[ "$remote_state" == live ]]; then
        verdict="live"; reason="origin/$branch still exists"
      elif [[ ! -d "$wt_path" ]]; then
        verdict="gone"; reason="registered but the directory is missing"
      elif ! porcelain="$(git -C "$wt_path" status --porcelain --untracked-files=no 2>/dev/null)"; then
        # `--untracked-files=no`: the question `dirty` answers is "is there
        # unsaved WORK here", and that means TRACKED content. Every executor
        # worktree carries files from the shared conveyor scratch list as
        # untracked scratch (T-26-14), so the bare `--porcelain` reported EVERY
        # delivered ticket's worktree as `dirty` — the one class gc NEVER prunes,
        # deliberately. Measured: all five phase-27 worktrees `dirty`, two of
        # them with merged PRs, gc's own verdict `0 removable`; at cold start 32
        # worktrees with the E2BIG warning printed and still `0 removable`. The
        # count only ever came down because the reaper works from `reapable`.
        # `dirty` keeps its meaning for real
        # uncommitted work; only the question changed. The under-lock re-check
        # below asks the SAME question, because a classification that says
        # `landed` and a re-check that then says `dirty` prunes nothing at all.
        #
        # A `git status` that FAILS prints nothing, and the old
        # `[[ -n "$(git … status --porcelain)" ]]` read that silence as a clean
        # tree: a broken worktree, an unreadable gitdir link, an IO error or a
        # permission fault fell through to `live`/`landed`/`review` while the
        # reason claimed "tree clean" about a tree nothing had established
        # anything about. `landed` is the one verdict `--prune` acts on, so it
        # must be EARNED by a check that ANSWERED — the same rule the under-lock
        # re-check below applies one layer later, and this is the layer that
        # decides. Deliberately NOT `dirty`: nobody made any edits to go looking
        # for, and that conflation is exactly what the prune path stopped doing.
        # `review` is the honest verdict — reported, kept, a human's call.
        verdict="review"; reason="git status failed — cannot confirm the tree is clean; inspect by hand"
      elif [[ -n "$porcelain" ]]; then
        verdict="dirty"; reason="uncommitted changes — never removed by gc"
      elif $graph_present && printf '%s\n' "$known" | grep -qxF "$ticket"; then
        if printf '%s\n' "$merged_ids" | grep -qxF "$ticket"; then
          verdict="landed"; reason="delivery state says merged; tree clean"
        else
          # Known, clean, no remote — and nothing says it landed. The commits on
          # this branch may exist nowhere else, so name the remedy rather than the
          # missing ref: a push makes it `live`, and removing it is a human's call.
          st="$state_note"
          if $state_present; then
            st="$(printf '%s\n' "$state_rows" | awk -F'\t' -v t="$ticket" '$1 == t { print $2; exit }')"
            [[ -n "$st" ]] || st="not in delivery-state"
          fi
          verdict="review"
          reason="committed work not on origin — push or remove by hand (origin/${branch:-?} gone; delivery state: $st)"
        fi
      else
        # Foreign or abandoned: possibly the only copy of real commits. gc reports
        # it and stops — deciding this is a human's call, not a script's.
        verdict="review"
        reason="$($graph_present && echo "unknown to tickets.json" || echo "no tickets.json to check against"), origin/${branch:-?} gone"
      fi
      case "$verdict" in
        gone)   gone_count=$((gone_count + 1)) ;;
        landed) landed_count=$((landed_count + 1)) ;;
      esac
      rows+="$verdict"$'\t'"$ticket"$'\t'"${branch:-?}"$'\t'"$wt_path"$'\t'"$reason"$'\n'
    done < <(list_json | node -e '
      let raw = "";
      process.stdin.on("data", (d) => (raw += d)).on("end", () => {
        for (const w of JSON.parse(raw || "[]")) {
          process.stdout.write([w.ticket, w.path, w.branch || ""].join("\t") + "\n");
        }
      });
    ')

    if $as_json; then
      printf '%s' "$rows" | node -e '
        let raw = "";
        process.stdin.on("data", (d) => (raw += d)).on("end", () => {
          const items = raw.split("\n").filter(Boolean).map((l) => {
            const [verdict, ticket, branch, path, reason] = l.split("\t");
            return { verdict, ticket, branch: branch === "?" ? null : branch, path, reason };
          });
          process.stdout.write(JSON.stringify({
            root: process.argv[1],
            total: items.length,
            warn_at: Number(process.argv[2]),
            over_threshold: items.length > Number(process.argv[2]),
            pruned: process.argv[3] === "true",
            worktrees: items,
          }, null, 2) + "\n");
        });
      ' "$wt_base" "$warn_at" "$do_prune"
    else
      if (( total == 0 )); then
        echo "no pipeline worktrees under $wt_base"
      else
        printf '%s' "$rows" | sort | awk -F'\t' '{ printf "  %-7s %-12s %-34s %s\n", $1, $2, $3, $5 }'
        echo "  ── $total worktree(s); $((gone_count + landed_count)) removable ($landed_count landed, $gone_count gone)"
      fi
      if (( total > warn_at )); then
        echo "⚠ $total worktrees exceeds SHIPYARD_WORKTREE_WARN_AT=$warn_at — a large enough set makes the sandbox profile exceed the argv limit (E2BIG) and every sandboxed command starts failing. Run: ticket-worktree.sh gc --prune" >&2
      fi
    fi

    if ! $do_prune; then
      if (( gone_count + landed_count > 0 )); then
        echo "report only — re-run with --prune to remove the $((gone_count + landed_count)) safe one(s); 'dirty' and 'review' are never removed automatically" >&2
      fi
      exit 0
    fi

    removed=0; gone_removed=0; skipped=0; failed=0
    while IFS=$'\t' read -r verdict ticket branch wt_path reason; do
      [[ "$verdict" == "landed" || "$verdict" == "gone" ]] || continue
      if git_guard git-probe "$branch" "$ticket" "$wt_path"; then
        continue
      elif [[ "$?" != 3 ]]; then
        continue
      fi
      if ! observed="$(git_guard git-worktree '' "$ticket" "$wt_path")" || [[ "$observed" != "$branch" ]]; then
        skipped=$((skipped + 1))
        continue
      fi
      if [[ "$verdict" == "gone" && -e "$wt_path" ]]; then
        skipped=$((skipped + 1))
        continue
      fi
      if [[ -d "$wt_path" ]]; then
        skip_reason=""
        # `--untracked-files=no` for the same reason as the classification pass:
        # both layers must ask ONE question. A classification that reads
        # untracked scratch as clean and a re-check that reads it as dirty would
        # report every delivered worktree `landed` and then remove none of them.
        if porcelain="$(git -C "$wt_path" status --porcelain --untracked-files=no 2>/dev/null)"; then
          [[ -z "$porcelain" ]] \
            || skip_reason="became dirty after it was classified landed"
        else
          skip_reason="git status failed — cannot confirm the tree is clean"
        fi
        if [[ -n "$skip_reason" ]]; then
          skipped=$((skipped + 1))
          echo "skipped $ticket ($wt_path) — $skip_reason; inspect it by hand" >&2
          continue
        fi
      fi
      if ! git -C "$repo_root" worktree remove --force -- "$wt_path" >&2; then
        failed=$((failed + 1))
        echo "FAILED to remove $ticket ($wt_path)" >&2
        continue
      fi
      if [[ "$verdict" == gone ]]; then gone_removed=$((gone_removed + 1)); fi
      removed=$((removed + 1))
      echo "removed $ticket ($wt_path)" >&2
    done < <(printf '%s' "$rows")
    landed_removed=$((removed - gone_removed))
    kept=$((total - removed))
    skipped_note=""
    if (( skipped > 0 )); then
      skipped_note=" skipped $skipped landed worktree(s) that could not be re-proven clean under the lock (see the per-worktree reason above);"
    fi
    failed_note=""
    if (( failed > 0 )); then
      failed_note=" $failed landed worktree(s) could not be removed and are STILL PRESENT (see the per-worktree line above);"
    fi
    echo "gc: removed $removed ($landed_removed landed, $gone_removed stale registration(s)), kept $kept —${failed_note}${skipped_note} dirty/live/review are never removed automatically, inspect them by hand" >&2
    ;;
  *)
    echo "usage: ticket-worktree.sh <create|remove|path|root|list [--json]|gc [--prune] [--json]> ..." >&2
    exit 2
    ;;
esac
