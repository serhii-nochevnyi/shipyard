# Risks

## Comment cleanup deletes heredoc content and then publishes it
severity: high
mitigation: B2 lands before A1; cleanup never deletes inside an ambiguous region.

## A resume after a head change signs work that was never verified
severity: high
mitigation: The host computes the delta and reruns verification before it reseals; no relaxed head, base, receipt or scope check.

## A recovered-notice rule accepts a really failed turn
severity: medium
mitigation: `turn.failed` stays fatal; only an `error` record followed by `turn.completed` is recovered; fixture for both orders.

## A second read root leaks ignored files or is writable
severity: high
mitigation: Read a snapshot of the pinned ref, not the live checkout; deny Edit, Write and sandbox writes; the declaration comes from operator configuration; record the SHA.

## Stricter admission stops approved phases mid-run
severity: medium
mitigation: Refuse only a near miss of a configured host command, and only for phases with no delivered ticket.

## Relaxing a review or planning rule passes less than it states
severity: medium
mitigation: Info-only is the only relaxation; `warning` and `blocker` still stop; the raw verdict stays sealed.

## Editing producer sources or review references re-owes sealed verdicts
severity: medium
mitigation: Batch those edits into as few releases as possible; open epics finish or park before the upgrade.

## Tickets conflict on generated package files
severity: high
mitigation: Run tickets that change packaged files in sequence until the A4 fix is installed.

## The installed conveyor delivers its own fixes and hits these defects
severity: medium
mitigation: Run-stopping fixes go first and are released before the rest.

## Unreproduced causes are changed blindly
severity: medium
mitigation: The first ticket of each such item (A3, B2, D1, E1, F1) reproduces it with a test; an item that does not reproduce is closed.

## A new mechanism is unnamed and becomes a review blocker
severity: low
mitigation: The ADR names every new key, field and attribute.

## Injected text in a pull request uses the sentinel's GitHub credential
severity: high
mitigation: The grant is off by default and per repository, network reaches GitHub hosts only, the role gets no provider credential or signing key, the token value is never recorded, and the README states the risk and recommends a narrow credential.

## The sentinel with access still cannot finish a duty
severity: medium
mitigation: The first ticket reproduces the denial and lists which mechanical duties work in the sandbox; anything else returns to the main loop.
