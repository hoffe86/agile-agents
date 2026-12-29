# When a run reaches its budget

The budget measures **engineering usage**, not application hosting costs.
It checks completed phase windows, not live credit consumption; concurrent
specialists can overrun a cap before the next checkpoint.

## What gets measured

`dev-lead` loads `cost-budget` at intake and calls its collector after each
closed phase and at completion. **Only measured AIU gates a run.** Tokens are
informational; USD is unmetered. Unset caps are omitted: usage is still
reported, but that scope is uncapped.

| Profile field under `cost_envelope` | Compared with |
|---|---|
| `max_aiu_per_run` | Measured AI units (AIU) for the whole run. |
| `max_aiu_per_phase` and `max_aiu_per_phase_overrides` | AIU accumulated for the **named** phase, using its override if present, otherwise the default. Returning to that phase does not reset it. |
| `max_minutes_per_run` | Planning information only. It is not a timeout; concurrent call durations are not elapsed wall time. |

Direct authorship uses `implement`; delegated authors use role windows such as
`coding`. Contributions share `research`/`plan`; review lenses share
`review-lead`. Overrides require a corresponding window.

## Where the budget data comes from

| Input | Source | What the collector uses |
|---|---|---|
| **Usage** | The Copilot CLI writes model-call rows to the SQLite table `assistant_usage_events`, by default in `~/.copilot/session-store.db`. The collector opens it **read-only**. `--store` can select another store; otherwise `COPILOT_SESSION_STORE` overrides the default path. | Select rows for `--session-id` (defaults to `COPILOT_AGENT_SESSION_ID`). Use each row's `created_at`, `input_tokens`, `output_tokens` and `total_nano_aiu`. Total tokens are input plus output; AIU is summed nano-AIU divided by one billion. Reasoning and cache-read tokens are reported separately, not added again. |
| **Run and phase boundaries** | The lead persists the UTC `timestamp` of its `run_start` event as `run_started_at`. The run's `events.jsonl` supplies the timestamps of named `phase_start` / `phase_complete` pairs. | `--since` includes rows with `created_at` **at or after** `run_started_at`. `--event-log` assigns those rows to phases; it does not replace the run filter. Rows outside all phase windows still count toward the run total as unattributed usage. |
| **Limits and policy** | The consuming repository's `.github/solution-profile.yaml` → `cost_envelope`. | The lead passes configured AIU caps to the collector. It reads the returned warnings/breaches and applies `stop_on_breach` itself. The profile contains **limits**, not observed spend. |

Phase attribution includes the opening timestamp and excludes the closing one,
using `created_at`, not call duration. Retry/resume keeps the **original UTC
run start**. A valid empty window can report zero; unreadable stores or invalid
timestamps report **unavailable**, never invented zero.

## How the checkpoint decides

![A closed phase is measured against configured run and phase caps. Uncapped usage is reported without a budget verdict; missing telemetry warns without a pass; a measured breach stops by default and requires a human decision.](../assets/budget-checkpoint.png)

[Editable budget diagram](../assets/budget-checkpoint.drawio)

| Collector result | Lead's action |
|---|---|
| **Below 80%** of every positive cap | Continue. Record the measured result. |
| **At least 80%, below 110%** of a positive cap, with no breach | Report a warning and continue. Reaching exactly 100% is a warning, not yet the stop threshold. |
| **At least 110%** of any positive cap (exit `2`) | Record the breached metric, limit, actual and phase if applicable. With `stop_on_breach: true` (default), halt; the human can accept an overrun, change the allowance, or split the scope. With an explicit `false`, report the breach and continue. No automatic retry. |
| **Unavailable telemetry or invalid metering configuration** (exit `3`) | Warn, record the reason and continue without claiming cost verification. This is **neither a pass nor a measured breach**; do not invent zero usage. |

Each phase cap applies even when the run has capacity. An explicit **zero**
cap permits zero usage only; any positive usage breaches it.

`enabled: false` means disabled, not passed. A missing envelope blocks only
`solution_context.solution_type: customer`; other or absent types warn and
continue ungated. `run_complete` carries the result or explicit
unavailable/disabled state. Budget exceptions approve no plan, deployment or PR.

## Which script does what?

The lead calls [`emit-event.sh`](../../plugins/agile-agents-core/skills/run-event-log/scripts/emit-event.sh)
or [`emit-event.ps1`](../../plugins/agile-agents-core/skills/run-event-log/scripts/emit-event.ps1)
for `run_start` and each phase pair. The emitter appends validated timestamps to
`.copilot-runs/<run-id>/events.jsonl`; it neither measures usage nor stops workers.
After closing a window, call
[`collect-usage.py`](../../plugins/agile-agents-core/skills/cost-budget/scripts/collect-usage.py).
Here `cost_skill_dir` is the loaded skill directory, `events` the run log, and
caps come from the profile. For a run cap only:

```sh
python "$cost_skill_dir/scripts/collect-usage.py" \
  --since "$run_started_at" --event-log "$events" \
  --max-aiu "$run_aiu_cap"
```

Omit unset caps, not explicit zero. For a phase cap add **both**
`--phase "$closed_phase"` and `--max-phase-aiu "$phase_aiu_cap"`; otherwise omit
both. Passing only one exits `3` before run-cap checks.
Successful JSON contains totals, attribution, warnings and breaches; attach it
unaltered to `run_complete`, or report unavailable/disabled explicitly.

**Sources:** [budget policy](../../plugins/agile-agents-core/skills/cost-budget/SKILL.md),
[collector implementation](../../plugins/agile-agents-core/skills/cost-budget/scripts/collect-usage.py),
[event contract](../../plugins/agile-agents-core/skills/run-event-log/references/event-schema.json),
[budget decision](../adr/0004-cost-envelope-thresholds-and-stop-on-breach.md).
