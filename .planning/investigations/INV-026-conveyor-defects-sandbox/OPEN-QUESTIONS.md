# Open questions

- [x] Which architecture level? → DECISIONS.md, "Build the Minimal level".
- [x] Do unix sockets and pipes under the run directory belong to the same opt-in as loopback TCP? → DECISIONS.md, opt-in scope.
- [x] Is connecting to other local services acceptable under the loopback opt-in? → DECISIONS.md, loopback reach.
- [x] Which executor settings give named reads and loopback in Claude and Codex? (runtime spike) → RESEARCH.md, runtime spike.
- [x] How long is retained output kept, and may a repair executor see it? → DECISIONS.md, retention and excerpt.
- [x] Is a plain or code-formatted mention the right line between an example id and a governing reference? → DECISIONS.md, decision ids.
- [x] Is reading omitted plan files enough for a large review, or is partitioning required? → DECISIONS.md, large review.
- [x] Should host base repair resolve declared merge conflicts? → DECISIONS.md, merge conflicts.
