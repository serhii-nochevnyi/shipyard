# Open questions

<!-- Format: "- [ ] <question> — owner: <who can answer>" -->
<!-- Gate 1 will not pass while even a single "- [ ]" remains. -->
<!-- Closing: "- [x] <question> → <answer or link to DECISIONS>" -->
<!-- Or move it into RISKS.md with a mitigation if there will be no answer. -->
- [x] Which architecture level is built? → Full (DECISIONS.md)
- [x] Does the model swap need a new policy version, and what happens to recorded v9 dispatches and unfinished runs? → yes, `adr-014.v10`; v9 is retired and its unfinished work is rerun (RESEARCH.md, Constraints)
- [x] Which efforts do the 5-6 ids support for every role in the Claude grid? → every pair the grid uses, observed on Claude Code 2.1.355 (RESEARCH.md)
- [x] When is a review portion launched, and does the final review reuse portion results? → by size; it is a delta, so the final review continues from it (DECISIONS.md)
- [x] How are repeated passes on moving heads bounded when a pass is free? → eight final reviews per epic (DECISIONS.md)
- [x] Which deterministic check decides that a repair stays inside the phase and the ADR? → file ownership by script, decision labels named by the reviewer and checked by script (DECISIONS.md)
- [x] What makes a file list extension conflict-free, and who records it? → up to three exact, unowned, unprotected files, decided and recorded by a script (DECISIONS.md)
- [x] What proves that several failing tickets share one CI cause? → the same failure on the base or on two unrelated tickets (DECISIONS.md)
- [x] Does the epic PR CI gap exist in practice (item 8)? → the code gap is confirmed, no incident is known; kept as Must M7 by the operator
- [x] What exit does an operator have in `report` when no complete review can be reached? → the epic stays draft and the human merges in GitHub (DECISIONS.md)
- [x] May a complexity finding block, or only warn? → yes, for an untraced new mechanism only (DECISIONS.md)
- [x] Is it enough that architecture review catches a repair that changes an ADR decision after it reached the epic? → no; Full checks it before the repair (DECISIONS.md)
