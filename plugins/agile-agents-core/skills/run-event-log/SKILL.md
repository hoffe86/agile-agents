---
name: run-event-log
description: >-
  Dev-lead-only append-only JSONL telemetry for phase boundaries, significant
  tool calls, gates and completion. Supplements canonical sentinel hand-offs.
metadata:
  applies_to: all
---

# run-event-log

Structured, append-only telemetry that runs **alongside** (never replaces) the sentinel-block hand-off (`IMPLEMENTATION COMPLETE`, `INFRASTRUCTURE COMPLETE`, `ARCHITECTURE DESIGN COMPLETE`, `REVIEW COMPLETE`).

## File layout

```
.copilot-runs/
└── <run-id>/                      # UUIDv7 minted by dev-lead at run start
    └── events.jsonl               # one JSON object per line, append-only
```

- One file per run. No rotation, no rewriting.
- `<run-id>` is a **UUIDv7** (time-ordered) minted once by `dev-lead` and propagated to every sub-agent via the hand-off prompt.
- Default base directory is `.copilot-runs/` relative to repo root. Override with `COPILOT_RUNS_DIR` env var.

## Event schema

The authoritative schema is `references/event-schema.json` (JSON Schema Draft 2020-12).
Narrative companion with examples per event type: `references/event-types.md`.

Every event has these required fields:

| field        | type    | notes                                                          |
| ------------ | ------- | -------------------------------------------------------------- |
| `schema_version` | integer | `2` for events emitted at or after 2026-10-05T21:12:21.000Z UTC |
| `timestamp`  | string  | non-decreasing ISO 8601 UTC, millisecond precision, `Z` suffix |
| `run_id`     | string  | UUID minted by `dev-lead` at run start                         |
| `agent`      | string  | always `dev-lead`; workers never emit events |
| `phase`      | string  | supervisor stage or delegated role window (e.g. `research`, `coding`, `review-lead`) |
| `event_type` | enum    | `run_start` / `run_complete` / `phase_start` / `phase_complete` / `tool_call` / `gate_check` / `handoff_received` / `error` |

Common optional fields: `correlation_id`, `parent_event_id`, `outcome`, `duration_ms`, `tool_name`, `args_summary`, `error_kind`, `payload`. Event-specific required fields and cost-summary shapes are defined in the schema; there are deliberately **no** top-level token or cost fields.

The payload is a closed contract, not an extension bag: `run_start` accepts
`requirement_summary` and `profile_loaded`; `run_complete` accepts only
`termination_reason` and the supported `cost_summary`; `gate_check` accepts
`gate`, `applicability`, and `reason`; `handoff_received` accepts `from_agent`
and `sentinel`; `error` accepts a short `message`. Other event types do not
carry payloads. Measured usage retains only the collector's declared fields,
metric buckets, and bounded cap diagnostics. Unknown fields are rejected by
both emitters and the trajectory checker.

The v2 schema has a versioned `$id` and the trajectory validator enforces its UTC
cutoff. Existing append-only logs are archived byte-for-byte; do not rewrite or
backfill them. Unversioned historical events are not current v2 compliance evidence.
The v2 reader retains retired worker identities for historical records; new
events use the current roster. Peer lens reports remain inside `review-lead`'s
window, not separate worker hand-offs to `dev-lead`.

## Who emits what

**`dev-lead` emits everything.** Only the supervisor loads this skill; its
non-overlapping phase windows attribute measured usage (`cost-budget`).

1. **`run_start`** — first event in the file. **`run_complete`** — last.
2. **On phase entry / exit** — `phase_start`, then `phase_complete` with
   `outcome=success|fail|partial`. These two are load-bearing: they are the windows that
   attribute measured token usage to a phase, so a missing `phase_start` silently drops
   that phase's usage into `unattributed`.
3. **On a gate result** — `gate_check` with `payload.gate` and `outcome`, including the cost gate.
4. **On any caught failure** — `error` with `error_kind` and a short `payload.message`.

**Worker identity is data, not event ownership.** Put a delegated role in `phase`
while that worker runs, then identify the completed worker in
`handoff_received.payload.from_agent` with its sentinel. Never set event `agent` to
a worker.

**Never invent token or cost fields.** The final
`run_complete.payload.cost_summary` contains either the unmodified JSON result from
`cost-budget/scripts/collect-usage.py` with its source, or an explicit
`unavailable` / `disabled` state and reason. If USD has no configured rate, use
`status=unmetered`, preserve the measured usage object, and keep `usd=null` with
`usd_basis=not-metered`. A failed collection is not zero usage.

## How to emit

Use the helper scripts so you don't hand-craft JSON:

- PowerShell: `scripts/emit-event.ps1`
- bash: `scripts/emit-event.sh`

Both validate required fields per `event_type`, stamp `timestamp` with current UTC (clamped to the last event if the system clock moves backward), append one JSON line to `${COPILOT_RUNS_DIR:-.copilot-runs}/<run-id>/events.jsonl`, and create the parent directory if missing. A per-run exclusive lock serializes timestamp selection and append across concurrent emitters; an emitter fails closed if it cannot acquire the lock within 10 seconds. If forcibly terminated while holding the lock, remove the leftover `events.jsonl.lock` only after confirming no emitter is active.

Example (PowerShell, `dev-lead` closes a delegated `coding` role window):

```powershell
.\scripts\emit-event.ps1 `
  -RunId  $env:COPILOT_RUN_ID `
  -Agent  dev-lead `
  -Phase  coding `
  -EventType phase_complete `
  -Outcome success `
  -DurationMs 184000
```

Example (bash, same supervisor-owned event):

```bash
./scripts/emit-event.sh \
  --run-id "$COPILOT_RUN_ID" \
  --agent dev-lead \
  --phase coding \
  --event-type phase_complete \
  --outcome success \
  --duration-ms 184000
```

## Privacy & redaction rules

The event log will be reviewed by humans and may end up in audit packages. Therefore:

- **Never** log secrets, API keys, connection strings, tokens, or passwords. Not even in `args_summary` or `payload`.
- **Never** log full file contents. Use a path + line range or a 1-line summary.
- **Never** log PII (names, emails, project-confidential identifiers) unless the user explicitly requested it in `solution-profile.yaml`.
- The emitters and trajectory checker reject common credential, email, and phone-like patterns in persisted strings. This is a fail-closed guard for recognizable cases, **not a comprehensive secret or PII detector**; minimize and redact content before passing it to an emitter.
- For projects where `compliance_security.data_classification = restricted`, **hash file paths** (SHA-256, first 12 hex chars) before logging them in `args_summary` or `payload`. This preserves uniqueness for analysis without leaking project structure.
- `args_summary` is capped at 200 characters — truncate, don't omit.
- The event log is **append-only**. Never delete or rewrite past events. If you logged something sensitive by mistake, surface it to the user in a `## Trade-offs` block; do not try to scrub the file.

## Common mistakes to avoid

- Don't emit overlapping phase windows or a `phase_start` without its matching `phase_complete` — analysis and usage attribution require ordered, non-overlapping pairs.
- Don't forget `run_id` — events without it can't be correlated and are effectively garbage.
- Don't log a `tool_call` for every micro-read — only for calls that cost tokens, take >1s, or mutate state.
- Don't try to "tidy" or rewrite the JSONL after the fact. Append-only.
- Don't replace the sentinel block — emit the JSON event **and** print the sentinel.