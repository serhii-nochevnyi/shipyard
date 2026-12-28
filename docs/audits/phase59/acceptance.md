# Phase 59 acceptance run

Status: **run, with open failures**. Three cache entries fail under host verification, one listen entry fails in the executor, and the Codex executor was not run.

The run checks, on a real host from a dogfood install, that the commands on the operator's frozen list work under the per-repository sandbox grant (ADR-041, R-13).

Repositories are named A to D. The command list stays outside this repository. No repository name, user name or machine path belongs in this file.

## Build

Both dogfood builds were installed from one clean checkout.

- Package version: `1.4.0+codex.4d7d7cecadfaa36e`
- Package digest: `827a2b32bc5d5a47603ce2137c5e0691cb251185b72c0f0a972d63d8a565b912`

| Runtime | Install kind | Version | Source sha | Dirty |
|---------|--------------|---------|------------|-------|
| Claude | dogfood | 1.4.0 | `485d99933fe2e45eac32eea6f4703466b597aedf` | false |
| Codex | dogfood | 1.4.0 | `485d99933fe2e45eac32eea6f4703466b597aedf` | false |

## Freeze

- The list was frozen on 2026-12-26, before decomposition.
- It was amended on 2026-12-27, after decomposition.
- The listen entry added for repository B was not frozen before decomposition. As of 2026-12-27 it had not been run in its narrowed form.
- Repository D has no tool-cache command because none was observed. This is an accepted deviation from R-13.

These statements come from the operator approvals given on 2026-12-27. Under the same approvals a delegated agent performs the run, sets the opt-in and installs the dogfood build on the operator's behalf. Where the procedure asks who ran or confirmed, name the delegated agent.

## Procedure

1. Check out the release candidate commit with a clean tree. Use a macOS host: on Linux the executors receive no part of a grant.
2. Run `make package-shipyard-codex`, then `git status --porcelain`. It must print nothing, which shows that `plugins/shipyard/package-build.json` matches the source. Copy its `version` and `digest` into Build. If anything is printed, record it under Open failures and stop.
3. Install the dogfood build for each runtime from the same checkout.

   | Runtime | Install | Start the runtime with | Provenance record |
   |---------|---------|------------------------|-------------------|
   | Claude | `make install-shipyard-dogfood-claude DOGFOOD_ROOT=<claude-root>` | `claude --plugin-dir <claude-root>` | `<claude-root>/.shipyard-provenance.json` |
   | Codex | `make install-shipyard-dogfood-codex DOGFOOD_ROOT=<codex-root>` | `CODEX_HOME=<codex-root> codex` | `<codex-root>/agents/.shipyard-provenance.json` |

   Copy `install_kind`, `version`, `source_sha` and `dirty` into Build. Do not copy `source_root`, which is a machine path. `install_kind` must be `dogfood`, `dirty` must be `false` and `source_sha` must be the commit from step 1.
4. Set the opt-in in `.planning/config.json` of each project root, as the [README](../../../README.md#per-repository-sandbox-grants) describes. Set only the fields that the repository's entries need.

   ```json
   {
     "delivery_pipeline": {
       "sandbox_grants": {
         "<owner>/<repo-a>": {
           "cache_read": ["<cache-directory>"],
           "loopback": true,
           "unix_sockets": true
         }
       }
     }
   }
   ```

   There is no default entry, so each repository needs its own key. Set the grant before dispatch: changing it afterwards refuses the run at the next check.
5. For each runtime, run every entry of the frozen list through an executor and through host verification on the real host.
6. Add one results row per entry and runtime. Each outcome is `pass`, `fail` or `not run`. Give the reason for a refusal or failure in the note, with placeholders for slugs and paths.
7. Record a failing entry as failing and list it under Open failures. Do not fix code or widen a grant as part of this run.
8. Name who ran the list and who confirmed that the rows match it. Before merge, check that no repository name, user name or machine path appears.

## How this run differed from the procedure

- The grant was passed to the grant resolver of the installed build. No target repository configuration was changed, so step 4 was not exercised through `.planning/config.json`.
- The Claude executor was started through the runtime launcher of the installed build, not through a ticket dispatch. Host verification used the verifier of the installed build.
- Each entry ran in a detached worktree with dependencies installed beforehand. Repository C used the commit of an existing checkout and a copy of its installed dependencies, because its package registry refused a new download.
- Every entry was also run without the grant. An entry that passes without it shows nothing about the grant.
- Grant fields used: A, a package-manager cache read and Unix sockets; B, a package-manager cache read and loopback; C, a package-manager cache read; D, loopback and Unix sockets.

## Results

Required coverage:

- a cache entry for each of repositories A, B and C;
- a socket or listen entry for each repository where that cause was observed, including the added listen entry of repository B.

Cause class is `cache`, `loopback` or `socket`.

- Performed by: the delegated agent, on 2026-12-28
- Rows confirmed by: the delegated agent

Outcomes read "with grant (without grant)".

| Entry | Repository | Cause class | Host system | Runtime | Executor outcome | Verifier outcome | Note |
|-------|------------|-------------|-------------|---------|------------------|------------------|------|
| 1 | A | cache | macOS | Claude | pass (fail) | fail (fail) | Verifier denies a write below a nested package directory of the worktree. |
| 1 | A | cache | macOS | Codex | not run | fail (fail) | Same denied write. |
| 2 | A | socket | macOS | Claude | pass (pass) | pass (pass) | Passes without the grant. |
| 2 | A | socket | macOS | Codex | not run | pass (pass) | Passes without the grant. |
| 3 | B | cache | macOS | Claude | pass (fail) | fail (fail) | The tests create a temporary directory inside the worktree; the verifier denies it. |
| 3 | B | cache | macOS | Codex | not run | fail (fail) | Same denied write. |
| 4 | B | loopback | macOS | Claude | pass (fail) | pass (fail) | Without the grant the listen is refused. |
| 4 | B | loopback | macOS | Codex | not run | pass (fail) | Without the grant the listen is refused. |
| 5 | C | cache | macOS | Claude | pass (pass) | fail (fail) | The test runner writes its cache inside the worktree; the verifier denies it. |
| 5 | C | cache | macOS | Codex | not run | fail (fail) | Same denied write. |
| 6 | D | loopback | macOS | Claude | fail (fail) | pass (fail) | In the executor a test reads the real host state directory, which the sandbox denies. |
| 6 | D | loopback | macOS | Codex | not run | pass (fail) | Executor not run. |

## Rerun after T-59-15

T-59-15 added the store of raw verification output to the paths the Claude executor cannot read or write. The Claude executor entries were run again, with the grant only, from a Claude dogfood install of `61bdec5b5d57bfd0dc1ee843c9876218a71f1412` (`dirty`: false), by the delegated agent on 2026-12-28.

| Entry | 1 | 2 | 3 | 4 | 5 | 6 |
|-------|---|---|---|---|---|---|
| Executor outcome with grant | pass | pass | pass | pass | pass | fail |

The outcomes equal the rows above. Runs without the grant, host verification and the Codex rows were not repeated: they keep the outcomes of `485d99933fe2e45eac32eea6f4703466b597aedf`.

## Open failures

- Entries 1, 3 and 5 fail under host verification on both runtimes, with and without the grant. The verifier sandbox allows no write inside the worktree apart from one tool directory at its root. The grant does not address this, so the cache entries of repositories A, B and C do not pass host verification.
- Entry 6 fails in the Claude executor, with and without the grant, because a test reaches outside its temporary directories.
- The Codex executor was not run for any entry: the dogfood Codex home had no sign-in.
