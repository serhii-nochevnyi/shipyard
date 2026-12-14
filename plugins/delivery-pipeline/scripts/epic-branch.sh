#!/usr/bin/env bash
set -euo pipefail

# Deterministic lifecycle for a phase's epic integration branch (epic-stacked
# delivery). Root tickets PR into the epic; dependent tickets cascade into their
# parent branch; the epic itself gets ONE PR into the repo default branch.
#
#   epic-branch.sh ensure   <epic-branch> [base-ref]   create off base + push if absent; prints branch
#   epic-branch.sh refresh  <epic-branch> [base-ref]   merge origin/<base> into the epic, push, move the local refs
#   epic-branch.sh pr       <epic-branch> [base-ref]   open the draft epic->base PR once the epic has commits
#   epic-branch.sh status   <epic-branch> [base-ref]   print JSON {branch, base, remote, ahead, pr, pr_state}
#   epic-branch.sh retarget <pr-number> <new-base>     repoint an open (cascade) PR onto a new base
#
# base-ref defaults to the repo default branch (origin/HEAD → main|master).
# stdout is the API — human chatter from git/gh is redirected to stderr.

cmd="${1:-}"

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "not inside a git repository" >&2; exit 1; }
scripts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
reachability_script="$scripts_dir/run-reachability.cjs"
pr_hygiene_cjs="$scripts_dir/pr-hygiene.cjs"

default_branch() {
  # GSD's git.base_branch is the project's integration branch (it is what
  # /gsd-ship targets), so it OUTRANKS the repo default: a project that
  # integrates into `develop` must not have its epics cut from main.
  local d
  d="$(node -e '
    const fs=require("fs"),path=require("path");
    const p=path.join(process.argv[1],".planning","config.json");
    try{const c=JSON.parse(fs.readFileSync(p,"utf8"));const b=c&&c.git&&c.git.base_branch;
      if(typeof b==="string"&&b)process.stdout.write(b);}catch{}
  ' "$repo_root" 2>/dev/null)" || true
  # then origin/HEAD symref, else gh, else main
  if [[ -z "$d" ]]; then
    d="$(git -C "$repo_root" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||')" || true
  fi
  if [[ -z "$d" ]]; then
    d="$(gh repo view --json defaultBranchRef --jq '.defaultBranchRef.name' 2>/dev/null)" || true
  fi
  echo "${d:-main}"
}

guard_script="$scripts_dir/lock.cjs"
git_guard() { node "$guard_script" "$1" "$repo_root" "$$" "${@:2}"; }

case "$cmd" in
  ensure|refresh)
    if [[ -z "${SHIPYARD_GIT_GUARD_KEY:-}" ]]; then
      exec node "$guard_script" git-run "$repo_root" epic-branch "$@"
    fi
    git_guard git-enter
    git() { command git -c maintenance.auto=false -c gc.auto=0 "$@"; }
    trap 'exit 130' INT
    trap 'exit 143' TERM
    ;;
esac

refresh_tmp_parent=""
pr_body_tmp=""
cleanup() {
  local st=$?
  set +e
  if [[ -n "$refresh_tmp_parent" ]]; then
    if [[ -e "$refresh_tmp_parent/epic-refresh/.git" ]]; then
      git -C "$repo_root" worktree remove --force -- "$refresh_tmp_parent/epic-refresh" >&2
    fi
    rmdir "$refresh_tmp_parent" 2>/dev/null
  fi
  [[ -n "$pr_body_tmp" ]] && rm -f "$pr_body_tmp"
  return "$st"
}
trap cleanup EXIT

validate_epic_targets() {
  [[ "$epic" != "$base" ]] || { echo "epic and integration branches must be distinct" >&2; return 2; }
  git_guard git-branch "$base"
  git_guard git-target "$epic"
}

ahead_by() { # commits on <epic> not yet in <base>, from the remote's view
  local epic="$1" base="$2"
  gh api "repos/{owner}/{repo}/compare/${base}...${epic}" --jq '.ahead_by' 2>/dev/null || echo 0
}

# The record of which local refs actually moved. `refs_moved` is on stdout for a
# caller and each move is named on stderr for a human, because a ref that moved
# under someone's feet with nothing said is how this whole class stays invisible.
moved_json=""
append_moved() { # <branch> <from-sha|""> <to-sha>
  local from='null'
  [[ -n "$2" ]] && from="\"$2\""
  [[ -n "$moved_json" ]] && moved_json+=","
  moved_json+="$(printf '{"ref":"%s","from":%s,"to":"%s"}' "$1" "$from" "$3")"
}

# Fast-forward a LOCAL branch onto <sha>. This is the half that was broken four
# times in one session: a refresh performed from a detached worktree updates
# origin and leaves the local base and epic exactly where they were, and the next
# `ticket-worktree.sh create` then cuts from the old tip while reporting success.
# Only ever a FAST-FORWARD — a local ref that is not an ancestor of the target
# carries commits origin does not have, and this script has no standing to
# discard them. Every refusal is reported and none is fatal: a refresh that
# pushed correctly must not exit non-zero because one local ref could not follow.
collect_ref_move() { # <branch> <target-sha>
  local branch="$1" target="$2" cur wt
  git_guard git-target "$branch" || return 0
  cur="$(git -C "$repo_root" rev-parse --verify --quiet "refs/heads/$branch^{commit}" 2>/dev/null || true)"
  if [[ -z "$cur" ]]; then
    git -C "$repo_root" branch --no-track "$branch" "$target" 1>&2 || {
      echo "could not create the local ref $branch at ${target:0:7}" >&2; return 0; }
    git -C "$repo_root" branch --set-upstream-to="refs/remotes/origin/$branch" -- "$branch" 1>&2 2>/dev/null || true
    echo "local ref $branch created at ${target:0:7}" >&2
    append_moved "$branch" "" "$target"
    return 0
  fi
  [[ "$cur" != "$target" ]] || return 0
  if ! git -C "$repo_root" merge-base --is-ancestor "$cur" "$target"; then
    echo "local $branch (${cur:0:7}) is not an ancestor of ${target:0:7} — leaving it alone; it carries commits origin does not have" >&2
    return 0
  fi
  if ! wt="$(git_guard git-checkout "$branch")"; then
    echo "could not verify the checkout holding $branch; leaving the local ref in place" >&2
    return 0
  fi
  if [[ -n "$wt" ]]; then
    if ! git -C "$wt" merge --ff-only --no-autostash "$target" 1>&2; then
      echo "local $branch is checked out at $wt and could not be fast-forwarded — run: git -C $wt merge --ff-only ${target:0:7}" >&2
      return 0
    fi
  elif ! git -C "$repo_root" update-ref "refs/heads/$branch" "$target" "$cur"; then
    echo "could not fast-forward the local ref $branch (${cur:0:7} → ${target:0:7})" >&2
    return 0
  fi
  echo "local ref $branch moved ${cur:0:7} → ${target:0:7}" >&2
  append_moved "$branch" "$cur" "$target"
}

# stdout for `refresh`. Full forty-character shas, the same rule the gate trailer
# follows: `epic_before` is the BACKOUT TARGET for a refresh that should not have
# happened, and a reader cannot lengthen an abbreviation.
emit_refresh_json() { # <merged> <pushed> [conflicts-json]
  local before='null' after='null' integration='null'
  if [[ -n "$epic_sha" ]]; then before="\"$epic_sha\""; after="$before"; fi
  if [[ -n "${new_sha:-}" ]]; then after="\"$new_sha\""; fi
  if [[ -n "${base_sha:-}" ]]; then integration="\"$base_sha\""; fi
  printf '{"branch":"%s","base":"%s","integration_oid":%s,"behind_by":%s,"merged":%s,"pushed":%s,"epic_before":%s,"epic_after":%s,"conflicts":%s,"refs_moved":[%s]}\n' \
    "$epic" "$base" "$integration" "$behind" "$1" "$2" "$before" "$after" "${3:-[]}" "$moved_json"
}

case "$cmd" in
  ensure)
    epic="${2:-}"; base="${3:-$(default_branch)}"
    [[ -n "$epic" ]] || { echo "usage: epic-branch.sh ensure <epic-branch> [base-ref]" >&2; exit 2; }
    validate_epic_targets
    # `ensure` guarantees BOTH refs: the remote epic and a LOCAL branch tracking
    # it. Ticket worktrees are cut off this name, and a bare branch name that
    # exists only on the remote does not resolve through `git rev-parse` — so
    # short-circuiting on the remote ref alone broke every later
    # `ticket-worktree.sh create <T> <branch> <epic>` with "base ref not found".
    if epic_sha="$(git_guard git-fetch "$epic")"; then
      if ! git -C "$repo_root" show-ref --verify --quiet "refs/heads/$epic"; then
        git -C "$repo_root" branch --track -- "$epic" "refs/remotes/origin/$epic" 1>&2 || {
          echo "could not create a local branch for existing origin/$epic" >&2; exit 1; }
      fi
      echo "$epic"; exit 0
    elif [[ "$?" != 3 ]]; then
      exit 75
    fi
    base_sha="$(git_guard git-fetch "$base")"
    # create the ref without disturbing the current checkout, then publish it.
    # A pre-existing LOCAL branch of the same name is reused, but only after we
    # confirm it descends from the base — silently pushing an unrelated local
    # branch as the phase epic would poison the whole integration.
    if git -C "$repo_root" show-ref --verify --quiet "refs/heads/$epic"; then
      git -C "$repo_root" merge-base --is-ancestor "$base_sha" "refs/heads/$epic" || {
        echo "local branch $epic exists but does not contain origin/$base — refusing to publish it as the phase epic; delete or rename it first" >&2
        exit 1; }
      echo "reusing existing local branch $epic" >&2
    else
      git -C "$repo_root" branch --no-track -- "$epic" "$base_sha" 1>&2
    fi
    if proof_json="$(node "$reachability_script" prove --repo "$repo_root" --base "$base" --branch "$epic" --json 2>/dev/null)"; then
      echo "reachability proven for $epic from origin/$base" >&2
    else
      proof_status=$?
      printf '%s\n' "$proof_json" >&2
      exit "$proof_status"
    fi
    new_sha="$(git -C "$repo_root" rev-parse --verify "refs/heads/$epic^{commit}")"
    git_guard git-push "$epic" "$new_sha" ""
    git -C "$repo_root" branch --set-upstream-to="refs/remotes/origin/$epic" -- "$epic" >&2
    echo "$epic"
    ;;
  refresh)
    # An epic learns what landed under it, with a verb of its own. Before this
    # existed nothing in delivery ever merged the base INTO an epic: two epics
    # were measured 27 then 31 commits behind the base, each containing zero
    # occurrences of the predicates their next tickets were written against,
    # while `ticket-worktree.sh create` reported success four separate times.
    #
    # It never resolves a conflict, in either direction. A conflict here is a
    # decision about somebody's work and this script has no standing to make it:
    # it names the paths and refuses, leaving the epic exactly as it found it.
    epic="${2:-}"; base="${3:-$(default_branch)}"
    [[ -n "$epic" ]] || { echo "usage: epic-branch.sh refresh <epic-branch> [base-ref]" >&2; exit 2; }
    validate_epic_targets
    git_guard git-target "$base"
    if epic_sha="$(git_guard git-fetch "$epic")"; then
      base_sha="$(git_guard git-fetch "$base")"
    elif [[ "$?" != 3 ]]; then
      exit 75
    else
      # ROUTINE, and it fires on most cold starts: Step 0 refreshes every epic the
      # GRAPH knows, which includes every phase that has not started yet (Step 3.0
      # creates that branch later, with `ensure`) and every phase that shipped and
      # had its epic reaped. There is genuinely nothing to refresh, so this exits
      # 0 — a per-epic non-zero on every run is how a reader learns to ignore exit
      # codes. And it deliberately does NOT name `ensure` as the remedy: an agent
      # obeying that line would recreate a dead epic branch off the base and push
      # it for a phase that shipped weeks ago.
      echo "nothing to refresh: origin/$epic does not exist (the phase has not started, or it shipped and the branch was reaped)" >&2
      epic_sha=""; behind=0
      emit_refresh_json false false
      exit 0
    fi
    # Measured on ORIGIN's edition of both, never on the local names: after the
    # sentinel squash-merges through the GitHub API the local refs do not move,
    # so a local measurement is a snapshot of whenever this checkout last looked.
    behind="$(git -C "$repo_root" rev-list --count "$epic_sha..$base_sha")"

    if [[ "$behind" -eq 0 ]]; then
      # Nothing landed on the base that the epic does not already have, so there
      # is nothing to merge and NOTHING TO PUSH. The LOCAL refs are a separate
      # question and are still fast-forwarded, because this is the other state
      # measured on this very repo: origin/epic two commits ahead after the guard
      # merged two ticket PRs through the API, `behind` 0 because the base itself
      # never moved, and the local epic still sitting at the pre-merge tip with
      # nothing in delivery moving it. A refresh that returned here would do
      # nothing at all for exactly that case.
      collect_ref_move "$epic" "$epic_sha"
      collect_ref_move "$base" "$base_sha"
      echo "already up to date: $epic already contains origin/$base — nothing merged, nothing pushed" >&2
      emit_refresh_json false false
      exit 0
    fi

    # Merge in a DETACHED worktree of its own. The epic is usually checked out
    # nowhere; the main checkout is somebody's working tree and must not be
    # touched; an executor's worktree is not a candidate either (base-merge.cjs
    # refuses on the two untracked files every executor worktree has by design).
    # The trade is that nothing about a detached merge moves the local refs,
    # which is why collect_ref_move below is not optional.
    refresh_tmp_parent="$(mktemp -d)"
    wt="$refresh_tmp_parent/epic-refresh"
    git -C "$repo_root" worktree add --detach "$wt" "$epic_sha" 1>&2
    if ! git -C "$wt" merge --no-edit --no-autostash -m "Merge origin/$base into $epic" "$base_sha" 1>&2; then
      conflicts="$(git -C "$wt" diff --name-only --diff-filter=U 2>/dev/null || true)"
      git -C "$wt" merge --abort >/dev/null 2>&1 || true
      if [[ -z "$conflicts" ]]; then
        # A merge can fail with NO conflicted path — a `merge.ff = only` in the
        # user's gitconfig is the ordinary way. Printing "conflicts in:" over an
        # empty list would describe a conflict that does not exist and send the
        # reader looking for it; git's own message on stderr above is the answer.
        echo "refusing to refresh $epic: merging origin/$base ($behind commit(s)) FAILED with no conflicted path — git's own message is above; $epic is unchanged at ${epic_sha:0:7}" >&2
      else
        echo "refusing to refresh $epic: merging origin/$base ($behind commit(s)) conflicts in:" >&2
        printf '%s\n' "$conflicts" | sed 's/^/  /' >&2
        echo "resolve it by hand on a checkout of $epic — a conflict here is a decision about somebody's work; $epic is unchanged at ${epic_sha:0:7}" >&2
      fi
      # Quoted through node: a path with a space or a quote in it must not turn
      # the machine-readable half into something that no longer parses.
      conflicts_json="$(printf '%s' "$conflicts" | node -e '
        let s = "";
        process.stdin.on("data", (d) => (s += d)).on("end", () => {
          process.stdout.write(JSON.stringify(s.split("\n").filter(Boolean)));
        });')"
      emit_refresh_json false false "$conflicts_json"
      exit 1
    fi
    new_sha="$(git -C "$wt" rev-parse HEAD)"
    git -C "$wt" merge-base --is-ancestor "$base_sha" "$new_sha" || {
      echo "refreshed epic does not contain the pinned integration tip" >&2
      exit 1
    }
    git_guard git-push "$epic" "$new_sha" "$epic_sha" || {
      echo "push to origin/$epic was rejected — it moved while this refresh was running; re-run refresh" >&2
      exit 1; }
    collect_ref_move "$epic" "$new_sha"
    collect_ref_move "$base" "$base_sha"
    echo "refreshed $epic: merged origin/$base ($behind commit(s)), pushed ${epic_sha:0:7} → ${new_sha:0:7}" >&2
    emit_refresh_json true true
    ;;
  pr)
    epic="${2:-}"; base="${3:-$(default_branch)}"
    [[ -n "$epic" ]] || { echo "usage: epic-branch.sh pr <epic-branch> [base-ref]" >&2; exit 2; }
    existing="$(gh pr list --state open --head "$epic" --base "$base" --json number --jq '.[0].number' 2>/dev/null || true)"
    if [[ -n "$existing" && "$existing" != "null" ]]; then echo "$existing"; exit 0; fi
    if [[ "$(ahead_by "$epic" "$base")" -eq 0 ]]; then
      echo "no-diff-yet: epic $epic has no commits ahead of $base — open the epic PR after the first ticket lands" >&2
      exit 0
    fi
    if [[ "$epic" == epic/* ]]; then
      pr_title="epic: ${epic#epic/} integration"
      pr_body="$(printf 'Integration branch for the %s epic.\n\nAll ticket PRs in this phase stack into this branch; this PR merges the whole phase into %s once every ticket is green and integrated.\n\nEpic: %s' "${epic#epic/}" "$base" "$epic")"
    else
      # @contract: the subject and summary come from the graph epic record, never parsed from the branch string.
      epic_meta="$(node -e '
        const fs = require("fs"), path = require("path");
        const root = process.argv[1], branch = process.argv[2];
        let subject = "", jira = "", body = "- (no ticket titles recorded yet)";
        try {
          const g = JSON.parse(fs.readFileSync(path.join(root, ".planning", "graph", "tickets.json"), "utf8"));
          const phase = Object.keys(g.epics || {}).find((ph) => g.epics[ph] && g.epics[ph].branch === branch);
          if (phase) {
            const e = g.epics[phase];
            subject = String(e.phaseDir || "").replace(/^\d+-?/, "").replace(/-/g, " ").toLowerCase();
            jira = e.jira || "";
            const titles = Object.values(g.tickets || {}).filter((t) => t.epic === branch).map((t) => t.title);
            if (titles.length) body = titles.map((t) => `- ${t}`).join("\n");
          }
        } catch {}
        process.stdout.write(JSON.stringify({ subject, jira, body }));
      ' "$repo_root" "$epic" 2>/dev/null)" || epic_meta='{}'
      subject="$(node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{let v="";try{v=JSON.parse(s).subject||""}catch{}process.stdout.write(v)})' <<<"$epic_meta")"
      [[ -n "$subject" ]] || subject="$(printf '%s' "${epic#*/}" | tr '-' ' ')"
      phase_jira="$(node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{let v="";try{v=JSON.parse(s).jira||""}catch{}process.stdout.write(v)})' <<<"$epic_meta")"
      pr_body="$(node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{let v="";try{v=JSON.parse(s).body||""}catch{}process.stdout.write(v)})' <<<"$epic_meta")"
      jira_args=()
      [[ -n "$phase_jira" ]] && jira_args=(--jira "$phase_jira")
      if ! pr_title="$(node "$pr_hygiene_cjs" format --project-root "$repo_root" --type feat "${jira_args[@]+"${jira_args[@]}"}" --subject "$subject")"; then
        echo "epic-branch.sh pr: refusing — pr-hygiene.cjs format failed for epic $epic (see above)" >&2
        exit 1
      fi
    fi
    pr_body_tmp="$(mktemp)"
    printf '%s' "$pr_body" > "$pr_body_tmp"
    if ! node "$pr_hygiene_cjs" check --project-root "$repo_root" --base "$base" --head "$epic" \
        --title "$pr_title" --body-file "$pr_body_tmp" "${jira_args[@]+"${jira_args[@]}"}" 1>&2; then
      echo "epic-branch.sh pr: refusing — pr-hygiene.cjs check reported violations for epic $epic (see above)" >&2
      exit 1
    fi
    gh pr create --base "$base" --head "$epic" --draft \
      --title "$pr_title" --body-file "$pr_body_tmp" 1>&2
    gh pr list --state open --head "$epic" --base "$base" --json number --jq '.[0].number'
    ;;
  status)
    epic="${2:-}"; base="${3:-$(default_branch)}"
    [[ -n "$epic" ]] || { echo "usage: epic-branch.sh status <epic-branch> [base-ref]" >&2; exit 2; }
    remote=false
    git -C "$repo_root" show-ref --verify --quiet "refs/remotes/origin/$epic" && remote=true || true
    pr="$(gh pr list --state all --head "$epic" --base "$base" --json number,state --jq '.[0]' 2>/dev/null || echo '')"
    prnum=null; prstate=null
    if [[ -n "$pr" && "$pr" != "null" ]]; then
      prnum="$(echo "$pr" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).number)}catch{console.log("null")}})')"
      prstate="\"$(echo "$pr" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).state)}catch{console.log("")}})')\""
    fi
    ahead=0; [[ "$remote" == true ]] && ahead="$(ahead_by "$epic" "$base")"
    printf '{"branch":"%s","base":"%s","remote":%s,"ahead":%s,"pr":%s,"pr_state":%s}\n' \
      "$epic" "$base" "$remote" "$ahead" "$prnum" "$prstate"
    ;;
  retarget)
    pr="${2:-}"; newbase="${3:-}"
    [[ -n "$pr" && -n "$newbase" ]] || { echo "usage: epic-branch.sh retarget <pr-number> <new-base>" >&2; exit 2; }
    gh pr edit "$pr" --base "$newbase" 1>&2
    echo "retargeted PR #$pr onto $newbase"
    ;;
  *)
    echo "usage: epic-branch.sh <ensure|refresh|pr|status|retarget> ..." >&2
    exit 2
    ;;
esac
