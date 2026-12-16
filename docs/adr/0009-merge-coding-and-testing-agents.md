# ADR 0009 — Give one task author ownership of implementation and its tests

- **Status:** Accepted
- **Date:** 2026-08
- **Deciders:** Harness maintainers (agent-roster consolidation)
- **Supersedes in part:** ADR 0003 (stage numbering only; the verification-gate decision stands), ADR 0006 (event-role inventory), ADR 0007 (capability-tier assignments)

## Context

Production behavior and its tests are developed together. Splitting those
activities between separate authors adds a hand-off and can leave a failing
test with no clear owner. At the same time, authors must not weaken assertions
to make their own work appear correct.

## Decision

The author responsible for a task's implementation also owns the tests that
verify that task. A separate deterministic gate and independent review remain
responsible for checking the result; existing tests may not be weakened without
an evidence-based justification.

## Consequences

- Implementation and test changes can be corrected together without an
  additional author hand-off.
- The author has responsibility for both the behavior and its verification,
  increasing the importance of independent checks and explicit accounting for
  changed assertions.
- Test guidance remains independently reusable from implementation guidance.

## Amendment (2026-11-12) — permit the run lead to author approved tasks

For an approved task, the run lead may author implementation and tests directly
or delegate the task to a specialist. This is a task-level author choice; it
does not change the requirement for independent review, deterministic checks,
or human approval boundaries.

## Amendment (2026-12-14) — distinguish factory and standalone specialist work

Users may need focused adjustments after factory delivery, or a fix that does
not warrant a factory run. Implementation specialists support two engagement
contracts with one shared engineering baseline:

- **Factory assignment:** work coordinated by `dev-lead` retains approved task
  scope, supervisor-owned sequencing, configured deterministic gates,
  independent review and structured evidence. Cross-specialist work is routed
  through `dev-lead`; a hand-off cannot bypass the coordinator or its gates.
- **Standalone assignment:** a direct user request authorizes bounded specialist
  work without requiring a solution profile, a bootstrap interview, formal
  factory plan approval, tracker tasks or automatic reviewer fan-out. Discover
  relevant context from the repository and honor applicable instructions,
  accepted decisions and existing profile constraints. Ask when missing
  information materially affects correctness, scope or permission, not merely
  because a profile is absent.

The actual assignment determines the contract, not whether `dev-lead` is
installed or participated earlier. A new user-requested adjustment after factory
delivery may be standalone; an active factory task cannot silently downgrade
itself. Hand-offs preserve the originating assignment's contract.

Standalone specialists may hand off bounded parts of the user's request directly
to colleague implementation specialists without starting a factory run. For
example, `coding` may ask `infrastructure` to implement the related IaC changes.
Each specialist stays within its discipline and owns its implementation and
verification. Pass the scope, relevant context, dependencies, work already done
and verification evidence; the receiving specialist returns its result and
limitations to the initiating specialist, which reports the combined outcome.
Sequence dependent edits and avoid concurrent writers to the same files;
delegation must not expand the user's request.

In both contracts, authors own their tests, preserve assertion integrity and
never claim independent review of their own work. Standalone verification uses
task-relevant tests and checks, scaled to risk and impact, while honoring
explicit repository requirements. Report checks performed, failures and any
verification that could not be completed; unverified work is not verified
delivery. The factory's additional assurance remains mandatory for factory
assignments. This qualifies the earlier independent-check requirement without
changing author ownership or reviewer independence.

The benefit is lightweight adjustment and cross-discipline collaboration without
duplicating the factory. The cost is a second engagement contract that agents,
shared skills and evaluations must distinguish consistently. Requiring the
factory for every adjustment was rejected as disproportionate; unrestricted
standalone work was rejected because it loses scope, verification and safety
accountability. Existing security, data-use, consent, destructive-action,
deployment and publication boundaries remain binding; an IaC hand-off does not
authorize deployment.

## Alternatives considered

- **Keep implementation and test authors separate.** Rejected: it adds a
  hand-off and makes ownership of failures less clear.
- **Let the author own the work without independent checks.** Rejected: an
  author must not be the sole judge of its own assertions.
- **Allow the run lead only to coordinate.** Superseded by the amendment:
  direct authorship is useful for approved tasks when it fits the work.

## References

- [ADR 0003 — deterministic verification before review and standalone verification](0003-test-bar-gate-placement.md)
- ADR 0006 — run-level evidence
- ADR 0007 — advisory model-capability intent
- [ADR 0013 — judgement within the applicable engagement contract](0013-senior-agent-judgement.md)
- `plugins/agile-agents-core/skills/testing-practices/`
- `plugins/agile-agents-core/skills/test-bar-gate/`
