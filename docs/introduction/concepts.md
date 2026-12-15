# Concepts and roles

An **agent** owns work; a **skill** describes how to do it. For example,
`coding` owns an implementation and its tests. It can use `testing-practices`
to choose meaningful assertions, but that skill neither runs a second agent
nor approves the result. A fresh `coding` peer uses `code-diff-review` to
judge the change independently of the author.

The **host** runs these roles and supplies the tools it has made available.
The **solution profile** describes the repository they are working in: which
tracker to use, what commands to run, and which limits apply. Installing the
plugin gives a team the process, not a preconfigured solution or permission to
act on one.

## Roles

| Group | Agents | Responsibility |
|---|---|---|
| Supervisor | `dev-lead` | Drives one requirement through the pipeline, enforces gates, carries context between stages and reports one Definition-of-Done verdict. It never reviews its own work. |
| Authors | `architect`, `coding`, `infrastructure`, `data-scientist` | `architect` verifies designs (read-only, never writes ADRs). `coding` and `infrastructure` deliver code or IaC **and the tests that cover it**. `data-scientist` owns analysis, models and their evidence. |
| Review coordination and dedicated lenses | `review-lead`, `security-reviewer`, `test-reviewer`, `data-reviewer` | `review-lead` triages and merges findings; it performs no lens itself. It also dispatches fresh `coding`, `architect` and `infrastructure` peers. General quality and security always run. |
| Support | `backlog-manager`, `bootstrapper`, `capability-scout` | Tracker writes, one-off solution setup, and proposal-only capability improvement. |

Use the [agent and skill guide](../codebase/STRUCTURE.md) to choose among
all 12 agents and 28 skills by the question you need answered. It links each
one to its shipped definition. A specialist can also be useful on its own:
reviewing an existing diff is a `review-lead` task, not a new delivery run.

## Core ideas

**Two engagement contracts.** `dev-lead` owns factory delivery and its mandatory
approval, verification and independent-review gates. Implementation specialists
also handle standalone adjustments and bounded colleague hand-offs without
starting that workflow. The originating assignment determines the contract;
missing factory context never authorizes a downgrade.

**Solution profile.** `.github/solution-profile.yaml`, when present, records
languages, test discipline, tracker, quality-gate commands and cost envelope.
Six fields are required before a factory run can start. Standalone specialists
can discover relevant context from the repository without requiring a profile,
while honoring applicable instructions and existing profile constraints.

**Prepared decisions.** Delivery starts from decisions the team already owns:
accepted ADRs where the project uses them, design documents or work items
otherwise. Agents cite them and surface *decision gaps* rather than silently
choosing a new direction. The advisory architect does not write ADRs.

**Hand-offs and gates.** A hand-off reports what a producer found or delivered;
a gate decides whether the next stage may start. For example, a delegated
factory author returns `IMPLEMENTATION COMPLETE` with behavior-to-test evidence.
That report is not a passing test bar or an independent review. See [who
invokes each gate and what evidence it reads](../flow/index.md#who-enforces-a-gate)
and [what agents hand over](../flow/handoffs.md).
Standalone authors report their changes, actual checks and limitations
concisely; requested independent review still requires a fresh peer.

**Read-only by effect.** All agents use an open tool grant, but reviewers and
`capability-scout` are bound by their role contracts: they never edit files,
mutate state or adopt changes.

**Ownership split.** The harness owns process and role boundaries; your solution
owns technical guidance and commands. See
[customization ownership](../customization-ownership.md).

## Read by question

| Question | Guide |
|---|---|
| What gets installed, and how do the parts fit together? | [Plugin architecture](../codebase/ARCHITECTURE.md) and [runtime and tools](../codebase/STACK.md) |
| Who should handle this task, and what guidance is available? | [Agents and skills by purpose](../codebase/STRUCTURE.md) |
| Where do local instructions, tracker writes and external tools fit? | [Authoring conventions](../codebase/CONVENTIONS.md) and [integration boundaries](../codebase/INTEGRATIONS.md) |
| How does a requirement become a verified change? | [Your first requirement](../getting-started/first-requirement.md), [delivery flow](../flow/index.md) and [verification and evaluation](../codebase/TESTING.md) |
| Which guarantees should I **not** infer? | [Operating limits](../codebase/CONCERNS.md) |
