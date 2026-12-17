# Tracker projection and eligibility (read by `/shipyard:deliver`)

**Status sync runs only for tickets bound to a Jira issue.** A ticket is bound when
it carries a `delivery.jira` key: decomposition's Jira export creates the issue, or a
person links an existing one. With no bound ticket nothing is planned and nothing is
transitioned. `pipeline.jira.enabled: false` turns the projection off.

`jira_transitions` (`delivery_pipeline.jira_transitions`; `pipeline.*` is read too)
maps OUR status to THEIR target status NAME, for example
`pr-open:On Review, merged:Done`. Separate alternative names with `|`; the first
offered one is used. With no map configured, the shipped map applies:

| Our status | Target status names, in order of preference |
|---|---|
| `branched` | `In Progress` |
| `pr-open` | `On Review`, `In Review`, `Code Review`, `Review` |
| `merged` | `Done` |

A configured map replaces the shipped one entirely, so a status it leaves out is not
projected. `jira_todo_statuses` gates eligibility.

**Tracker eligibility is opt-in by status NAME.** `jira_todo_statuses`
(`delivery_pipeline.jira_todo_statuses`) is a comma-separated allowlist such as
`To Do, Backlog, Selected for Development` (tracker spelling and order kept). Empty
disables the gate; matching uses the status NAME only, with no `statusCategory`
fallback. When the gate is enabled, a person may bypass it only for one explicitly
named ticket after the observation has been recorded — canonical ticket id and Jira
key, observation preserved, reason stated:

```bash
# Canonical argv shape: tracker-record.cjs override <T> <KEY> --reason <REASON> --graph <GRAPH>
# The four values are data from the adapter; never interpolate them into shell source.
node ${CLAUDE_PLUGIN_ROOT}/scripts/tracker-record.cjs override "$ticket_id" "$jira_key" \
  --reason "$override_reason" --graph "$project_graph"
```

This is an exact-ticket escape hatch, not a scope setting: `whole phase N`,
`everything reachable` and `all ready` never invoke `override`. The
generation-bound record expires on the next delivery snapshot and must rest on a
complete status-plus-assignee observation from the same generation. A missing
tracker answer is retained as `unknown`, never fabricated into a To Do/unassigned
pair.

Each emitted item carries `{ticket, key, from, to, target_status, target_statuses, later_statuses, step_statuses, ts}`:
`to` is OUR status (`pending`, `branched`, `pr-open`, `merged`), `target_statuses` are
THEIR status NAMES off the map in order of preference (`target_status` is the
first), `step_statuses` are the status names of our earlier steps, in order, and `ts` is the driving `status_change`'s own timestamp. For EACH item:

1. Read the issue's current status (`getJiraIssue`, `fields.status.name` and
   `fields.status.statusCategory.key`).
   - **Already there.** The current name equals one of `target_statuses`, ignoring
     case. Record it without a transition and move on:

     ```bash
     node ${CLAUDE_PLUGIN_ROOT}/scripts/jira-project.cjs record --already <T> <KEY> \
       --to <the item's "to"> --status "<the current status name>"
     ```
   - **The tracker is ahead.** The current name is one of `later_statuses` (the
     targets of our later statuses), or the current category is `done` and the name
     is not a target. Never move an issue backwards or out of a finished status.
     Report it with `--unreachable` and `--current "<the current status name>"`
     (step 4).
2. Ask the connected tracker MCP for the issue's available transitions (e.g.
   `getTransitionsForJiraIssue`); no hand-rolled REST. **Match on the TARGET STATUS
   NAME, never on the transition's own name and never on a status category**: take
   the first of `target_statuses` that an offered transition lands on, ignoring
   case. Then transition **by that ID** (the only argument every MCP variant
   takes). **No offered transition lands on the target → walk there.** Take the LAST
   entry of `step_statuses` after the current status that an offered transition lands
   on (a current status outside the list is before its first entry), transition by its
   id, then read the issue and its transitions again. Repeat until the target is
   reached; every step moves forward, so there are at most as many steps as entries.
   Record only the final transition.
3. **Record it, with the id as the evidence** (use the `to` of the item actually
   performed; this alone advances the watermark and journals `jira_transition`; a
   report with no id is refused and an unrecorded transition is projected again):

   ```bash
   node ${CLAUDE_PLUGIN_ROOT}/scripts/jira-project.cjs record <T> <KEY> \
     --to <the performed item's "to"> --transition-id <id> --status "<the target status name>"
   ```
4. **Neither the target nor a later step is offered → report it, do not retry** (an ordinary outcome; `--to` is
   OUR status; the item is withheld until a NEWER `status_change` arrives):

   ```bash
   node ${CLAUDE_PLUGIN_ROOT}/scripts/jira-project.cjs record --unreachable <T> <KEY> \
     --to <the item's own "to"> --offered "<the transitions that WERE offered>"
   ```
5. Never pass a comment through the transition (it may be dropped silently while
   the transition reports success); comments, worklogs and the phase Epic issue
   are out of scope. No tracker MCP connected, or no item planned → skip with ONE
   line.

## Eligibility read (only when `jira_todo_statuses` is non-empty)

After scope selection and before any pending ticket can enter `execute`, read each
pending ticket exactly once through the connected Jira MCP (its issue-read
operation, e.g. `getJiraIssue`, with only the issue key and the identifiers its
schema requires; no changelog/worklog). Read `status.name` and `assignee` from the
top-level response or from `fields.status`/`fields.assignee`: a literal `null`
assignee is explicitly unassigned; a missing or unreadable one is `unknown`.

MCP values are data, never shell source: the adapter passes them as its own argv
entries or, if the only runner is a shell, as variables in quoted arguments — never
interpolated into a constructed command, never `eval`:

```bash
node ${CLAUDE_PLUGIN_ROOT}/scripts/tracker-record.cjs mark "$ticket_id" "$jira_key" \
  --status "$status_name" --assignee "$assignee_id" --graph "$project_graph"   # assignee_id "none" for a literal null
node ${CLAUDE_PLUGIN_ROOT}/scripts/tracker-record.cjs unknown "$ticket_id" "$jira_key" \
  --reason "$tracker_error" --graph "$project_graph"
```

`mark` records a successful observation; `unknown` records a failed or incomplete
call, keeping the tracker's error words. Read the cache after recording and
recompute the front before dispatching: a current-generation configured-status,
unassigned observation reaches `execute`; assigned, wrong-status, missing and
`unknown` observations park only that ticket with the tracker reason. If the
command names one exact ticket, the operator may then run `override` for it; a set
scope never does, and the front accepts an override only alongside a known
`eligible` or `ineligible` verdict. An unavailable Jira MCP is a per-ticket
`unknown`, not permission to proceed and not a reason to stop other tickets.

## Independent epic admission

Use the canonical graph and `SHIPYARD_EPIC_BINDING` from the active coordinator.
`deliver-dispatch.cjs epic-front --graph-dir "$GRAPH"` returns
`tracker_candidates` for the scoped front. For one selected ticket, request the
claim challenge from the coordinator before worktree preparation.

```sh
node "$SCRIPTS/deliver-dispatch.cjs" tracker-challenge "$TICKET" --graph-dir "$GRAPH" --stage claim
```

The host returns `{claim, stage, challenge, jira_key, expires_at, tracker_required}`.
Retain `claim` and the exact `challenge` for that stage. When `tracker_required`
is true, call Jira MCP `getJiraIssue` for `jira_key`, using the Jira connection's
required identifiers. Request the same issue fields as the eligibility read.
Pass that single JSON response to `epic-restart.cjs tracker-decode` on standard
input. The decoder uses the eligibility reader's status and assignee
normalizers. It accepts a status name with a literal null assignee or an
observed assignee identity. A failed, missing or malformed response yields an
`unknown` reason. Pass each value as its own argv entry.

```sh
node "$SCRIPTS/deliver-dispatch.cjs" record-tracker "$TICKET" --graph-dir "$GRAPH" --claim "$CLAIM" \
  --challenge "$CHALLENGE" --status "$STATUS_NAME" --assignee "$ASSIGNEE_ID"
node "$SCRIPTS/deliver-dispatch.cjs" record-tracker "$TICKET" --graph-dir "$GRAPH" --claim "$CLAIM" \
  --challenge "$CHALLENGE" --unknown "$TRACKER_ERROR"
```

Use the first form for decoded `status` and `assignee`. Use the second form for
`unknown`, including an unavailable MCP. The host returns `{claim, stage,
eligible, expires_at}`. An ineligible or unknown observation parks that candidate
for this coordinator round. Other candidates stay eligible for their own reads.

Use the same claim in each subsequent host operation. Issue a new Jira read for
both `setup` and `native` and record it against the challenge returned for that
stage. Wait for `eligible: true` before continuing past each configured gate.

```sh
node "$SCRIPTS/epic-restart.cjs" prepare --graph "$GRAPH" --phase "$PHASE" --ticket "$TICKET" \
  --runtime "$RUNTIME" --claim "$CLAIM"
node "$SCRIPTS/deliver-dispatch.cjs" tracker-challenge "$TICKET" --graph-dir "$GRAPH" --stage setup --claim "$CLAIM"
```

After recording the setup read, run the setup confirmation. Use the resulting
worktree. Immediately before launch, request the native challenge, perform the
third read and record it through the same command.

```sh
node "$SCRIPTS/deliver-dispatch.cjs" confirm-setup "$TICKET" --graph-dir "$GRAPH" --claim "$CLAIM"
node "$SCRIPTS/deliver-dispatch.cjs" tracker-challenge "$TICKET" --graph-dir "$GRAPH" --stage native --claim "$CLAIM"
node "$SCRIPTS/deliver-dispatch.cjs" launch --graph-dir "$GRAPH" --ticket "$TICKET" --role executor \
  --runtime "$RUNTIME" --claim "$CLAIM"
```

When `tracker_required` is false, the host confirms each challenge without a
Jira read or record command. For a relevant change, expiry or unverifiable
lineage, follow the bounded refresh result. Recompute the scoped front, reconcile
an outstanding claim, and request a fresh challenge when the host admits it.
Unrelated phase publications preserve a valid challenge. An already-recorded
challenge cannot accept a second response.
