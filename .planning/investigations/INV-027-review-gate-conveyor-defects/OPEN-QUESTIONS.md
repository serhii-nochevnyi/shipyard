# Open questions

- [x] Is a writable worktree (or part of it) for the host verifier an allowed change, given "no default widening" and ADR-020, or must it be a per-repository grant? → writable except `.git` and `node_modules` (DECISIONS)
- [x] What is a "source story" (repository requirement, PRD, tracker issue), who reads it, and what happens when it is unreachable? → repository requirements (DECISIONS)
- [x] Which criteria may block: only those a static diff review can judge, or also command and live-host criteria, and who then supplies the evidence? → only those visible in the diff (DECISIONS)
- [x] May `not met` block without a citable file and line (amends ADR-032)? → yes, on its own (DECISIONS)
- [x] Where does the `not verifiable` live-check list go, who reads it in an unattended run, and does it ever block? → the epic pull request comment; it never blocks (DECISIONS)
- [x] What is the operator exit from a wrong or impossible `not met`, and is a missing verdict an `incomplete` review or a refused answer with its own retry? → disagreement record, then a person (DECISIONS)
- [x] Does the criterion gate apply to delivery without an epic review (`direct-to-main`) and to `code_review: report`? → epic phases in hold mode only (DECISIONS)
- [x] Does the gate apply only to plans made after the release, or also to open epics, and may both releases reset sealed review verdicts? → only phases with no delivered ticket (DECISIONS)
- [x] Which inherited variable or process did the verifier-env criterion observe, given that only `PATH`, `LANG` and `LC_ALL` pass? → closed by research: verification passes only `PATH`, `LANG`, `LC_ALL`; a test pins it
- [x] Linux socket grant → restate ADR-041, no code change (DECISIONS)
- [x] Cloud-managed Codex policy: is it visible to the outbound check, and if it cannot be detected, is refusing every Codex grant accepted? → warn and record when undetectable (DECISIONS); the spike runs during planning
- [x] Who runs the acceptance list with a signed-in Codex home before each release? → the agent, on the operator's behalf (RISKS)
- [x] May cache writes persist between the commands of one plan? → moved to RISKS
- [x] Does any host step read config or evidence from the worktree after verification, and can a replaced `.git` pointer run code on the host under a writable profile? → moved to RISKS
- [x] Did the observed `LEASE_EXPIRED` follow a verification longer than the lease, and which input unchecked finished requirements? → moved to RISKS
- [x] Which non-Must items may be dropped if a phase would exceed 15 tickets? → items with no Must (RISKS)
