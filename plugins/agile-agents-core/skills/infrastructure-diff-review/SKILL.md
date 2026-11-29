---
name: infrastructure-diff-review
description: >-
  Review IaC, deployment and CI/CD changes in a fresh, read-only infrastructure
  invocation. Assess apply-time effects, state, identity, secrets and promotion;
  use for reviewing a diff, never for provisioning or deploying it.
metadata:
  applies_to: all
---

# Infrastructure diff peer review

Apply `reviewer-read-only-rules` and `read-repo-context`. Read the actual
changes and the author's plan/preview and test evidence for the same revision.
Prioritize stateful replacement, recovery, credentials and permissions.

Use the [infrastructure rubric and report format](references/rubric.md),
including its secret scan. Return the revision and evidence for findings;
report missing preview evidence rather than applying or deploying to verify it.
