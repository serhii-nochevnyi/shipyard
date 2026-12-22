# Risks

Full register with evidence: `research/risks.md` (R1–R22). The ones that shape the design:

- **Endless review or repair loop (high; R1, R3).** Free passes and automatic repairs remove today's bounds, and
  integrator and architecture repairs never had one. Mitigation: one total ceiling on complete reviews per epic PR
  and a limit on `incomplete` retries for one head; then the human.
- **Round number used in four checks (high; R2).** Mitigation: separate spend from lineage; a spike with more than five
  verdicts comes before the change.
- **Scope extension approved by its own author (high; R4, R5).** Mitigation: a host check against every other ticket's
  files, no globs or protected paths, a size limit, a new attempt, and one shared matcher.
- **Upgrade in the middle of a run (high; R11, R14).** v9 records are dropped and settled but unpublished work is rerun
  on both runtimes. Mitigation: finish or park active runs before the upgrade; say so in the release notes.
- **Model id reported with a suffix (R12).** Closed for Claude Code 2.1.355 by the probes; a later version could change it.
- **Wrongly shared CI cause (medium; R8).** Mitigation: share the repair only, never the per-ticket window; an unknown
  signature is never shared.
- **`report` no longer an exit (medium; R7).** Mitigation: name the new exit and change every text that mentions it.
- **Batch made stale by a moving base (medium; R9).** Mitigation: do not refresh the epic while its reviews run.
- **Portions miss defects between tickets (medium; R6).** Mitigation: a portion is a delta of the epic, not a single
  ticket; the integrator still judges the whole phase.
- **Pending bot requests at upgrade (medium; R15).** Mitigation: finish recorded requests, create no new ones.
- **Complexity findings spend repairs (medium; R18).** Mitigation: a warning by default.
- **Secrets in collected inputs (medium; R20).** Mitigation: record a name and a presence check, never a value.
- **Audit counts come from one target project (low; R22).** Accepted: they set priority, not correctness.
