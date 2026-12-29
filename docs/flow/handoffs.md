# Hand-offs and tracker integration

## Standalone colleague hand-offs

For [standalone adjustments](implement.md#standalone-specialist-work), an
implementation specialist may send bounded work directly to a colleague.
Carry the originating user request and engagement, initiator/return recipient,
scope and discipline, inherited constraints and consent, dependencies, completed
work and verification evidence. The recipient checks that context, owns its
changes and checks, then returns actual results and limitations. The initiator
reports the combined outcome without claiming independent review.

A hand-off adds no scope or authority. Sequence dependent edits and avoid
concurrent writers to the same files. Unavailable colleagues or verification
are reported, not silently replaced with cross-discipline work or assumed green.
Factory cross-specialist work remains routed through `dev-lead`.

## Canonical hand-off blocks

In factory delivery, `dev-lead` carries context between stages. Each
**sentinel** selects a result schema; the lead checks its fields against the
task and gate. A heading alone is not delivery evidence.

| Block | Producer → next decision | What the receiver needs |
|---|---|---|
| `BOOTSTRAP COMPLETE` | `bootstrapper` → lead at intake | Profile path, required fields, remaining gaps and `Ready for delivery`. A `no` blocks Research. |
| `RESEARCH CONTRIBUTION COMPLETE` | Eligible author disciplines → lead during Research and Plan refinement | Mode, verified facts, assumptions, risks, task input, verification approach and dissent. A contribution informs; it does not approve. |
| `ARCHITECTURE DESIGN COMPLETE` | `architect` → lead, then planner and author if design depth was needed | Chosen direction, binding decisions, constraints, alternatives, unresolved decisions and follow-on tasks. |
| `TASKS PLANNED` | `backlog-manager` → lead → human plan gate, when tracking is enabled | Linked provisional children, their criteria, and the approach recorded on the parent. |
| `IMPLEMENTATION COMPLETE` | `coding` → lead's per-task gate → reviewers | Changed behavior and the test that asserts it, actual build/test results and reasons for modifying existing tests. |
| `INFRASTRUCTURE COMPLETE` | `infrastructure` → lead's per-task gate → reviewers | Scope and preview, IaC validation, behavior-to-IaC-test evidence and changed-test accounting. |
| `ANALYSIS COMPLETE` | `data-scientist` → lead → `review-lead` → `data-reviewer`; also to a dependent author or human as needed | Forward the block for independent review even for negative results or when no model ships. `coding` receives the serving interface when applicable. |
| `REVIEW COMPLETE` | `review-lead` → lead → fixer or final reconciliation | Verdict, participating lenses, open severities and stable finding IDs grouped by owner. |

A missing or malformed block receives one corrective request; a second failure
stops the run. Field definitions live in the
[hand-off contracts](../../plugins/agile-agents-core/skills/read-repo-context/references/handoff-contracts.md).
Standalone author delivery can be concise rather than a canonical author block;
research/refinement and independent-review hand-offs retain their schemas.

## What crosses a phase boundary

![Human approval leads to author evidence, combined checks and independent review. An edit goes back through verification before re-review; only criterion-linked evidence supports Done.](../assets/delivery-handovers.png)

[Editable handover diagram](../assets/delivery-handovers.drawio)

**Research to Plan.** Pass original criteria, verified facts, assumptions/impact,
constraints and open questions. The same author disciplines refine the draft;
reviewers do not. Reconcile every proposal. Approval includes verification
methods, each non-`none` `Dissent:` verbatim and attributed, and separate reasons
for declined proposals.

**Plan to author.** Dispatch one dependency-ready task with criteria, approach,
author, profile/design constraints and verification method. Delegates return the
matching block. Direct `dev-lead` authorship records equivalent task evidence:
**no worker sentinel or `handoff_received` event**. Authors own testing; there
is no separate testing hand-off.

**Verification to reviewers.** Send the requirement, diff base, readable
combined content including relevant untracked files, task evidence, changed-test
reasons and gate results. Capture HEAD, staged/unstaged changes and untracked
hashes before/after checking. HEAD alone misses edits; hashes alone do not show
the change.

**Review to author.** Route only the fixer's IDs, locations and proposed fixes.
Account for each as `fixed`, `disputed` with reason, or `not mine` with owner.
The lead re-routes, reruns affected gates after edits and sends current evidence
for independent adjudication. Fixer claims do not close findings; no-edit
disputes can retain valid checks. See [review limits](review.md).

**Between review rounds.** Keep each lens's last actual independent report,
matching content baseline and findings. Supply cumulative corrections since
those baselines separately from the current combined scope. The coordinator
records which lenses ran, which evidence was reused and which specialist
confirmed no impact, with provenance and direct/indirect impact reasoning.
Reuse and no-impact do not advance the baseline or close unresolved findings.
Missing prior evidence requires full applicable review, not implied approval.

## Tracker integration

Only `backlog-manager` writes the plan to the tracker selected by
`backlog.platform` and `backlog.url`. It maps these neutral states:

| State | Set when |
|---|---|
| `in_progress` | Just before a task is dispatched |
| `implemented` | The task's gate passed; not yet verified against the requirement |
| `blocked` | A gate failed every retry, or a dependency is blocked |
| `done` | Only at completion, after requirement coverage is verified |

Failed status mirroring warns; failed task creation stops before approval.
Without an `implemented` state, retain the current state and comment, never
close early. `backlog.create_tasks: false` uses the same approval inline,
without tracker writes.

## Run evidence

`dev-lead` alone emits structured events to `.copilot-runs/<run-id>/events.jsonl`
and collects measured usage with the cost-budget collector. See [budget
checkpoints](budget.md) for how the log's phase windows are used and what
happens when a measurement or rate is missing.
