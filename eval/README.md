# Evaluation

Evaluation has three separate responsibilities. Their results are not interchangeable.

| Responsibility | Tool / location | What the evidence means |
|---|---|---|
| Offline trace scoring | DeepEval, [`deepeval/`](deepeval/README.md) | Coverage of operator-supplied skill identities in existing Copilot JSONL traces; diagnostic, not harness quality |
| Deterministic process checks (L0) | [`pipeline/trajectory/`](pipeline/trajectory/README.md) | Conformance of a harness event log to its RPI ordering, gates and telemetry contracts |
| Skill evaluation | Waza, [`skills/`](skills/README.md) | Offline hygiene and a manual current-core outcome check; historical efficacy experiment |

The [DeepEval decision](../docs/adr/0015-deepeval-for-pipeline-evaluation.md)
records the trace scorer's origin; invocation grading is not an active workflow.
[Waza evaluates skills](../docs/adr/0014-skill-evaluation-with-waza.md);
[L0 process checks](../docs/adr/0008-layered-evaluation-strategy.md) remain
independent. Synthetic checks verify infrastructure, not Copilot's loading behavior.

## Pipeline scoring and boundaries

The offline scorer uses pinned DeepEval 4.1.8 `ToolCorrectnessMetric` on existing
logs. It launches no agents/models and executes no recorded commands/artifacts.
Matching all expected identities scores 1.0; omissions score fractional coverage
or 0. Invalid inputs/environment errors stay separate from measured failures.

Invocation proves neither successful completion, correct use, acceptance nor
authenticated harness performance. Synthetic fixtures prove scoring wiring only.
Only custom-eval provides live end-to-end runs; these are **not OS-sandboxed**
([isolation work](https://github.com/hoffe86/agile-agents/issues/22)).
The offline scorer's legacy/live options are not aliases for live execution.

The cold-start regression allows trusted CPython Windows version probing and
urllib3's loopback IPv6 capability bind. It rejects external/DNS access, other
process/bind attempts and recorded-command execution. This verifies the
exercised path, not OS isolation or zero subprocess/socket operations.
See the [offline boundary](deepeval/README.md#offline-boundary).

## Code and data ownership

[`python/agile_eval/`](python/agile_eval/) uses one `eval/python` import root,
without shadowing third-party `deepeval`. The adapter parses/validates traces;
reporting discovers, scores and sanitizes; the offline helper guards
telemetry/configuration and fails on model calls. `deepeval/` owns the entrypoint,
locked dependencies and scorer tests.

[`pipeline/custom-eval/`](pipeline/custom-eval/README.md) has ten live tasks.
`agile_eval.custom_eval` stages each task, drives dev-lead through Copilot CLI,
then scores plan gates, delegation and forbidden reviewer workflows against
`expectations.yaml`. Commands check build/test/render criteria; an optional model
judge assesses the remaining captured diff. Missing tools yield `UNVERIFIED`,
not failure. Simulated approval blocks because CLI transport cannot verify its
request; it never substitutes for the real harness's human gate.
[`pipeline/swe-bench-subset/`](pipeline/swe-bench-subset/README.md) retains a
25-instance manifest, not an installed dataset or an executable suite.
The [outcome rubric](pipeline/scoring-rubric.md) records how acceptance evidence is
interpreted; the custom-eval scorer implements it.

[`baselines.md`](baselines.md) preserves historical measurements and limitations,
never current scores. `pipeline/runs/` holds gitignored local summaries/artifacts.

### Retained run provenance

Historical rows and retained summaries without a trusted provenance binding remain
**legacy/unattributed**, not reproducibility evidence. Do not backfill them with
today's revision, input hashes or requested model identities. Historical sidecars
and hashes, where present, are unsigned integrity metadata—not independent proof
of the executing runtime or model. The retired provenance tooling is not an active
verification API. The current offline scorer measures supplied trace contents;
it does not authenticate historical runs or grant outcome credit. These limits
preserve the classifications and numbers in [`baselines.md`](baselines.md).

## Commands and CI

Installation, CLI arguments, result schema, exit codes and test commands are in
[`deepeval/README.md`](deepeval/README.md). The active scoring command is:

```bash
python eval/deepeval/report_skill_usage.py path/to/existing/logs --score --expect-skill architecture-decision-records --output eval/pipeline/runs/skill-usage-summary.json
```

### CI

The [skill workflow](../.github/workflows/eval-skills.yml) runs
dependency/runtime contract checks and the Waza skill checks. L0 retains its
own [trajectory workflow](../.github/workflows/eval-pipeline-trajectory.yml).
No scoring demonstration grants live-execution readiness or L2 outcome credit.
