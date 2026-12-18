# ADR-037 — Pilot Astra 6.3 on real Codex CI repairs

- **Status:** accepted
- **Date:** 2026-12-14
- **Decision owner:** Shipyard operator
- **Scope:** Phase 56, native Codex CI repair escalation on real epics
- **Supersedes:** none
- **Related:** ADR-014, ADR-024, INV-023

## Context

The operator authorized a narrow trial of Astra 6.3 High and selected real epics as the verification environment. The policy defines Sol/low, Sol/high, and Sol/xhigh for Codex CI repairs. The CI builder sends empty signals and the native host derives predecessor-aware repair signals only for review repairs. Codex CLI 0.177.4 and a freshly generated Shipyard bundle list `gpt-6.3-astra` at `high`. The installed snapshot omits the pair, and no Shipyard application receipt for it has been obtained.

## Decision

- Connect the authenticated repeat path for Codex `ci-fix` through the existing builder, host, and dispatch boundary. Derive repeat and predecessor from exact CI subject evidence and durable records inside the host. Require scope, test, signing, publication, and receipt checks for each attempt.
- Use Astra 6.3 High for the repeat selection in the pilot bundle. Keep Sol/low for the first attempt and Sol/xhigh for the qualifying final attempt. Refresh the installed capability evidence through the existing generator and verify the treatment's model transition and receipt chain.
- Verify the installed pilot on naturally recurring failures from real epics. Capture the verified applied model and effort and the existing CI result. Treat a fallback or unverified launch as an incomplete pilot application. Keep activation bounded to epics using the pilot bundle and preserve a rollback to the Sol-only bundle.
- Scope implementation to one Phase 56 ticket. Review shared host and package paths for possible overlap. Phase 56 has no delivery dependency on Phase 55.

## Consequences

- The capability refresh can use the current generator. A policy edit alone cannot make the repeat route reachable from the supported CI entry point.
- The first real verification depends on an eligible recurrence. Existing journal and application evidence can record it without a separate measurement service.
- An isolated pilot bundle provides rollback. The first observed run establishes application and CI outcome for that case.

## Out of scope

- Paired Sol-versus-Astra benchmarks, synthetic repair trials, and a production-wide default change.
- Broad model-ladder updates, Anthropic routes, and other Codex roles.
