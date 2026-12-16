# Flow overview

`dev-lead` takes one requirement through **Research → Plan → Implement → Review**.
Each stage has an owner and gate. Failures get bounded corrective retries, then
escalate to the human.

![Research, Plan, Implement and Review pipeline](../assets/rpi-pipeline.png)

[Editable pipeline overview](../assets/rpi-pipeline.drawio)

| Stage | Phase | What happens | Owner |
|---|---|---|---|
| 0 | Intake | Profile check, Definition of Done, acceptance criteria, run id, cost envelope | `dev-lead` (`bootstrapper` if the profile is incomplete) |
| 1 | [Research](research.md) | Read-only verification against prepared concepts and decisions | `dev-lead`, `architect`; contributions from `coding`, `infrastructure`, `data-scientist` |
| 2–3 | [Plan](plan.md) | Decompose into tasks; optionally create linked tracker items | `dev-lead`, `backlog-manager`; refinement from the author specialists |
| 4–5 | [Approval](plan.md#plan-approval) | Mandatory plan approval; conditional design approval | you |
| 6–7 | [Implement](implement.md) | One task at a time, then the deterministic test bar | `dev-lead`, `coding`, `infrastructure`, `data-scientist` |
| 8–9 | [Review and Done](review.md) | Independent multi-lens review, then requirement coverage | `review-lead` and specialists, `dev-lead` |

## Sequence of a delivery run

![Sequence from intake through Done: the human gives the lead a requirement; specialists research and refine; the human approves; authors deliver evidence; configured checks precede independent review and the lead reconciles the original criteria.](../assets/delivery-sequence.png)

[Open the editable sequence diagram](../assets/delivery-sequence.drawio).
Read top to bottom: solid arrows request work; dashed arrows return evidence or
decisions. Support combines bootstrap/tracker work; authors still implement
sequentially. Only research, refinement and review fan out.
The [handover guide](handoffs.md) covers corrective loops.

## Who enforces a gate?

[Start the lead](../getting-started/first-requirement.md) with a requirement.
It explicitly invokes test-bar/budget helpers, uses `ask_user` for decisions and
dispatches `review-lead` for review. **Loading a skill executes no script**;
there is no universal gate executable or scheduler.

Evidence must match its requirement and content, not merely be recent.
Check HEAD, staged/unstaged changes and relevant untracked files before and
after verification; compare tree state around read-only rounds.
Only budget usage is selected by run-start time. Smoke/deployment deadlines
bound waiting; post-deploy telemetry uses the deployment's observation window.

| Gate and invocation | Source data | Which decision, revision or time counts? |
|---|---|---|
| **Intake** — lead, or `bootstrapper` for repair | Requirement, criteria, [six required fields](../getting-started/bootstrap.md#the-six-required-fields), tracker parent if enabled | Missing facts block Research. Derived criteria need plan approval. |
| **Research/refinement** — eligible specialists, read-only | Prepared decisions, sources, assumptions, contributions/skips, tasks and dissent | Cite load-bearing sources and applicable versions, regions or dates; label assumptions. No universal expiry. |
| **Tracker creation** — `backlog-manager`, if enabled | Reconciled tasks, actual linked provisional child IDs and parent approach comment | Creation failure stops before approval. Inline planning makes no tracker writes. |
| **Plan/conditional design approval** — human through `ask_user` | Presented version, criteria, risks, dissent and design gaps; actual human answer | Adjust requires re-presentation; cancel stops. Prior consent or timestamps do not authorize this version. |
| **Per-task acceptance** — lead | Approved scope, behavior-to-test results, changed-test reasons; analysis method/result | One correction for malformed hand-offs. A negative result invalidating dependencies needs a human scope decision. |
| **Test bar/smoke** — lead invokes [one runner](implement.md#technical-call-path) | Profile commands, exits, per-check results/skips, owned smoke process and URL response | `testing.smoke.timeout_s` bounds readiness. Configuration gaps or required failures block review. |
| **Dev deployment** — opt-in [`deploy-verify`](implement.md#optional-deploy-verify) | Pipeline result for the feature SHA/environment, clean post-deploy preview, liveness and authorized telemetry | Fixed deadline includes queue time. Exceptions/failed requests count since deployment; unavailable telemetry stays unverified. |
| **Review/re-review** — `review-lead` dispatches peers | Original requirement, readable combined content, current gates, author evidence and finding IDs | Changed content needs fresh applicable checks. Only independent adjudication closes findings. |
| **Done** — lead | Every criterion's delivered/existing behavior and proof, current verdict and findings | Approval, no open Critical/unaccepted Major, no uncovered criterion. Report out-of-scope criteria separately. |
| **Open PR** — human approval | Branch, proposed title/body and explicit answer for this run | Plan approval or push permission is insufficient. Merge, close, force-push and production deployment remain human-only. |
| **Budget** — lead after each closed phase and completion | Profile limits, measured CLI usage and run-log phase windows | Selected session and original UTC run start survive resume. [Budget exceptions](budget.md) change neither scope nor acceptance. |

`gate_check` events record outcomes; they neither execute checks nor record
plan approval. A valid trajectory is not proof of consent.
The [`dev-lead` definition](../../plugins/agile-agents-core/agents/dev-lead.agent.md)
is authoritative; [hand-offs](handoffs.md) define inter-stage evidence.
