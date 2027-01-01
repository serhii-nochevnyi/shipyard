# Open questions

- [x] Must 1: by consequence ("no confirmed defect stops a run or needs manual repair") or by group letter as first proposed? → by consequence; see DECISIONS.md
- [x] Must 2: "decidable from plan and configuration, failure output shown", or literal (adds the pre-run probe)? → decided from the plan and configuration; see DECISIONS.md
- [x] Which architecture level? → Minimal; see DECISIONS.md
- [x] G1: stop offering the detached sentinel, give it access, or delete its code? → give access by opt-in per repository with the current token; see DECISIONS.md
- [x] A2 and A3: rerun verification and reseal, rerun the executor, or accept an ancestor base without verification? → merge the new base, rerun verification, reseal; see DECISIONS.md
- [x] F1: where is the second repository declared before any plan exists? → a line in the ADR, path from `pipeline.repos`; see DECISIONS.md
- [x] Do the unreproduced causes (A3, B2, D1, E1, F1) move to RISKS with "first ticket reproduces it"? → yes, the first ticket of each reproduces it; see DECISIONS.md
- [x] Was the operator name published (I8)? → no: absent from the public line since v1.5.0 and from comments of the last 12 pull requests into main
- [x] What does the capacity failure look like (D1)? → a completed turn plus a reconnect notice; see RESEARCH.md, D1 note
- [x] Is CI failure text truncated (I9)? → no; a Codex job log over 256 KiB is refused
