# Research

Four sealed lines: `research/system-state.md`, `research/alternatives.md`, `research/constraints.md`, `research/risks.md`. Base `468adb688`.

## Findings

- Two sandboxes are involved, the executor agent's and the host verifier's, with separate rules; a change to one does not meet the first Must.
- Confirmed run-stopping: sandbox access, review packet overflow, example decision ids, base merge on a stale base sha with a leftover claim, the epic PR hint, stale `AUTO_MERGE`.
- Confirmed, not run-stopping: output lost, silent admission, operator name published.
- Narrowed: the environment leak reaches agent shells only; the CI-hold remainder can at most wait silently.

## Orchestrator checks

- Graph validation: `validate-graph.cjs` exits 0 on the base once `delivery-state.json` is present. The earlier exit 1 came from missing delivery state, so D11 is not treated as a defect. The stale-graph-on-error behaviour remains as read.
- Existing opt-in: none of repositories A, B, C grants a path through `executor_sandbox`. A and B work around the sandbox with `profile: host` entries.
- Failure records by month (failed/total): A 10/946 then 267/1830; B 9/82 then 12/93; C 12/40; S 6/87 then 29/555. All Claude runtime. Records do not tell sandbox failures from test failures.
- Host verifier probe on macOS with `sandbox-exec`: today TCP listen and unix-socket bind are denied; rules limited to `localhost` allow listen and connect while outbound stays denied; unix sockets work when bind, inbound and outbound are limited to one directory. Connecting to other local services cannot be separated from connecting to the test's own server.
- Not checked: Claude and Codex executor settings, the Linux `bwrap` loopback.

## Runtime spike on macOS (Claude Code 2.1.358, codex-cli 0.180.0)

One probe: read a marker file in the home cache, TCP listen and connect on loopback, unix socket in the working directory and in `TMPDIR`, outbound connect.

| sandbox and settings | cache read | loopback | socket cwd | socket TMPDIR | outbound |
|---|---|---|---|---|---|
| Claude, conveyor-like baseline | denied | denied | denied | denied | denied |
| Claude, `filesystem.allowRead` + `network.allowLocalBinding` | ok | ok | denied | denied | denied |
| Claude, plus `network.allowUnixSockets: [worktree]` | ok | ok | ok | denied (directory not listed) | denied |
| Codex, `:workspace` baseline | ok | denied | denied | denied | denied |
| Codex, profile network `enabled` + `allow_local_binding`, no proxy feature | ok | ok | ok | ok | **allowed** |
| Codex, same plus `features.network_proxy=true` and `unix_sockets: {worktree}` | ok | ok | ok | denied (directory not listed) | denied |

Consequences: the opt-in is expressible in both runtimes. In Codex it is safe only with the network proxy feature on; without it the same profile opens outbound network, so the host must verify the effective result and refuse otherwise. The run temporary directory must be listed for sockets. Linux was not probed; Claude documents that `allowLocalBinding` and `allowUnixSockets` have no effect there and that sockets need `allowAllUnixSockets`.

Second probe: with a per-run temporary directory (`CLAUDE_CODE_TMPDIR` for Claude, `TMPDIR` for Codex) a nested unix socket works in both; the shared Claude temporary directory stays denied. Loopback HTTP works with the proxy variables set. An outbound HTTP request through the sandbox proxy is refused (407 in Claude, unauthenticated request; 403 in Codex), and `codex exec` gives the same result as `codex sandbox`.
