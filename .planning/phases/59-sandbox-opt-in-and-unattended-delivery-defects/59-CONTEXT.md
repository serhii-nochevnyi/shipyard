# Phase 59: Sandbox opt-in and unattended delivery defects — Context

**Gathered:** 2026-12-26
**Status:** Ready for planning
**Source:** ADR Ingest Express Path (.planning/.adr-ingest/ADR-041-sandbox-opt-in-and-unattended-defects.ingest.md)
**Base:** `main` at `468adb688` (v1.4.0). Research line numbers are against it.

<domain>
## Phase boundary

A repository can opt in to the sandbox access its verification needs, failed verification output is kept, a large code
review is not refused after the model has run, and the printed epic pull request command
succeeds. Base merge repair is deferred to a follow-up. Work is limited
to the Shipyard plugin, its tests and its documentation. No default sandbox access widens.
</domain>

<decisions>
## Locked decisions

- **D-01** (ADR-041 R-1, REQ-257): Opt-in: a project grants a repository named cache reads, loopback TCP and unix sockets by an entry keyed `owner/repo`. The entry is read from the project root, is never inherited from `default` and is never given to read-only roles. When set it is part of the pinned allow-list digest, so access cannot widen between dispatch and verification; when unset it is omitted from normalized config and digests, and both sandboxes behave as before.
- **D-02** (ADR-041 R-2, REQ-258): Both layers: the grant applies to the Claude executor settings, the Codex permission profile and the host verification sandbox. Because the host verifier redirects `HOME`, a cache grant also sets the tool's cache environment, such as `COREPACK_HOME`, for wrapped commands as well as direct ones. This amends the no-widening rule of ADR-020 for opted-in repositories only.
- **D-03** (ADR-041 R-3, REQ-259): Limits: outbound network stays denied. A read entry must be a directory below a tool cache root: the home directory, `~/.cache` and other whole cache roots, and credential files or directories are refused. A Codex launch with a grant sets the network proxy feature and refuses to run when the effective sandbox allows outbound access.
- **D-04** (ADR-041 R-4, REQ-260): Sockets: unix sockets are granted only under the worktree and a temporary directory created for that run, which the host sets as `TMPDIR` for Codex and `CLAUDE_CODE_TMPDIR` for Claude, short enough for the socket path limit. The shared runtime temporary directory is not granted. On Linux a socket grant is refused with a reason; cache reads and loopback on Linux are accepted only with a CI fixture that proves them.
- **D-05** (ADR-041 R-5, REQ-261): Loopback reach: a loopback grant may reach other local services. The verification record names the grant in an optional field that is omitted without a grant, and the README says what is reachable.
- **D-06** (ADR-041 R-6, REQ-262): Output: a failed verification keeps stdout and stderr in private host files referenced by the recorded hashes, at most 1 MiB each, pruned after 14 days on the next write. Output never enters the record.
- **D-07** (ADR-041 R-7, REQ-263): Excerpt: redaction is extended to the secret shapes it misses today, and only then does the repair executor receive a redacted excerpt of at most 2 KiB, labelled as data. Kept output is never copied to a public surface.
- **D-08** (ADR-041 R-8, REQ-264): Large review: a plan body left out of a code review packet stays as path and digest, the reviewer is required to read the file, and the sealer accepts the omission only when the digest verifies. A packet still over the bound after omission is refused before launch on both runtimes.
- **D-09** (ADR-041 R-9, REQ-265): Decision ids: in architecture review an id written as code with no record is reported as unresolved. A plain reference to a missing record still refuses.
- **D-11** (ADR-041 R-11, REQ-267): Epic PR: the printed command to open an epic PR is one that succeeds for that phase. Its base check accepts a reported base commit that trails the remote tip of the base branch and refuses one outside the tip's history.
- **D-12** (ADR-041 R-12, REQ-268): Public name: the public review status and comment no longer name the operator. The stored extension record keeps it. This amends R-7 of ADR-035.
- **D-13** (ADR-041 R-13, REQ-269): Acceptance: before decomposition the operator's list is frozen outside this repository with at least one cache command for each of the four repositories and one socket or listen command for each repository where that cause was observed. Before release the operator runs the list on the real host from a dogfood install with the opt-in set.

## Planning mode

- `--tdd`, granularity `fine`, `--skip-ui`. Architecture level Minimal: an estimate of 10-12 tickets and 13-16 files.
  At most 15 tickets. A plan that no decision needs is out of scope.
- Add a dependency only when the child needs the parent's code or edits the same file.
- A change to packaged plugin files is mirrored under `plugins/shipyard/` by `make package-shipyard-codex`.
- The private acceptance list of D-13 lives outside this repository. Plans name no target repository, user or machine path.
</decisions>

<canonical_refs>
## Canonical references

- `.planning/architecture/ADR-041-sandbox-opt-in-and-unattended-defects.md`
- `.planning/investigations/INV-026-conveyor-defects-sandbox/RESEARCH.md` and `research/`
- `.planning/investigations/INV-026-conveyor-defects-sandbox/DECISIONS.md`, `RISKS.md`
- `CLAUDE.md`
</canonical_refs>

<deferred>
## Out of scope

- Default widening of sandbox access for any repository.
- Preflight of plan commands, a prepared toolchain environment and model-resolved merge conflicts.
- Launch variables reaching tests, the second Codex verification runner and the two open-repair rules.
- Flaky tests, release tooling, decomposition misses and other smaller long-run defects.
- Ownership refusals when opening an epic PR for a legacy phase.
- Phase size above 15 tickets.
- Base merge repair (former R-10: remote-tip base check, settling a claim when nothing was published, the leftover `AUTO_MERGE`), deferred to a follow-up.
</deferred>

## Planning resolutions

These settle the open questions of `59-RESEARCH.md` inside the locked decisions.

- **P-1 Sockets in the host verifier (question 1, D-04).** Probed on macOS: with the worktree write-denied, adding
  `file-write-create` and `file-write-unlink` limited to `(require-all (subpath <worktree>) (vnode-type SOCKET))` together
  with directory-limited `network-bind`, `network-inbound`, `network-outbound` unix-socket rules allows a socket and still
  refuses an ordinary file write. Use this; D-04 is not narrowed.
- **P-2 Historical replay (question 2, D-08).** The omitted file's digest is verified at seal and at current readback.
  Historical replay accepts the sealed digest reference.
- **P-3 Linux (question 3, D-04).** Warning reasons and README claim nothing for the Linux executor layer beyond what a CI
  fixture proves.
- **P-4 Acceptance list (question 4, D-13).** The list is frozen outside this repository. Its cache tools are corepack-managed
  `pnpm` and `npm`/`npx`; cover their cache environment in the closed table. No other tool is required by this phase.
- **P-5 Repository key.** Match the repository slug case-insensitively and refuse duplicate keys; a ticket without `repo`
  resolves its slug from the origin.
- **P-6 Linux launches (operator decision, D-04).** On Linux an executor layer (`claude` or `codex`) does not refuse the
  launch. It launches with its ordinary sandbox, is granted none of `cache_read`, loopback or unix sockets, and logs a
  warning naming the layer and the reason. A unix socket grant is refused as a grant on Linux for every layer, the
  verifier included, and the warning carries that reason; D-04's refusal is of the grant, not of the run. The verifier
  layer keeps `cache_read` and loopback where the CI fixture proves them.
