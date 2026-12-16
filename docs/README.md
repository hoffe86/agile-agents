# Documentation

Read the [documentation website](https://hoffe86.github.io/agile-agents/) or
use the guides below.

## Guides

- **Introduction** — [overview](introduction/index.md),
  [concepts and roles](introduction/concepts.md),
  [capabilities and limitations](introduction/capabilities.md)
- **Getting started** — [overview](getting-started/index.md),
  [installation](getting-started/installation.md),
  [bootstrap](getting-started/bootstrap.md),
  [first requirement](getting-started/first-requirement.md)
- **Flow** — [overview](flow/index.md), [research](flow/research.md),
  [plan and approvals](flow/plan.md), [implement](flow/implement.md),
  [review and completion](flow/review.md), [hand-offs](flow/handoffs.md),
  [budget checkpoints](flow/budget.md)
- **Evaluation** — [evidence and limits](../eval/README.md),
  [custom-eval inputs](../eval/pipeline/custom-eval/README.md)

## Reference

- [Plugin architecture](codebase/ARCHITECTURE.md) and
  [agent and skill guide](codebase/STRUCTURE.md)
- [Runtime and tools](codebase/STACK.md), [conventions](codebase/CONVENTIONS.md),
  [integrations](codebase/INTEGRATIONS.md), [verification](codebase/TESTING.md)
  and [operating limits](codebase/CONCERNS.md)
- [Customization ownership, activation and rollback](customization-ownership.md)
- [Generated AGENTS mapping](AGENTS-MD-MAPPING.md) and [architecture decisions](adr/)
- [Repository overview and commands](../README.md) and [site maintenance](site/README.md)

## Solution-profile canvas

The optional canvas edits the active solution's profile in supported hosts.
Edits remain session drafts until the user approves the exact diff and saves.
Profile commands never run in the canvas.

The [canvas guide](solution-profile-canvas.md) covers setup, editing and navigation,
validation, themes and MVVM architecture, draft recovery, generated guidance,
host integration and asset packaging.
