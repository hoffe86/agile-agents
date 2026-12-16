# Agile Agents

The **Agentic Agile Harness** guides prepared requirements through
**Research → Plan → Implement → Review** in GitHub Copilot CLI, using specialist
agents, technology-neutral skills, human approval and independent checks.
Implementation specialists also handle standalone fixes and adjustments,
including follow-up work after factory delivery.

**[Documentation website](https://hoffe86.github.io/agile-agents/)** ·
[Guides and reference](docs/README.md)

## Install

Install core:

```shell
copilot plugin marketplace add hoffe86/agile-agents
copilot plugin install agile-agents-core@agentic-universe
```

For factory delivery with `dev-lead`, bootstrap from your solution root:

```shell
copilot --agent agile-agents-core:bootstrapper
```

Ask it to set up the harness. It discovers existing guidance and commands,
asks for missing facts, and writes the profile with your approval.
See [installation and prerequisites](docs/getting-started/installation.md),
[bootstrap](docs/getting-started/bootstrap.md) and the
[first requirement](docs/getting-started/first-requirement.md).

## What you get

Core provides 12 agents and 28 repository-scope skills:

| Group | Agents |
|---|---|
| Supervisor | `dev-lead` |
| Engineering (author or independent peer) | `architect`, `coding`, `infrastructure` |
| Analysis | `data-scientist` |
| Review coordination and dedicated lenses | `review-lead`, `security-reviewer`, `test-reviewer`, `data-reviewer` |
| Support | `backlog-manager`, `bootstrapper`, `capability-scout` |

See [concepts and roles](docs/introduction/concepts.md) and the
[agent and skill guide](docs/codebase/STRUCTURE.md) for responsibilities.

The optional [`agentic-persona`](https://github.com/hoffe86/agentic-persona)
plugin is independent and not required by core.
[Customization ownership](docs/customization-ownership.md) covers activation and rollback.

## How it works

`dev-lead` checks the profile, researches the requirement and plans for human
approval. It then authors approved tasks or delegates them. Authors own their
tests; deterministic checks precede [fresh, read-only peer review](docs/flow/review.md#calling-an-engineering-peer).
`capability-scout` proposes improvements but never adopts them.

For a bounded adjustment, start a specialist directly:

```shell
copilot --agent agile-agents-core:coding
```

Standalone work needs no factory run or mandatory profile setup. Specialists
honor repository constraints, run task-relevant checks and report limitations.
They may hand bounded work to colleagues, such as IaC changes to `infrastructure`,
without starting the factory. See [standalone specialist work](docs/flow/implement.md#standalone-specialist-work).
An active factory assignment retains its coordinator and gates.

Creating a pull request requires separate user approval. Merging or closing a
pull request, rewriting shared history and production deployment are human-only.
See the [flow](docs/flow/index.md), [approvals](docs/flow/plan.md) and
[completion](docs/flow/review.md) contracts.

## Solution profile

`.github/solution-profile.yaml` records the stack, tracker, gate commands and
cost envelope. `bootstrapper` prepares it; `dev-lead` requires six fields before
delivery. Supported hosts offer an optional
[Solution profile canvas](docs/solution-profile-canvas.md).
[AGENTS.md](AGENTS.md) is generated, never hand-edited.

## Evaluation and development

[Evaluation](eval/README.md) covers recorded skill usage (DeepEval), process
conformance (trajectory checks), skill outcomes (Waza) and their evidence limits.
Live end-to-end RPI evaluation requires verifiable approval transport.

Follow the [contributor instructions](.github/copilot-instructions.md).
Checks require the locked [DeepEval environment](eval/deepeval/README.md#install-and-verify),
PowerShell, Node.js 24, npm 12 and the site's locked dependencies:

```shell
npm ci --prefix docs/site --ignore-scripts --no-audit --no-fund
python scripts/run-repo-checks.py lint
python scripts/run-repo-checks.py unit
pwsh -NoProfile -File scripts/check-skill-tokens.ps1
```

The [full profile gate](plugins/agile-agents-core/skills/test-bar-gate/SKILL.md)
also checks configured startup. This repository has no smoke target, so startup
remains unverified.
See [verification](docs/codebase/TESTING.md) and
[site maintenance](docs/site/README.md) for setup and limits.

## License

[MIT](LICENSE). Vendored skills retain their upstream licenses; see
[plugins/VENDORED.md](plugins/VENDORED.md). Bundled canvas dependencies retain their
[licenses and notices](plugins/agile-agents-core/extensions/solution-profile/vendor/).
