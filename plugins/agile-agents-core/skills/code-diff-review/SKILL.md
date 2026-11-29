---
name: code-diff-review
description: >-
  Review a diff for general software quality in a fresh, read-only coding
  invocation. Use for the independent quality lens on every diff, including
  documentation-only changes; not for author self-checks or whole-repo audits.
metadata:
  applies_to: all
---

# Code diff peer review

Apply `reviewer-read-only-rules` and `read-repo-context`. Read the diff, every
changed file in full and affected callers. For documentation, verify the claims
against the behavior they describe.

Use the [quality rubric and report format](references/rubric.md). Return the
revision, files read, line-cited findings, consequences and proposed fixes.
Distinguish missing evidence from defects. Note concerns owned by other lenses
without grading them. Do not load `code-review`: it audits a whole repository.
