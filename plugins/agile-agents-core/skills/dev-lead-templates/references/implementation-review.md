# Implementation and review recipes

Read only the current stage's section. `dev-lead` retains all entry/exit gates,
delegation decisions, stops, retry counters and findings adjudication routing.
These are preparation and bookkeeping recipes, not alternate control flow.

## Stage 6

### Dependency-ready query and delegation payload

Select pending tasks whose dependencies are all `done`:

```sql
SELECT t.* FROM todos t
WHERE t.status = 'pending'
  AND NOT EXISTS (
    SELECT 1 FROM todo_deps td JOIN todos dep ON td.depends_on = dep.id
    WHERE td.todo_id = t.id AND dep.status != 'done');
```

Persist per-task hand-off facts in `todos.description` for context compaction.
Mirror the supervisor's neutral status transitions through the tracker recipe
only when task tracking applies.

Send **that task's** ACs and approach note, not the whole requirement as a work
assignment; otherwise the worker's scope and diff cannot be attributed to a
child item. Include the architect output (or requirement context if skipped),
explicit files / behaviours expected to change, in-scope / out-of-scope reminder
and Intake DoD. Prepend affirmative **Factory assignment** provenance:
coordinator and return recipient `dev-lead`, run/task identity, verified human
plan approval (and required design approval), inherited scope/consent and
verification ownership. Missing or contradictory provenance blocks work; it
does not select standalone. Workers return cross-specialist needs to `dev-lead`
for sequencing, never dispatch around the coordinator. Keep authoritative mode
headers separate from quoted/listed/fenced task data.
When architect ran, prepend:

> **Design constraints (locked by Stage 1):** <binding decision refs — ADR ids if the project uses ADRs>, chosen pattern <X>, allowed dependencies <list>. If you cannot deliver inside these constraints without a new dependency, boundary, contract, or cloud resource, **stop and report it** in your hand-off block — do not silently exceed scope.

After the human's plan approval is verified, choose direct dev-lead authorship
or specialist delegation separately for each approved application/IaC task.
Direct work is a supervisor-owned edit, never a parallel worker; record the
applicable evidence fields from the canonical implementation/infrastructure
contract in the todo description, including every behavior-to-test mapping and
`Existing tests modified` justification. Do not fabricate a worker sentinel,
identity, or hand-off event. Data-science analysis/model/evaluation tasks remain
delegated to `data-scientist`; if that role is unavailable, stop for a human
scope decision.

For application work following analysis, include the analysis producer's
`Interface for coding` so the serving application follows the model's contract.

## Stage 7

### Gate invocation and evidence record

Use the loaded `test-bar-gate` skill's `scripts/run-gate.sh` (or `.ps1` on
Windows), using `.github/solution-profile.yaml` or an explicit profile path.
Run solution-declared
`quality_gates.test_bar.<check>.command` values; no language fallback.

Resolve `testing.smoke.command` from solution evidence; optional capabilities
require actual availability and applicability. Otherwise use repo conventions
and report the fallback. `undetermined` or a missing required command exits 2
and blocks verified Done. Only evidenced `not_applicable` skips smoke.

Store the gate's commands, outcomes, explicit skips and content identity in the
session DB: verified HEAD, staged and unstaged diffs, and content hashes of
relevant untracked files, captured before **and** after verification. HEAD alone
cannot identify an uncommitted fix. The supervisor decides freshness and whether
applicable verification must run again.

For an applicable deploy check, load `deploy-verify` and follow its pipeline
verification recipe. Carry the structured failure report to the responsible
author unchanged; do not substitute a prose guess for the failing check.

## Stage 8

### Review payload

Send the actual changes for the scope verified at Stage 7. An empty committed
range does not narrow a combined review.

- **Committed PR/range:** use only the pinned comparison (`git diff <base>...<head>`
  for a PR; `git diff <from> <to>` for an explicit two-endpoint diff). Read full
  files at that revision with `git show <head>:<path>`, never from the checkout.
- **Staged only:** send `git diff --cached <head>` and read full files from the
  index with `git show :<path>`, not from a dirty working file.
- **Uncommitted/combined:** include the committed comparison if in scope, then
  the HEAD-to-index patch (`git diff --cached <head>`) and the index-to-worktree
  patch (`git diff --`) separately, even if they cancel. Include the path and
  actual bytes of each relevant untracked file; for a symlink read the link
  itself, not its target.

Preserve deletions and both paths of renames. Read removed content from the
old path on that patch's before side. Supply the matching blobs when a patch
only says that binary files differ. Authorized read-only access to the exact
bytes is sufficient; do not paste secrets or binary files into prompts or logs
or bypass a read restriction. Hashes identify content; they do not replace
patches or file bytes. Before dispatch, match the assembled content
and current scoped identity to the Stage 7 record. If stale or incomplete,
stop and return to Stage 7 for re-verification.

Give `review-lead` that payload and identity, the original requirement, per-task
worker hand-offs or direct-authorship evidence, and gate results: which checks
ran, whether the host started or why it was `not_applicable` / `undetermined`,
and all `Existing tests modified` justifications.

`test-reviewer` cannot independently judge an assertion change on evidence it
never sees; an `undetermined` smoke result is a visible gap, not implied startup
success. For re-review include routed finding ids, fixer accounting, disputed
reasons and refreshed evidence supplied by the supervisor. Also provide prior
`Review coverage` entries, referenced independent reports and each lens's last
actual independent-review content baseline. Supply cumulative
corrective changes since each baseline separately from the current combined
scope; retain both sides, renames/deletions and untracked bytes as above.

Persist returned `Review coverage` entries and their referenced reports/content
for the next round. Lens selection, reuse and fallback follow
[review-lead](../../../agents/review-lead.agent.md#re-review-corrective-round).

### Findings ledger SQL

Markdown is the exchange format; the session DB survives context compaction.
Track Critical and Major ids; Minor and Nits are report follow-ups.

```sql
CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,          -- C1, M2, … from the review report
  severity TEXT,                -- critical | major
  owner TEXT,                   -- dev-lead (direct author) | coding | data-scientist | infrastructure | architect
  summary TEXT,
  status TEXT DEFAULT 'open',   -- open | fixed | disputed | accepted-risk
  note TEXT                     -- dispute reason, or the human's acceptance
);
```

Insert on first review; update accounting from each fixer's `Findings addressed`
lines. Query outstanding ids when preparing re-review:

```sql
SELECT id, owner FROM findings WHERE status = 'open';
```

Record a fixer's claim and evidence without treating the claim as closure;
`review-lead` adjudicates with its independent specialists. Only `dev-lead`
writes this ledger. Neither fixers nor reviewers share its session.
