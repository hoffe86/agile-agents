# Review and completion

## Independent review

`review-lead` triages the diff and dispatches specialist lenses in parallel:

| Lens | Runs |
|---|---|
| General quality: `coding` with `code-diff-review` | Always, including documentation-only diffs |
| `security-reviewer` | Always, including documentation-only diffs, with secret scanning |
| `test-reviewer` | When tests or testable code change |
| Architecture: `architect` with `architecture-diff-review` | When boundaries or public contracts change, a new integration is added, or more than 10 files change |
| Infrastructure: `infrastructure` with `infrastructure-diff-review` | When IaC, deployment or pipeline definitions change, including Dockerfiles |
| `data-reviewer` | When analysis, models or evaluation artifacts change, **or a task produced `ANALYSIS COMPLETE`**. Forward that block even if no model ships. |

Findings are merged into one severity-ranked report with stable ids, an owner per
finding and one verdict: ✅ Approve, 🔁 Request changes or ❌ Block.

Only the findings owned by each fixer are routed back, verbatim. Fixers account
for each id as fixed, disputed or not theirs. Review runs at most three
corrective rounds, and stops early when a round closes nothing. A ❌ Block gets
one corrective loop for the author to answer it, then the run stops for a human
decision regardless of the remaining round budget.

### Corrective review scope

The coordinator selects optional re-reviews from the cumulative changes since
each lens's last actual independent review, not unchanged files remaining in
the original diff. General quality and security, including secret scanning,
run every round. An optional lens runs again for unresolved or disputed
findings, newly applicable scope, or direct or indirect impact. Unchanged IaC
can still need infrastructure review when deployment configuration, images,
ports or permissions change.

Unaffected evidence is carried with its original reviewer, revision, scope,
coverage, findings and report reference. A dispatched optional specialist can
end early with an explicit no-impact statement after checking relevant impact
and completing required scans, provided no finding needs adjudication. Neither
reuse nor no-impact is fresh approval or advances that lens's review baseline.
Missing prior evidence or uncertain impact requires full applicable review;
missing current content or stale verification blocks review until refreshed.

## Calling an engineering peer

For a single lens, start a **new invocation** of the appropriate agent. Use
the same header that `review-lead` sends, followed by the requirement, diff
and relevant evidence:

```text
Mode: review
Revision: <identity of the content to review>
```

Give the peer access to the pinned diff and file versions for a PR or range,
the index for staged-only review, or the in-scope patches and untracked files
for a combined review. In the pipeline, reverify before dispatch if the
content no longer matches Stage 7. The peer loads its diff-review skill and
`reviewer-read-only-rules`, reports findings for that revision and never fixes
them. A follow-up in the author's or designer's conversation is not peer review.
After a fix, `review-lead` dispatches new peers for the required lenses against
the reverified revision; unaffected optional evidence retains its provenance.

Update direct callers and `ai_copilot.active_agents` lists when upgrading:
`code-reviewer` → `coding`, `architecture-reviewer` → `architect`, and
`infrastructure-reviewer` → `infrastructure`. The old names are not aliases.
Do not just replace the name in a task: send the review header and start a
fresh invocation. Authoring and reviewing share the discipline's native model
preference; the skill does not select a model. If a consumer previously
enabled only a review profile, the shared profile also supports authoring;
keep the review-mode boundary explicit.

## Done

A finding is not closed because its author says “fixed.” If a correction
changed source, tests or configuration, the lead first obtains [fresh gate
results](implement.md#deterministic-test-bar) on that content. The independent
reviewers then adjudicate the same finding IDs, including disputes. Re-entering
verification does not reset the deterministic retries or the separate review
round count.

A run is Done only when every acceptance criterion is covered by a delivered task
**and** evidence, the build and tests are green, the verdict is ✅ Approve with no
open Critical or unaccepted Major findings, and trade-offs are reported. Task
status alone is not delivery evidence.

The final report states the outcome against the Definition of Done, consolidated
trade-offs, accepted risks, follow-ups and measured cost. Pull-request text is
prepared, but the pull request is opened only with your approval.
