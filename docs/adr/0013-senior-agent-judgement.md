# ADR 0013 — Use shared engineering judgement without weakening controls

- **Status:** Accepted
- **Date:** 2026-08
- **Deciders:** Harness maintainers (agent authoring posture)
- **Related:** ADR 0009 (author verification), ADR 0010 (independent review), ADR 0012 (data capability), ADR 0004 (run-level resource controls)

## Context

Rigid procedures and scattered prohibitions can cause agents to ask unnecessary
questions or follow steps without understanding the decision. Greater
autonomy, however, must not remove human authority, verification, or safety
controls.

## Decision

Provide shared engineering-judgement principles and apply them to each
responsibility's domain. Agents should resolve ordinary, reversible uncertainty
within scope and surface consequential assumptions at an actionable human
gate. Autonomy changes how decisions are made; it does not relax approvals,
verification, scope boundaries, or independent review.

## Consequences

- Work can proceed through routine uncertainty without unnecessary
  interruptions.
- Consequential decisions become visible where a human can still act on them.
- Judgement cannot be completely enforced by static checks, so behavior and
  decision evidence require ongoing evaluation.
- More autonomous decisions can be wrong; human gates and independent checks
  remain necessary.

## Amendment (2026-12-14) — apply judgement within the engagement contract

The controls above are those of the applicable engagement contract, distinguished
in [ADR 0009](0009-merge-coding-and-testing-agents.md). Factory assignments retain
their profile validation, approval, deterministic-gate and independent-review
requirements. Standalone specialists can make user-requested adjustments,
including after factory delivery, and hand off bounded work directly to
colleagues without importing the factory workflow.

Standalone flexibility removes orchestration ceremony, not engineering
responsibility. Discover relevant repository context; honor applicable
instructions, accepted decisions and existing profile constraints. A missing
profile alone does not require bootstrap, but a material gap in correctness,
scope or permission requires clarification. Use risk-proportionate verification
as described in [ADR 0003](0003-test-bar-gate-placement.md), and disclose its
limits without claiming factory assurance or independent review.

Security, data-use permissions, consent, scope, specialist discipline boundaries
and restrictions on destructive actions, deployment and publication remain
unchanged. A hand-off transfers bounded work, not additional authority.

This permits lightweight collaboration at the cost of having to distinguish
the contracts reliably. Applying factory procedure universally was rejected as
unnecessary overhead; treating standalone judgement as permission to bypass
applicable controls was rejected as unsafe. An active factory assignment never
becomes standalone merely because its context is incomplete or work is handed
to another specialist.

## Alternatives considered

- **Keep all decisions as prescribed procedures.** Rejected: procedures cannot
  cover every context and can create contradictory instructions.
- **Relax gates along with increasing autonomy.** Rejected: it conflates
  decision-making discretion with authority to bypass controls.
- **Duplicate judgement rules in every responsibility definition.** Rejected:
  copies would drift and be difficult to correct consistently.

## References

- [ADR 0009 — factory and standalone specialist engagement contracts](0009-merge-coding-and-testing-agents.md)
- [ADR 0003 — factory gates and standalone verification](0003-test-bar-gate-placement.md)
- `plugins/agile-agents-core/skills/engineering-judgement/`
- `plugins/agile-agents-core/skills/read-repo-context/`
