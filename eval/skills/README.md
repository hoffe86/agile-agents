# `eval/skills/` — the S-layer

Grades **skill artifacts** ([ADR 0014](../../docs/adr/0014-skill-evaluation-with-waza.md)),
separately from **runs** ([ADR 0008](../../docs/adr/0008-layered-evaluation-strategy.md)).
A perfect artifact score does not prove correct pipeline behavior.

Runner: [`microsoft/waza`](https://github.com/microsoft/waza) (MIT).
It evaluates `SKILL.md` using `copilot-sdk` or `mock`; models use a Copilot
subscription, not Azure/Foundry.

| Tier | Directory | Grades | Cost | Gates? |
|---|---|---|---|---|
| Hygiene | `scripts/` | frontmatter, token ratchet, instructions drift | free | yes — deterministic and offline |
| Outcome | [`outcome/plan/`](outcome/plan/) | plan artifact for one data-feasibility scenario | model | manual, not an A/B comparison |
| **S2** | [`s2-efficacy/`](s2-efficacy/) | historical A/B attempt | 2× model | not runnable against current core; isolation also required |

Only hygiene runs in the [`Eval · skills`](../../.github/workflows/eval-skills.yml)
workflow. Token size and the coverage inventory are not skill-quality results.

Routing/invocation are host behavior, not artifact quality. Deterministic
phase-gate checks live in `scripts/tests/`.

## Running each tier

```powershell
# Free, offline, no auth. CI runs this alongside frontmatter and drift checks.
./scripts/check-skill-tokens.ps1

# Manual, model-backed outcome check, run from the repository root.
waza run eval/skills/outcome/plan/eval.yaml --no-update-check
```

The outcome suite injects `plan` and checks its output, not selection/invocation.
It sends skill text and a synthetic prompt to the configured model provider;
run only where disclosure is permitted. Patterns check ownership, dependencies,
criterion mapping, approval and acceptance markers, not full semantic quality
or improvement over a baseline.

The fixture explicitly enables data science and its agent, unlike this
repository's profile. Research/Implement have no outcome suites. Coverage and
Waza full/partial labels describe suite structure, not execution or quality.

The remaining technical S2 suite requires its absent consumer target and a
verified isolated baseline. Custom-eval uses its own minimal explicit inputs,
not a skill library. See [ownership](../../docs/customization-ownership.md).

## Historical findings before retirement

- **S0** — 14/61 skills covered, routing 30/35. Flagged 3 "false triggers" where one
  skill looked likely to answer for another.
- **S1** — tested two of those three against ground truth. **Both were heuristic
  artifacts**: the agent routed correctly. More importantly, on one task it completed the
  work perfectly while invoking **no skill at all**.
- **S2** — attempted; blocked on environment isolation, not credits.

These observations are historical, not evidence about the current phase skills.

## The trap to remember

S2's first run reported *"skills have negative/neutral impact (100.0% vs 100.0%)"* — a
believable number that was pure artifact, because the skills-stripped pass had the skill
too. **A contaminated baseline does not error.** Before trusting any A/B delta, confirm
the control pass invoked nothing.
