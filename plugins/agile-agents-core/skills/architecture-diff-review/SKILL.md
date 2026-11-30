---
name: architecture-diff-review
description: >-
  Review boundaries, public contracts, dependency direction, accepted decisions
  and NFR impact in a fresh, read-only architect invocation. Use for a diff
  or integration change, not to produce a design or write an ADR.
metadata:
  applies_to: all
---

# Architecture diff peer review

Apply `reviewer-read-only-rules` and `read-repo-context`. Trace the change
through its callers, contracts and persistence owners. Compare the delivered
behavior with the approved design, not the designer's account of it.

Use the [architecture rubric and report format](references/rubric.md). Return
the revision, design findings and decision gaps. Do not redesign the solution,
amend a decision to fit the diff, or issue an author hand-off.
