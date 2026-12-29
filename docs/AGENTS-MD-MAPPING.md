# Generated agent context

## Why both files exist

- **`.github/solution-profile.yaml`** is the authoritative, typed operational
  configuration. Agents read it; missing required fields block delivery.
- **`AGENTS.md`** is its portable, vendor-neutral projection, combined with
  agent and skill frontmatter. Never edit it by hand.

## Mapping table

| `solution-profile.yaml` field | `AGENTS.md` section |
|------|------|
| `identity.project_name` | `# AGENTS.md — <name>` header + `## Project context` |
| `identity.default_branch` | `## Project context` → Default branch |
| `documentation.platform` | `## Project context` → Documentation (platform) |
| `documentation.location` | `## Project context` → Documentation |
| `backlog.platform` | `## Project context` → Backlog platform |
| `backlog.branch_naming` | `## Project context` → Branch naming |
| `backlog.commit_convention` | `## Project context` → Commit convention |
| `tech_stack.primary_languages[]` | `## Project context` → Primary language(s) |
| `ai_copilot.active_agents[]` | filter for `## Agents` (only listed agents render) |
| `ai_copilot.mandatory_skills[]` | `## Skills` → Mandatory-load skills |
| `cost_envelope.*` (referenced) | `## Cost & evaluation` → pointer back to profile |
| `eval/` directory presence | `## Cost & evaluation` → Evaluation harness link |

The per-agent description, tools, and sub-agent list come from each
agent's YAML frontmatter; the skill catalog comes from `<skill>/SKILL.md`.
The [generation guide](../plugins/agile-agents-core/skills/solution-profile-interview/references/generation.md)
defines source-directory selection.

## Re-generation policy

Implementations and template belong to
[`solution-profile-interview`](../plugins/agile-agents-core/skills/solution-profile-interview/);
this repository's `.ps1` and `.sh` scripts are thin wrappers.
For consumers, resolve the loaded skill's script and pass `-RepoRoot` /
`--repo-root` for the checkout, never the installed plugin.
The [generation guide](../plugins/agile-agents-core/skills/solution-profile-interview/references/generation.md)
covers runtimes, explicit paths and source selection.

Bootstrap approval and canvas Save cover both profile and derived guidance.
Hand-maintained instructions are never overwritten. Generation failure is
reported; the canvas keeps the saved profile and offers a retry.

Regenerate after profile, agent-frontmatter or skill-frontmatter changes.
From this repository, use one runner:

```powershell
./scripts/generate-agents-md.ps1
```

```bash
./scripts/generate-agents-md.sh
```

Agents and skills are sorted alphabetically; the generated date is UTC.

## Compatibility notes

The [AGENTS.md convention](https://agents.md) provides portable context where
supported. It does not replace native agent definitions, prove automatic
loading or register tools. Client support and delivery remain host-specific.

## What goes where (decision guide)

- Typed operational facts and constraints: profile and its schema/comments.
- Role prose and hand-off contracts: the owning agent or skill.
- Portable hints without a profile field: the skill's
  `references/agents-md-template.md`; document new tokens in `## Tokens`.
- Generated output: regenerate, never hand-edit.

## Out-of-scope for the generator

Skill conformance and upstream synchronization are separate.
The generator does not update [vendored content](../plugins/VENDORED.md).

## CI synchronization

The [sync workflow](../.github/workflows/agents-md-sync.yml) checks the committed
[root guidance](../AGENTS.md) when profile, definitions or generator sources
change. It rejects drift except for the generated-date line, checks Bash and
PowerShell parity, audits references and supports manual dispatch.
Downstream repositories can apply the same regeneration-and-diff check.
