# Implement and quality gates

## Standalone specialist work

Use `coding`, `infrastructure` or an applicable `data-scientist` directly for a
bounded fix or adjustment, including after factory delivery. A direct user
request or a peer task carrying that request establishes standalone work;
missing or contradictory assignment context requires clarification, not a
guess. No profile, bootstrap interview, formal factory plan or automatic review
fan-out is required merely to begin.

Specialists honor repository instructions, accepted decisions and existing
profile constraints. They discover relevant context, run task/risk-relevant
checks and report actual results and limitations. Missing verification is not
success. Explicit role disablement, privacy, consent and deployment boundaries
remain binding.

A specialist may hand off bounded work within the request to a colleague,
such as `coding` asking `infrastructure` to change IaC. Pass the originating
contract, scope, constraints, dependencies and evidence; the recipient owns its
discipline's changes and checks, then returns its result to the initiator.
Sequence dependent edits and avoid overlapping writers. See
[standalone hand-offs](handoffs.md#standalone-colleague-hand-offs).

The remaining sections describe factory work coordinated by `dev-lead`.
An active factory task retains its approvals and gates, including when another
specialist is needed; route that work through the coordinator.

## One task at a time

Tasks run sequentially in dependency order. `dev-lead` authors approved
application/IaC tasks and tests or delegates to `coding`/`infrastructure`.
Analysis, modelling and evaluation always go to `data-scientist`.

Map changed application behavior to tests. IaC needs validation **and** IaC
tests, or a specific reason none applies. Explain every existing-test change;
never weaken, delete or skip assertions to get green.

The per-task gate checks scope and evidence. Delegates return a hand-off;
direct authors record equivalent evidence without a worker sentinel.
Analysis supplies method and result: a rigorous negative answer is valid.

## Deterministic test bar

Before review, the lead invokes the loaded `test-bar-gate` runner on combined
content: **lint → type-check → unit tests → optional integration/coverage/mutation
→ smoke**, failing fast by default. The solution declares commands; disabled
checks remain explicit skips.

- **Exit `1`:** return executed failures to the author, at most three corrective
  retries; stop sooner if failures do not decrease. `command_not_found` with
  child status `127` means a missing tool, not a source defect.
- **Exit `2`:** missing enabled commands or unresolved startup are configuration
  gaps; stop without spending a source-fix retry.
- **Smoke:** start the declared process, probe its URL to a fixed deadline and
  clean up the owned process tree. Reachability is not behavior verification.
  Evidenced *not applicable* skips only without a conflicting command/URL;
  conflict or *undetermined* startup blocks.
- **Evidence:** inspect reasons and per-check records; exit `0` may include skips.
  Later content edits require re-verification.

Required failures block review. A declarative IaC-only diff with author-run IaC
tests can be inapplicable; general-purpose-language IaC still runs the bar.
See the [runner contract](../../plugins/agile-agents-core/skills/test-bar-gate/SKILL.md).

### Technical call path

![The supervisor invokes one platform test-bar runner. It reads the solution profile, executes enabled commands and smoke, and returns structured evidence. The supervisor checks freshness before dispatching independent review.](../assets/technical-test-gate.png)

[Editable technical gate diagram](../assets/technical-test-gate.drawio).
The diagram uses harness-checkout commands, not consumer defaults.
Use one runner:

```sh
bash plugins/agile-agents-core/skills/test-bar-gate/scripts/run-gate.sh --profile .github/solution-profile.yaml
```

```powershell
pwsh -NoProfile -File plugins/agile-agents-core/skills/test-bar-gate/scripts/run-gate.ps1 -ProfilePath .github/solution-profile.yaml
```

For installed core, resolve the runner from the **loaded skill directory** and
invoke it from the **consumer root** against that solution's profile. Do not
expect a consumer `plugins/` copy.

The [Bash runner](../../plugins/agile-agents-core/skills/test-bar-gate/scripts/run-gate.sh)
uses mikefarah `yq` v4 and `curl`; the
[PowerShell runner](../../plugins/agile-agents-core/skills/test-bar-gate/scripts/run-gate.ps1)
uses `powershell-yaml` and requires PowerShell 7.2+ for smoke cleanup.
Both read `quality_gates.test_bar` and `testing.smoke`. This repository dispatches
`python scripts/run-repo-checks.py lint`, then `unit`; no smoke target is configured.
[`start-smoke.ps1`](../../plugins/agile-agents-core/skills/test-bar-gate/scripts/start-smoke.ps1)
owns the process tree, not the HTTP probe.

The runner emits per-check results to stdout or `COPILOT_EVENT_LOG`.
Separately, the lead records run-level outcomes with `emit-event.sh`/`.ps1`,
checks content identity and decides review readiness. Neither helper approves
plans, resolves findings or declares Done; see the [gate matrix](index.md#who-enforces-a-gate).

## Optional deploy-verify

`infrastructure.deploy_verify: dev` uses the project's pipeline for the feature
revision. Only `environment_chain[0]` is eligible, never production or the final
stage; a prod-named first entry stops for correction. Docs-only changes or an
unreachable dev stage skip with a reason; the harness searches no later stage.

Require pipeline success and a post-deploy preview with no pending changes.
Where authorized, inspect exceptions/failed requests **since deployment**;
unavailable telemetry stays unverified. Quota, policy or missing-role failures
stop deployment verification without retry.

Next: [Review and completion](review.md).
