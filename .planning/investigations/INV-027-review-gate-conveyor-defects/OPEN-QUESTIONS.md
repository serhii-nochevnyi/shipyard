# Open questions

- [ ] Is a writable worktree (or part of it) for the host verifier an allowed change, given "no default widening" and ADR-020, or must it be a per-repository grant? — owner: operator
- [ ] What is a "source story" (repository requirement, PRD, tracker issue), who reads it, and what happens when it is unreachable? — owner: operator
- [ ] Which criteria may block: only those a static diff review can judge, or also command and live-host criteria, and who then supplies the evidence? — owner: operator
- [ ] May `not met` block without a citable file and line (amends ADR-032)? — owner: operator
- [ ] Where does the `not verifiable` live-check list go, who reads it in an unattended run, and does it ever block? — owner: operator
- [ ] What is the operator exit from a wrong or impossible `not met`, and is a missing verdict an `incomplete` review or a refused answer with its own retry? — owner: operator
- [ ] Does the criterion gate apply to delivery without an epic review (`direct-to-main`) and to `code_review: report`? — owner: operator
- [ ] Does the gate apply only to plans made after the release, or also to open epics, and may both releases reset sealed review verdicts? — owner: operator
- [ ] Which inherited variable or process did the verifier-env criterion observe, given that only `PATH`, `LANG` and `LC_ALL` pass? — owner: operator
- [ ] Linux socket grant: amend ADR-041 to "omitted with a warning", or make the code refuse? — owner: operator
- [ ] Cloud-managed Codex policy: is it visible to the outbound check, and if it cannot be detected, is refusing every Codex grant accepted? — owner: maintainer spike, then operator
- [ ] Who runs the acceptance list with a signed-in Codex home before each release? — owner: operator
- [ ] May cache writes persist between the commands of one plan? — owner: maintainer
- [ ] Does any host step read config or evidence from the worktree after verification, and can a replaced `.git` pointer run code on the host under a writable profile? — owner: maintainer spike during planning
- [ ] Did the observed `LEASE_EXPIRED` follow a verification longer than the lease, and which input unchecked finished requirements? — owner: operator run records
- [ ] Which non-Must items may be dropped if a phase would exceed 15 tickets? — owner: operator
