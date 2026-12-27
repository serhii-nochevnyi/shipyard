# Sandbox evidence

Target repositories are given neutral labels. A: Node monorepo (MCP services). B: Node monorepo (web assistant). C: large JavaScript front end. S: Shipyard.

## Host verification records

Aggregated from the host-authenticated verification records of past runs. A failed result is not proof of a sandbox cause: it includes ordinary test failures, and the records keep only `stdout_sha256` and `stderr_sha256` (`plugins/delivery-pipeline/scripts/host-verification.cjs:278`).

| repo | results | failed | of them timed out |
|---|---|---|---|
| A | 3072 | 277 | 0 |
| B | 211 | 21 | 0 |
| C | 78 | 12 | 0 |
| S | 774 | 29 | 4 |

## Error texts found in executor transcripts

Each line is a text an executor reported; a text mention is not by itself a failed verification.

| cause | observed text (home directory written as `~`) | repos |
|---|---|---|
| tool cache unreadable | `EPERM: operation not permitted, open '~/.cache/node/corepack/lastKnownGood.json'` | A, B, C, other front ends |
| tool credential or cert unreadable | `ls: ~/.composer/auth.json: Operation not permitted`; loading a user CA file fails | other targets, C |
| loopback TCP listen blocked | `listen EPERM: operation not permitted 127.0.0.1` | B, other targets |
| unix socket or pipe blocked | `listen EPERM: operation not permitted /tmp/claude-<uid>/tsx-<uid>/<n>.pipe`; test binary `UnixListener::bind` refused | A, S, other targets |
| no network | `getaddrinfo ENOTFOUND registry.npmjs.org` | A, others |
| write outside the run directory | `EPERM: operation not permitted, mkdir '/var/folders/.../ssr'` (bundler and jest caches); `/tmp/xcrun_db-*` | A, other targets |
| `/dev/fd` use | `diff: /dev/fd/11: Operation not permitted` | A, S |
| operator state or main checkout read | `lstat '~/.local/state/shipyard/role-artifact-authority'`; `lstat '<main checkout>/.planning/graph/tickets.json'` | S, B |

Sandbox construction: `plugins/delivery-pipeline/scripts/command-runner.cjs:365-470` (`darwinProfile`, `HOME` and `TMPDIR` redirected to a per-run directory); package-manager preparation: `plugins/delivery-pipeline/scripts/verification-package-manager.cjs:30-70`.
