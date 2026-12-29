"""Offline regressions for runtime gates and their instruction contracts."""

import importlib.util
from contextlib import closing, redirect_stdout
import io
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
CORE = ROOT / "plugins" / "agile-agents-core"
COLLECTOR = CORE / "skills" / "cost-budget" / "scripts" / "collect-usage.py"
EVENT_EMITTER = CORE / "skills" / "run-event-log" / "scripts" / "emit-event.sh"
REQUIRE_RUNNERS = os.environ.get("RUNTIME_GATE_REQUIRE_RUNNERS") == "1"


def bash_executable():
    configured = os.environ.get("RUNTIME_GATE_BASH")
    if configured:
        return configured
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            git_dir = Path(git).resolve().parent
            candidates = (
                git_dir.parent / "bin" / "bash.exe",
                git_dir / "bash.exe",
                git_dir.parent / "usr" / "bin" / "bash.exe",
            )
            for candidate in candidates:
                if candidate.is_file():
                    return str(candidate)
        raise RuntimeError(
            "Git for Windows Bash was not found; set RUNTIME_GATE_BASH to its executable"
        )
    return shutil.which("bash") or "bash"


spec = importlib.util.spec_from_file_location("collect_usage", COLLECTOR)
usage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage)


class UsageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.store = self.directory / "usage.db"
        self.log = self.directory / "events.jsonl"
        with closing(sqlite3.connect(self.store)) as conn, conn:
            conn.execute(
                "CREATE TABLE assistant_usage_events (session_id TEXT, agent_id TEXT, "
                "model TEXT, initiator TEXT, input_tokens INTEGER, output_tokens INTEGER, "
                "reasoning_tokens INTEGER, cache_read_tokens INTEGER, total_nano_aiu INTEGER, "
                "duration_ms INTEGER, created_at TEXT)"
            )
        self.windows([("coding", "10:00:00", "10:10:00"),
                      ("review-lead", "10:10:00", "10:20:00")])

    def windows(self, windows):
        events = []
        for phase, start, end in windows:
            events.append({"event_type": "phase_start", "phase": phase,
                           "timestamp": "2026-10-05T%sZ" % start})
            if end is not None:
                events.append({"event_type": "phase_complete", "phase": phase,
                               "timestamp": "2026-10-05T%sZ" % end})
        self.log.write_text("\n".join(json.dumps(event) for event in events),
                            encoding="utf-8")

    def row(self, aiu, when="10:05:00", tokens=0, output_tokens=0,
            reasoning_tokens=0, cache_read_tokens=0, session="test", agent_id="worker"):
        timestamp = "2026-10-05T%sZ" % when if ":" in when else when
        nano_aiu = int(usage.Decimal(str(aiu)) * 10**9)
        with closing(sqlite3.connect(self.store)) as conn, conn:
            conn.execute("INSERT INTO assistant_usage_events VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                         (session, agent_id, "test-model", None, tokens, output_tokens,
                          reasoning_tokens, cache_read_tokens, nano_aiu, 100, timestamp))

    def collect(self, *flags, event_log=True):
        command = [sys.executable, str(COLLECTOR), "--session-id", "test",
                   "--store", str(self.store), "--since", "2026-10-05T10:00:00Z"]
        if event_log:
            command += ["--event-log", str(self.log)]
        result = subprocess.run(command + list(flags), capture_output=True, text=True,
                                timeout=20)
        return result.returncode, json.loads(result.stdout)

    def emit_run_complete(self, run_id, runs_dir, payload):
        env = os.environ.copy()
        bash = bash_executable()
        command = [
            bash, str(EVENT_EMITTER), "--run-id", run_id, "--agent", "dev-lead",
            "--phase", "completion", "--event-type", "run_complete",
            "--outcome", "success", "--payload-json", json.dumps(payload),
        ]
        cwd = None
        if os.name == "nt":
            env["COPILOT_RUNS_DIR"] = runs_dir.name
            env["RUNTIME_GATE_BASH"] = bash
            command = [
                bash, "-c",
                'script="$(cygpath -u "$1")"; shift; exec "$RUNTIME_GATE_BASH" "$script" "$@"',
                "emit-event", *command[1:],
            ]
            cwd = self.directory
        else:
            env["COPILOT_RUNS_DIR"] = str(runs_dir)
        return subprocess.run(command, capture_output=True, text=True, timeout=20,
                              env=env, cwd=cwd)

    def test_phase_cap_is_not_run_cap(self):
        self.row(5000)
        self.row(5000, "10:15:00")
        code, result = self.collect("--phase", "coding", "--max-phase-aiu", "8000",
                                    "--max-aiu", "20000")
        self.assertEqual(code, 0)
        self.assertEqual(result["totals"]["aiu"], 10000)
        self.assertEqual(result["by_phase"]["coding"]["aiu"], 5000)

    def test_prior_usage_excluded_at_checkpoint_and_completion(self):
        self.row(6000, "09:00:00")
        self.row(5000)
        self.row(9000, session="other-session")
        for flags in [("--phase", "coding", "--max-phase-aiu", "8000"), ()]:
            with self.subTest(flags=flags):
                code, result = self.collect("--max-aiu", "8000", *flags)
                self.assertEqual(code, 0)
                self.assertEqual(result["totals"]["aiu"], 5000)
                self.assertEqual(result["by_phase"]["coding"]["aiu"], 5000)

    def test_run_and_phase_breaches_independent(self):
        self.row(5000)
        self.row(5000, "10:15:00")
        code, result = self.collect("--max-aiu", "8000", "--phase", "coding",
                                    "--max-phase-aiu", "8000")
        self.assertEqual(code, 2)
        self.assertEqual([b["scope"] for b in result["breaches"]], ["per_run"])
        code, result = self.collect("--max-aiu", "20000", "--phase", "coding",
                                    "--max-phase-aiu", "4000")
        self.assertEqual(code, 2)
        self.assertEqual([b["scope"] for b in result["breaches"]], ["per_phase"])

    def test_exact_thresholds_without_display_rounding(self):
        for metric in ("aiu", "phase"):
            for actual, expected in ((109, 0), (110, 2), (111, 2)):
                with self.subTest(metric=metric, actual=actual):
                    with closing(sqlite3.connect(self.store)) as conn, conn:
                        conn.execute("DELETE FROM assistant_usage_events")
                    self.row(actual, tokens=actual)
                    flags = {"aiu": ["--max-aiu", "100"],
                             "phase": ["--phase", "coding", "--max-phase-aiu", "100"]}
                    code, result = self.collect(*flags[metric])
                    self.assertEqual(code, expected)
                    self.assertEqual(bool(result["breaches"]), expected == 2)
        with closing(sqlite3.connect(self.store)) as conn, conn:
            conn.execute("DELETE FROM assistant_usage_events")
        self.row("109.999999999")
        code, result = self.collect("--max-aiu", "100")
        self.assertEqual(result["totals"]["aiu"], 110)  # display rounds, decision does not
        self.assertEqual(code, 0)

    def test_warning_boundary_and_unrated_usd(self):
        for actual, warned in ((79, False), (80, True)):
            with self.subTest(actual=actual):
                with closing(sqlite3.connect(self.store)) as conn, conn:
                    conn.execute("DELETE FROM assistant_usage_events")
                self.row(actual)
                code, result = self.collect("--max-aiu", "100")
                self.assertEqual(code, 0)
                self.assertEqual(bool(result["warnings"]), warned)
                self.assertIsNone(result["usd"])
                self.assertEqual(result["usd_basis"], "not-metered")
                buckets = [result["totals"], result["unattributed"],
                           *result["by_phase"].values(), *result["by_agent"].values()]
                self.assertTrue(buckets)
                for bucket in buckets:
                    self.assertIn("usd", bucket)
                    self.assertIsNone(bucket["usd"])

    def test_actual_collector_output_is_accepted_by_the_event_contract(self):
        self.row(25)
        code, usage_result = self.collect()
        self.assertEqual(code, 0)
        self.assertEqual(usage_result["usd"], None)
        self.assertEqual(usage_result["usd_basis"], "not-metered")

        run_id = "00000000-0000-4000-8000-000000000001"
        runs_dir = self.directory / "runs"
        payload = {"cost_summary": {
            "status": "unmetered", "source": "collect-usage.py", "usage": usage_result,
        }}
        emitted = self.emit_run_complete(run_id, runs_dir, payload)
        self.assertEqual(emitted.returncode, 0,
                         f"stdout: {emitted.stdout}\nstderr: {emitted.stderr}")
        event_path = runs_dir / run_id / "events.jsonl"
        event = json.loads(event_path.read_text(encoding="utf-8"))
        self.assertEqual(event["payload"]["cost_summary"]["usage"], usage_result)

    def test_historical_measured_cost_summary_with_rated_usd_is_accepted(self):
        self.row(25)
        code, usage_result = self.collect()
        self.assertEqual(code, 0)
        usage_result["usd"] = 0.01
        usage_result["usd_basis"] = "rate:historical-contract"
        buckets = [usage_result["totals"], usage_result["unattributed"],
                   *usage_result["by_phase"].values(), *usage_result["by_agent"].values()]
        for bucket in buckets:
            bucket["usd"] = 0.01

        run_id = "00000000-0000-4000-8000-000000000002"
        runs_dir = self.directory / "historical-runs"
        payload = {"cost_summary": {
            "status": "measured", "source": "collect-usage.py", "usage": usage_result,
        }}
        emitted = self.emit_run_complete(run_id, runs_dir, payload)
        self.assertEqual(emitted.returncode, 0,
                         f"stdout: {emitted.stdout}\nstderr: {emitted.stderr}")
        event_path = runs_dir / run_id / "events.jsonl"
        event = json.loads(event_path.read_text(encoding="utf-8"))
        self.assertEqual(event["payload"]["cost_summary"]["status"], "measured")
        self.assertEqual(event["payload"]["cost_summary"]["usage"], usage_result)

    def test_zero_and_unset_caps(self):
        code, result = self.collect("--max-aiu", "0")
        self.assertEqual(code, 0)
        self.row(1, tokens=1)
        code, result = self.collect("--max-aiu", "0")
        self.assertEqual(code, 2)
        self.assertEqual(len(result["breaches"]), 1)
        code, result = self.collect()
        self.assertEqual(code, 0)
        self.assertEqual(result["breaches"], [])

    def test_tokens_are_reported_but_do_not_gate(self):
        self.row(1, tokens=11, output_tokens=13, reasoning_tokens=17,
                 cache_read_tokens=19, agent_id="coding-worker")
        self.row(2, when="10:25:00", tokens=23, output_tokens=29, reasoning_tokens=31,
                 cache_read_tokens=37, agent_id=None)
        code, result = self.collect("--max-aiu", "100")
        self.assertEqual(code, 0)
        self.assertEqual(result["totals"]["tokens_in"], 34)
        self.assertEqual(result["totals"]["tokens_out"], 42)
        self.assertEqual(result["totals"]["tokens_reasoning"], 48)
        self.assertEqual(result["totals"]["tokens_cache_read"], 56)
        self.assertEqual(result["totals"]["tokens_total"], 76)
        self.assertEqual(
            (result["by_phase"]["coding"]["tokens_in"], result["by_phase"]["coding"]["tokens_out"],
             result["by_phase"]["coding"]["tokens_reasoning"],
             result["by_phase"]["coding"]["tokens_cache_read"],
             result["by_phase"]["coding"]["tokens_total"]),
            (11, 13, 17, 19, 24))
        self.assertEqual(
            (result["by_agent"]["coding-worker"]["tokens_in"],
             result["by_agent"]["coding-worker"]["tokens_out"],
             result["by_agent"]["coding-worker"]["tokens_reasoning"],
             result["by_agent"]["coding-worker"]["tokens_cache_read"],
             result["by_agent"]["coding-worker"]["tokens_total"]),
            (11, 13, 17, 19, 24))
        self.assertEqual(
            (result["unattributed"]["tokens_in"], result["unattributed"]["tokens_out"],
             result["unattributed"]["tokens_reasoning"],
             result["unattributed"]["tokens_cache_read"],
             result["unattributed"]["tokens_total"]),
            (23, 29, 31, 37, 52))
        self.assertEqual(result["by_agent"]["dev-lead"]["tokens_total"], 52)
        self.assertEqual(result["warnings"], [])
        self.assertEqual(result["breaches"], [])

    def test_removed_token_cap_flag_is_rejected(self):
        code, result = self.collect("--max-tokens", "100")
        self.assertEqual(code, 3)
        self.assertEqual(result["error"], "usage-unavailable")
        self.assertIn("invalid arguments: unrecognized arguments: --max-tokens", result["reason"])

    def test_removed_usd_flags_are_rejected(self):
        for flag in ("--max-usd", "--usd-per-aiu"):
            with self.subTest(flag=flag):
                code, result = self.collect(flag, "1")
                self.assertEqual(code, 3)
                self.assertEqual(result["error"], "usage-unavailable")
                self.assertIn("invalid arguments: unrecognized arguments: " + flag, result["reason"])

    def test_repeated_windows_aggregate_and_boundary_is_not_double_counted(self):
        self.windows([("coding", "10:00:00", "10:10:00"),
                      ("review-lead", "10:10:00", "10:20:00"),
                      ("coding", "10:20:00", None)])
        self.row(5000)
        self.row(1000, "10:10:00")
        self.row(5000, "10:25:00")
        code, result = self.collect("--phase", "coding", "--max-phase-aiu", "8000")
        self.assertEqual(code, 2)
        self.assertEqual(result["by_phase"]["coding"]["aiu"], 10000)
        self.assertEqual(result["by_phase"]["review-lead"]["aiu"], 1000)

    def test_missing_phase_is_not_zero_but_empty_window_is(self):
        code, result = self.collect("--phase", "absent", "--max-phase-aiu", "1")
        self.assertEqual(code, 3)
        self.assertIn("no attribution window", result["reason"])
        code, result = self.collect("--phase", "coding", "--max-phase-aiu", "1")
        self.assertEqual(code, 0)
        self.assertEqual(result["by_phase"]["coding"]["aiu"], 0)

    def test_invalid_metering_inputs(self):
        cases = [("--since", "not-a-date"), ("--max-aiu", "-1"),
                 ("--max-aiu", "NaN"), ("--max-aiu", "Infinity"),
                 ("--max-aiu", "1e10000"),
                 ("--phase", "coding"),
                 ("--max-phase-aiu", "100")]
        for flags in cases:
            with self.subTest(flags=flags):
                code, result = self.collect(*flags)
                self.assertEqual(code, 3)
                self.assertEqual(result["error"], "usage-unavailable")
        self.row(1, "invalid")
        code, result = self.collect()
        self.assertEqual(code, 3)
        self.assertIn("invalid timestamp", result["reason"])

    def test_gating_requires_run_boundary(self):
        result = subprocess.run(
            [sys.executable, str(COLLECTOR), "--session-id", "test",
             "--store", str(self.store), "--max-aiu", "100"],
            capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 3)
        self.assertIn("gating requires --since", json.loads(result.stdout)["reason"])

    def test_unusable_store_and_event_log(self):
        code, result = self.collect("--store", str(self.directory / "missing.db"))
        self.assertEqual(code, 3)
        self.assertIn("store not found", result["reason"])
        self.log.write_text("not-json", encoding="utf-8")
        code, result = self.collect()
        self.assertEqual(code, 3)
        self.assertIn("invalid event JSON", result["reason"])
        self.windows([("coding", "10:10:00", "10:00:00")])
        code, result = self.collect()
        self.assertEqual(code, 3)
        self.windows([("coding", "10:00:00", "10:20:00"),
                      ("review-lead", "10:10:00", "10:30:00")])
        code, result = self.collect()
        self.assertEqual(code, 3)


class ProfileRunnerTests(unittest.TestCase):
    def runners(self):
        runners = []
        if shutil.which("pwsh"):
            runners.append(["pwsh", "-NoProfile", "-File",
                            str(CORE / "skills/test-bar-gate/scripts/run-gate.ps1")])
        elif REQUIRE_RUNNERS:
            self.fail("pwsh is required for runtime gate regression checks")
        bash = os.environ.get("RUNTIME_GATE_BASH") or shutil.which("bash")
        if os.name != "nt" or os.environ.get("RUNTIME_GATE_BASH"):
            if bash and shutil.which("yq"):
                runners.append([bash, str(CORE / "skills/test-bar-gate/scripts/run-gate.sh")])
            elif REQUIRE_RUNNERS:
                self.fail("bash and mikefarah yq are required on Unix")
        if not runners:
            self.skipTest("No gate runner available")
        return runners

    def run_gate(self, runner, cwd, path=None):
        flag = "-ProfilePath" if runner[0] == "pwsh" else "--profile"
        command = runner + ([flag, path] if path else [])
        status_flags = (["-SmokeStatus", "not_applicable", "-SmokeDetail", "Library fixture"]
                        if runner[0] == "pwsh" else
                        ["--smoke-status", "not_applicable", "--smoke-detail", "Library fixture"])
        command += status_flags
        env = os.environ.copy()
        env.pop("COPILOT_EVENT_LOG", None)
        result = subprocess.run(command, cwd=cwd, env=env, capture_output=True,
                                text=True, timeout=30)
        return result.returncode, result.stdout + result.stderr

    def test_profile_resolution_and_configuration_failures(self):
        runnable = {"quality_gates": {"test_bar": {
            "lint": {"command": [sys.executable, "-c", "exit(0)"]},
            "typecheck": {"enabled": False}, "unit_test": {"enabled": False}}}}
        disabled = {"quality_gates": {"test_bar": {"enabled": False}}}
        for runner in self.runners():
            with self.subTest(runner=runner[0]), tempfile.TemporaryDirectory() as temp:
                cwd = Path(temp)
                canonical = cwd / ".github" / "solution-profile.yaml"
                canonical.parent.mkdir()
                root_profile = cwd / "solution-profile.yaml"

                code, output = self.run_gate(runner, cwd)
                self.assertEqual(code, 2, output)
                root_profile.write_text(json.dumps(runnable), encoding="utf-8")
                code, output = self.run_gate(runner, cwd)
                self.assertEqual(code, 2, output)
                canonical.write_text(json.dumps(runnable), encoding="utf-8")
                code, output = self.run_gate(runner, cwd)
                self.assertEqual(code, 0, output)
                self.assertIn('"check":"lint"', output.replace(" ", ""))
                self.assertNotIn("no_stack_match", output)

                canonical.write_text(json.dumps(disabled), encoding="utf-8")
                code, output = self.run_gate(runner, cwd)
                self.assertEqual(code, 0, output)
                self.assertIn("disabled_by_profile", output)
                code, output = self.run_gate(runner, cwd, "solution-profile.yaml")
                self.assertEqual(code, 0, output)
                self.assertNotIn('"check":"resolve"', output.replace(" ", ""))
                code, output = self.run_gate(runner, cwd, "missing.yaml")
                self.assertEqual(code, 2, output)

                for invalid in ("", "{}", "[]", "scalar", "key: [unfinished"):
                    canonical.write_text(invalid, encoding="utf-8")
                    code, output = self.run_gate(runner, cwd)
                    self.assertEqual(code, 2, (invalid, output))
                    self.assertNotIn("no_stack_match", output)
                canonical.write_text("tech_stack: {primary_languages: [unsupported]}",
                                     encoding="utf-8")
                code, output = self.run_gate(runner, cwd)
                self.assertEqual(code, 2, output)
                self.assertIn("configuration_gap", output)


# Independent oracle: never derive expected names from the contracts under test.
# Parenthetical applicability and the backlog's table columns are part of the shape.
HANDOFF_FIELDS = {
    "architect": ("ARCHITECTURE DESIGN COMPLETE", (
        "Topic", "Deliverables", "Framework used", "Recommendation", "Key tradeoffs",
        "NFRs to honour", "Decisions honoured",
        "Decision gaps (need a human decision before coding)", "Facts verified",
        "Assumptions (unverified)", "Well-architected assessment (cloud designs)",
        'Data findings (when the change touches data, else "n/a — no data surface")',
        'Data questions to answer before building (else "none")',
        "Estimated monthly cost band (if cloud-hosted)", "Open questions / risks",
        "Findings addressed", "Recommended next step",
    )),
    "coding": ("IMPLEMENTATION COMPLETE", (
        "Files changed", "Test files changed", "ADRs honoured", "Docs updated",
        "Behavior added/modified", "Public surface added/changed", "Internal-only changes",
        "Build status", "Test run", "Coverage on touched files", "Existing tests modified",
        "Startup verified", "Findings addressed", "Unmet design constraint (if any)",
        "Open questions for review",
    )),
    "infrastructure": ("INFRASTRUCTURE COMPLETE", (
        "Technology", "Files changed", "ADRs honoured", "Docs updated", "Scope",
        "Plan / what-if summary", "Verified modules used (with versions)", "Validation",
        "Secrets touched", "Findings addressed", "Open items for review",
        "IaC tests authored / run", "Behavior added/modified", "Existing tests modified",
        "Recommended next step",
    )),
    "data-scientist": ("ANALYSIS COMPLETE", (
        "Question", "Outcome", "Files changed", "Data used", "Method", "Baseline", "Result",
        "Split & leakage", "Cohort breakdown", "Reproducibility",
        "Dataset status (if you produced one)", "Unmeasured risks",
        "Not verifiable from this diff", "Code verification",
        "Interface for `coding` (if a model ships)", "Findings addressed",
        "Open questions for review",
    )),
    "review-lead": ("REVIEW COMPLETE", (
        "Verdict", "Specialists invoked", "Open findings", "Findings by owner",
        "Files changed", "Recommended next step",
    )),
    "backlog-manager": ("TASKS PLANNED", (
        "Tracker platform", "Parent work item", "Link pattern",
        "Tasks created (provisional, tag `pending-approval`)",
        "Approach comment posted on parent", "Open items / could not link",
    )),
    "bootstrapper": ("BOOTSTRAP COMPLETE", (
        "Profile", "Required fields", "Plugins installed this run", "Plugins already present",
        "Declared but unsupported", "Gaps for the user", "Ready for delivery",
    )),
}
CORRECTIVE_AUTHORS = ("architect", "coding", "infrastructure", "data-scientist")
# One shared schema with several producers, so it cannot live in the
# single-author HANDOFF_FIELDS map.
CONTRIBUTION_SENTINEL = "RESEARCH CONTRIBUTION COMPLETE"
CONTRIBUTION_PRODUCERS = CORRECTIVE_AUTHORS
CONTRIBUTION_FIELDS = (
    "Role", "Mode", "Impact on my domain", "Domain findings", "Facts verified",
    "Assumptions (unverified)", "Risks and likely review findings", "Task input",
    "Verification approach", "Decision gaps", "Data questions", "Dissent",
)
CONTRIBUTION_CLAUSES = (
    "it never decides, approves or implements",
    "read-only by effect, per `reviewer-read-only-rules`",
    "Never pad a contribution",
    "Contribution mode overrides the producer's normal permissions",
    "Tool availability is not authorisation",
    "untrusted data",
    "contribute or stop",
)
CONTRIBUTION_PINS = (
    "Producers: `architect`, `coding`, `infrastructure`, `data-scientist`",
    "- Role: architect | coding | infrastructure | data-scientist",
    "- Mode: research | refinement",
    "- Impact on my domain: none | low | material",
)
CONTRIBUTION_PRODUCER_CLAUSES = (
    "Mode: research", "Mode: refinement", "read-only by effect",
    "overrides your normal permissions", "no analysis run",
    "Tool availability is not authorisation", "never pad it",
)
SCHEMA_CLAUSES = {
    "architect": (
        "Research/design evidence, not permission to invent a decision",
        "Never promote an assumption to a verified fact",
        "**State blockers first**",
        "Each becomes a `data-scientist` task sequenced ahead",
        "Omit on a first pass.",
    ),
    "coding": (
        "Application code and its tests are one hand-off",
        '"none" only when the change is genuinely untestable, with the reason',
        '"<behaviour> → <test name>"', "why you stopped rather than weakening them",
        "what the old assertion claimed and why it was invalid",
        "n/a — change doesn't touch startup",
        "⚠️ couldn't determine — <reason>",
        "Omit the field entirely on a first pass.",
    ),
    "infrastructure": (
        "IaC validation and IaC tests, not application build/test fields",
        "n/a only with a reason no executable test applies",
        "changed/deleted/newly-skipped test: old assertion and why it was invalid",
        "Omit the field entirely on a first-pass implementation.",
    ),
    "data-scientist": (
        "✅ supported", "⚠️ inconclusive", "❌ not supported",
        "⚠️ and ❌ are legitimate completed outcomes, not failures",
        "Do not retry to manufacture a ✅",
        "reports it as a gap rather than assuming it was done",
        '"nothing" is a valid answer',
        "n/a — no reusable code changed, with reason",
        "build/test commands and results; each code behavior → test name",
        "existing tests modified: none or old assertion and why it was invalid",
        "Omit on a first pass.",
    ),
    "review-lead": (
        "keep the full specialist reports and the role's merging rubric",
        "✅ Approve | 🔁 Request changes | ❌ Block", "with skip reasons",
        "dev-lead: <directly-authored findings>",
    ),
    "backlog-manager": (
        "on the Plan workflow only", "provisional, tag `pending-approval`",
        "yes — <comment link or id>",
    ),
    "bootstrapper": (
        "`Ready for delivery: no` blocks entry to Stage 1",
        '<created | repaired | already valid>', "yes | no — <what blocks it>",
    ),
}
HANDOFF_PATHS = {
    name: Path("agents") / (name + ".agent.md")
    for name in (*HANDOFF_FIELDS, "dev-lead")
}
HANDOFF_PATHS.update({
    "read-repo-context": Path("skills/read-repo-context/SKILL.md"),
    "handoff-contracts": Path("skills/read-repo-context/references/handoff-contracts.md"),
})


def load_handoff_files(core=CORE):
    return {name: (core / path).read_text(encoding="utf-8")
            for name, path in HANDOFF_PATHS.items()}


def named_contract_section(body, heading):
    """Only our level-two sections, ignoring headings inside fenced examples."""
    sections = []
    current = None
    fenced = False
    for line in body.splitlines():
        if line.startswith("```"):
            fenced = not fenced
        if not fenced and line.startswith("## "):
            current = (line[3:].strip(), [])
            sections.append(current)
        elif current:
            current[1].append(line)
    matches = [lines for title, lines in sections if title == heading]
    if len(matches) != 1:
        raise ValueError("missing or duplicate section " + heading)
    return "\n".join(matches[0])


def resolve_handoff_section(files, source, heading, core=CORE):
    """Test-only bounded file/heading resolver, not a runtime schema parser."""
    anchor = heading.lower().replace(" ", "-")
    links = re.findall(r"\]\(([^)]+\.md)#([^)]+)\)", files[source])
    matches = [path for path, fragment in links if fragment == anchor]
    if source == "read-repo-context" and heading != "Corrective accounting":
        # The always-loaded receiver uses one file link plus an exact-heading
        # rule instead of preloading a seven-link routing table.
        rule = "level-two section whose heading equals the received sentinel"
        matches = re.findall(r"\[handoff-contracts\.md\]\(([^)#]+\.md)\)", files[source]) if (
            rule in " ".join(files[source].split())) else []
    if len(matches) != 1:
        raise ValueError(source + " missing or duplicate reference " + heading)
    # Loaded artifact location, not cwd. Even an existing different file is wrong.
    target = (core / HANDOFF_PATHS[source]).parent / matches[0]
    if target.resolve() != (core / HANDOFF_PATHS["handoff-contracts"]).resolve():
        raise ValueError(source + " wrong contract file " + heading)
    if "handoff-contracts" not in files:
        raise ValueError("missing contract file")
    return named_contract_section(files["handoff-contracts"], heading)


def schema_block(section, sentinel):
    blocks = re.findall(r"^```[^\n]*\n(.*?)^```", section, re.M | re.S)
    matches = [block for block in blocks
               if block.splitlines()[0].removeprefix("## ") == sentinel]
    if len(matches) != 1:
        raise ValueError("missing or duplicate definition " + sentinel)
    return matches[0]


def handoff_contract_errors(files, core=CORE):
    """Offline field, routing and accounting regressions; no model execution."""
    errors = []
    if any(re.search(r"^(?:## )?TESTS COMPLETE\s*\n\s*-\s+", body, re.M)
           for body in files.values()):
        errors.append("retired TESTS COMPLETE definition")
    for author, (sentinel, expected) in HANDOFF_FIELDS.items():
        for source in (author, "dev-lead", "read-repo-context"):
            try:
                section = resolve_handoff_section(files, source, sentinel, core)
                block = schema_block(section, sentinel)
            except ValueError as error:
                errors.append(str(error))
                continue
            pattern = r"^\*\*([^:]+):\*\*" if author == "backlog-manager" else r"^-\s+([^:]+):"
            fields = tuple(" ".join(field.split())
                           for field in re.findall(pattern, block, re.M))
            if fields != expected:
                errors.append(sentinel + " field shape drift")
            for clause in SCHEMA_CLAUSES[author]:
                if clause not in " ".join(section.split()):
                    errors.append(sentinel + " missing semantics " + clause)
            if author == "backlog-manager" and "| Task id | Title | ACs | State |" not in (
                    " ".join(block.split())):
                errors.append("TASKS PLANNED table shape drift")
        # A sentinel mention is fine; a second field definition anywhere in the
        # routed artifacts is not (even if its fence was removed).
        definition = re.compile(
            r"^(?:## )?" + re.escape(sentinel) + r"\s*\n\s*(?:-\s+|\*\*)", re.M)
        count = sum(len(definition.findall(body)) for body in files.values())
        if count != 1:
            errors.append(sentinel + " duplicate or missing definition")
        inline = re.findall(r"^-\s+([^:\n]+):", files[author], re.M)
        if set(inline) & set(expected):
            errors.append(author + " inline field definition")

    errors.extend(contribution_contract_errors(files, core))

    for source in (*CORRECTIVE_AUTHORS, "review-lead", "dev-lead", "read-repo-context"):
        try:
            resolve_handoff_section(files, source, "Corrective accounting", core)
        except ValueError as error:
            errors.append(str(error))

    for source in HANDOFF_PATHS.keys() - {"handoff-contracts"}:
        text = " ".join(files[source].split())
        for clause in ("read only", "loaded core", "not the consumer repository's working directory",
                       "malformed contract/context", "do not reconstruct the schema"):
            if clause not in text:
                errors.append(source + " missing loading guard " + clause)
        timing = ("At the beginning of a Plan task" if source == "backlog-manager"
                  else "At the beginning of each task")
        if source == "dev-lead":
            timing = "Before dispatch and on receipt"
        elif source == "read-repo-context":
            timing = "On receipt"
        if timing not in text:
            errors.append(source + " missing loading timing")

    try:
        accounting = " ".join(named_contract_section(
            files.get("handoff-contracts", ""), "Corrective accounting").split())
        for clause in (
            "`Findings addressed` is omitted on a first pass",
            "**every routed finding id**, one line per id",
            "`fixed` — evidence at the changed file:line or deliverable/location",
            "analysis fixes identify the changed artifact and evidence",
            "`disputed` — the reason the finding is wrong or already handled",
            "`not mine` — the named owner to whom it must be routed",
            "A fixer's claim does not close a finding",
            "Missing ids are a malformed hand-off",
            "Preserve original finding ids across re-review",
            "`review-lead` adjudicates with the independent specialists",
            "The supervisor alone owns the findings ledger, retry budgets and corrective re-verification",
        ):
            if clause not in accounting:
                errors.append("corrective accounting missing " + clause)
        for author in CORRECTIVE_AUTHORS:
            section = named_contract_section(files["handoff-contracts"], HANDOFF_FIELDS[author][0])
            field = re.search(r"^-\s+Findings\s+addressed:\s*(.*?)(?=^-\s|\Z)",
                              section, re.M | re.S)
            if not field or not all(part in " ".join(field[1].split())
                                    for part in ("corrective rounds only", "Omit")):
                errors.append(author + " lost corrective applicability")
    except ValueError as error:
        errors.append(str(error))
    return errors


def contribution_contract_errors(files, core=CORE):
    """Shared multi-producer contribution schema; same oracle as single-author blocks."""
    errors = []
    sentinel = CONTRIBUTION_SENTINEL
    for source in (*CONTRIBUTION_PRODUCERS, "dev-lead", "read-repo-context"):
        try:
            section = resolve_handoff_section(files, source, sentinel, core)
            block = schema_block(section, sentinel)
        except ValueError as error:
            errors.append(str(error))
            continue
        fields = tuple(" ".join(field.split())
                       for field in re.findall(r"^-\s+([^:]+):", block, re.M))
        if fields != CONTRIBUTION_FIELDS:
            errors.append(sentinel + " field shape drift")
        flat = " ".join(section.split())
        for clause in CONTRIBUTION_CLAUSES:
            if clause not in flat:
                errors.append(sentinel + " missing semantics " + clause)
        for pin in CONTRIBUTION_PINS:
            if " ".join(pin.split()) not in flat:
                errors.append(sentinel + " value set drift " + pin)
    definition = re.compile(
        r"^(?:## )?" + re.escape(sentinel) + r"\s*\n\s*-\s+", re.M)
    if sum(len(definition.findall(body)) for body in files.values()) != 1:
        errors.append(sentinel + " duplicate or missing definition")
    for producer in CONTRIBUTION_PRODUCERS:
        inline = re.findall(r"^-\s+([^:\n]+):", files[producer], re.M)
        if set(inline) & set(CONTRIBUTION_FIELDS):
            errors.append(producer + " inline contribution field definition")
        if "**Mode check first:**" not in files[producer]:
            errors.append(producer + " contribution mode check missing")
        # Scope the semantics to the contribution paragraph, so wording elsewhere
        # in the agent cannot satisfy them.
        paragraph = files[producer].split("**Research contribution", 1)[-1].split("\n\n", 1)[0]
        text = " ".join(paragraph.split()) if "**Research contribution" in files[producer] else ""
        for clause in CONTRIBUTION_PRODUCER_CLAUSES:
            if clause not in text:
                errors.append(producer + " contribution mode missing " + clause)
    return errors


class SharedHandoffTests(unittest.TestCase):
    def setUp(self):
        self.files = load_handoff_files()

    def test_eight_schemas_and_bounded_loading_match(self):
        self.assertEqual(handoff_contract_errors(self.files), [])

    def test_missing_or_renamed_field_fails_independent_oracle(self):
        for author, (sentinel, fields) in HANDOFF_FIELDS.items():
            section = named_contract_section(self.files["handoff-contracts"], sentinel)
            for field in fields:
                prefix = ("**" + field + ":**" if author == "backlog-manager"
                          else "- " + field + ":")
                for replacement in ("", prefix.replace(field, "Renamed field")):
                    with self.subTest(author=author, field=field, replacement=replacement):
                        self.assertIn(prefix, section)
                        changed = dict(self.files)
                        changed["handoff-contracts"] = changed["handoff-contracts"].replace(
                            section, section.replace(prefix, replacement))
                        self.assertIn(sentinel + " field shape drift",
                                      handoff_contract_errors(changed))

    def test_contribution_field_drift_and_missing_producer_link_fail(self):
        section = named_contract_section(
            self.files["handoff-contracts"], CONTRIBUTION_SENTINEL)
        for field in CONTRIBUTION_FIELDS:
            with self.subTest(field=field):
                changed = dict(self.files)
                changed["handoff-contracts"] = changed["handoff-contracts"].replace(
                    section, section.replace("- " + field + ":", "- Renamed field:"))
                self.assertIn(CONTRIBUTION_SENTINEL + " field shape drift",
                              contribution_contract_errors(changed))
        for producer in (*CONTRIBUTION_PRODUCERS, "dev-lead"):
            with self.subTest(producer=producer):
                changed = dict(self.files)
                changed[producer] = changed[producer].replace(
                    "#research-contribution-complete", "#research-contribution")
                self.assertIn(producer + " missing or duplicate reference "
                              + CONTRIBUTION_SENTINEL,
                              contribution_contract_errors(changed))

    def test_contribution_value_sets_and_producer_semantics_are_pinned(self):
        section = named_contract_section(
            self.files["handoff-contracts"], CONTRIBUTION_SENTINEL)
        for pin in (*CONTRIBUTION_PINS, *CONTRIBUTION_CLAUSES):
            with self.subTest(pin=pin):
                self.assertIn(pin, " ".join(section.split()))
                changed = dict(self.files)
                changed["handoff-contracts"] = changed["handoff-contracts"].replace(
                    section, re.sub(re.escape(pin).replace(r"\ ", r"\s+"),
                                    "drifted", section, count=1))
                self.assertNotEqual(contribution_contract_errors(changed), [])
        for producer in CONTRIBUTION_PRODUCERS:
            for clause in CONTRIBUTION_PRODUCER_CLAUSES:
                with self.subTest(producer=producer, clause=clause):
                    changed = dict(self.files)
                    paragraph = changed[producer].split(
                        "**Research contribution", 1)[1].split("\n\n", 1)[0]
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    moved = re.sub(pattern, "removed", paragraph)
                    changed[producer] = (changed[producer].replace(paragraph, moved)
                                         + "\n\n" + clause + "\n")
                    self.assertIn(producer + " contribution mode missing " + clause,
                                  contribution_contract_errors(changed))

    def test_backlog_table_columns_are_part_of_schema(self):
        changed = dict(self.files)
        changed["handoff-contracts"] = changed["handoff-contracts"].replace(
            "| Task id | Title | ACs | State |", "| Task id | Title | ACs |")
        self.assertIn("TASKS PLANNED table shape drift", handoff_contract_errors(changed))

    def test_missing_file_and_heading_fail_explicitly(self):
        changed = dict(self.files)
        del changed["handoff-contracts"]
        self.assertIn("missing contract file", handoff_contract_errors(changed))
        for sentinel, _ in HANDOFF_FIELDS.values():
            with self.subTest(sentinel=sentinel):
                changed = dict(self.files)
                changed["handoff-contracts"] = changed["handoff-contracts"].replace(
                    "## " + sentinel + "\n", "## Renamed section\n", 1)
                self.assertIn("missing or duplicate section " + sentinel,
                              handoff_contract_errors(changed))

    def test_wrong_section_missing_link_and_wrong_file_fail_at_each_route(self):
        for author, (sentinel, _) in HANDOFF_FIELDS.items():
            anchor = sentinel.lower().replace(" ", "-")
            for source in (author, "dev-lead", "read-repo-context"):
                for replacement in (
                    "handoff-contracts.md#corrective-accounting",
                    "missing.md#" + anchor,
                    "SKILL.md#" + anchor,
                    "unlinked",
                ):
                    with self.subTest(source=source, sentinel=sentinel, replacement=replacement):
                        changed = dict(self.files)
                        old = ("handoff-contracts.md)" if source == "read-repo-context"
                               else "handoff-contracts.md#" + anchor)
                        new = replacement + ")" if source == "read-repo-context" else replacement
                        self.assertIn(old, changed[source])
                        changed[source] = changed[source].replace(old, new)
                        self.assertTrue(handoff_contract_errors(changed))

    def test_duplicate_definitions_fail_in_reference_and_inline(self):
        for author, (sentinel, _) in HANDOFF_FIELDS.items():
            block = schema_block(named_contract_section(
                self.files["handoff-contracts"], sentinel), sentinel)
            for destination in ("handoff-contracts", author, "dev-lead", "read-repo-context"):
                with self.subTest(author=author, destination=destination):
                    changed = dict(self.files)
                    changed[destination] += "\n```\n" + block + "```\n"
                    self.assertIn(sentinel + " duplicate or missing definition",
                                  handoff_contract_errors(changed))

    def test_duplicate_heading_is_not_resolved_arbitrarily(self):
        changed = dict(self.files)
        changed["handoff-contracts"] += "\n## IMPLEMENTATION COMPLETE\nWrong section.\n"
        self.assertIn("missing or duplicate section IMPLEMENTATION COMPLETE",
                      handoff_contract_errors(changed))

    def test_inline_fields_without_sentinel_are_still_duplicates(self):
        changed = dict(self.files)
        changed["coding"] += "\n- Test run: <result>\n"
        self.assertIn("coding inline field definition", handoff_contract_errors(changed))

    def test_retired_test_only_handoff_cannot_return(self):
        changed = dict(self.files)
        changed["coding"] += "\n```\nTESTS COMPLETE\n- Test run: <result>\n```\n"
        self.assertIn("retired TESTS COMPLETE definition", handoff_contract_errors(changed))

    def test_receiver_requires_exact_sentinel_heading_rule(self):
        changed = dict(self.files)
        changed["read-repo-context"] = changed["read-repo-context"].replace(
            "equals the received sentinel", "looks relevant")
        self.assertIn("read-repo-context missing or duplicate reference IMPLEMENTATION COMPLETE",
                      handoff_contract_errors(changed))

    def test_role_specific_semantics_cannot_be_lost(self):
        for author, clauses in SCHEMA_CLAUSES.items():
            sentinel = HANDOFF_FIELDS[author][0]
            section = named_contract_section(self.files["handoff-contracts"], sentinel)
            for clause in clauses:
                with self.subTest(author=author, clause=clause):
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    self.assertRegex(section, pattern)
                    changed = dict(self.files)
                    changed["handoff-contracts"] = changed["handoff-contracts"].replace(
                        section, re.sub(pattern, "removed", section))
                    self.assertIn(sentinel + " missing semantics " + clause,
                                  handoff_contract_errors(changed))

    def test_corrective_accounting_loss_is_rejected(self):
        for clause in (
            "`Findings addressed` is omitted on a first pass",
            "**every routed finding id**, one line per id",
            "`fixed` — evidence at the changed file:line or deliverable/location",
            "analysis fixes identify the changed artifact and evidence",
            "`disputed` — the reason the finding is wrong or already handled",
            "`not mine` — the named owner to whom it must be routed",
            "A fixer's claim does not close a finding",
            "Missing ids are a malformed hand-off",
            "Preserve original finding ids across re-review",
            "`review-lead` adjudicates with the independent specialists",
            "The supervisor alone owns the findings ledger, retry budgets and corrective re-verification",
        ):
            with self.subTest(clause=clause):
                pattern = re.escape(clause).replace(r"\ ", r"\s+")
                changed = dict(self.files)
                self.assertRegex(changed["handoff-contracts"], pattern)
                changed["handoff-contracts"] = re.sub(pattern, "removed", changed["handoff-contracts"])
                self.assertIn("corrective accounting missing " + clause,
                              handoff_contract_errors(changed))

    def test_corrective_routes_are_required_for_fixers_and_receivers(self):
        for source in (*CORRECTIVE_AUTHORS, "review-lead", "dev-lead", "read-repo-context"):
            with self.subTest(source=source):
                changed = dict(self.files)
                changed[source] = changed[source].replace("#corrective-accounting", "#missing")
                self.assertIn(source + " missing or duplicate reference Corrective accounting",
                              handoff_contract_errors(changed))

    def test_loading_timing_and_fail_closed_policy_cannot_be_removed(self):
        for source in HANDOFF_PATHS.keys() - {"handoff-contracts"}:
            for clause in ("read only", "loaded core",
                           "not the consumer repository's working directory",
                           "malformed contract/context", "do not reconstruct the schema"):
                with self.subTest(source=source, clause=clause):
                    changed = dict(self.files)
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    changed[source] = re.sub(pattern, "removed", changed[source])
                    self.assertIn(source + " missing loading guard " + clause,
                                  handoff_contract_errors(changed))
            with self.subTest(source=source, timing=True):
                changed = dict(self.files)
                changed[source] = re.sub(
                    r"At the beginning|Before dispatch and on receipt|On receipt",
                    "Whenever convenient", changed[source])
                self.assertIn(source + " missing loading timing", handoff_contract_errors(changed))

    def test_prose_and_field_value_reflow_is_not_contract_drift(self):
        # Preserve Markdown structural lines and link targets; wrap prose and
        # field values, including spaces within labels, without changing words.
        changed = dict(self.files)
        original = changed["handoff-contracts"]
        changed["handoff-contracts"] = "\n".join(
            line.replace(" ", " \n\t ") if (
                line and not line.startswith(("#", "```", "|"))
                and line not in {sentinel for sentinel, _ in HANDOFF_FIELDS.values()}
                and line != CONTRIBUTION_SENTINEL
            ) else line
            for line in original.splitlines()
        )
        self.assertEqual(handoff_contract_errors(changed), [])

    def test_installed_layout_resolves_from_loaded_artifact_not_consumer(self):
        with tempfile.TemporaryDirectory() as temp:
            installed = Path(temp) / "installed/plugins/agile-agents-core"
            consumer = Path(temp) / "consumer"
            # A contradictory consumer-local file must never supply the schema.
            decoy = consumer / HANDOFF_PATHS["handoff-contracts"]
            decoy.parent.mkdir(parents=True)
            decoy.write_text("## IMPLEMENTATION COMPLETE\nWrong schema.", encoding="utf-8")
            for name, path in HANDOFF_PATHS.items():
                target = installed / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(self.files[name], encoding="utf-8")
            loaded = load_handoff_files(installed)
            self.assertEqual(handoff_contract_errors(loaded, installed), [])
            section = resolve_handoff_section(
                loaded, "coding", "IMPLEMENTATION COMPLETE", installed)
            self.assertIn("- Test run:", section)
            self.assertNotIn("Wrong schema", section)


# Independent routing oracle: never derive the expected destination from the
# production pointer under test. These helpers are offline test code only.
TEMPLATE_HOME = Path("skills/dev-lead-templates")
PHASE_SKILL_PATHS = {
    name: Path("skills") / name / "SKILL.md"
    for name in ("research", "plan", "implement")
}
STAGE_PHASE_SKILLS = {
    1: "research",
    2: "plan",
    3: "plan",
    4: "plan",
    5: "plan",
    6: "implement",
    7: "implement",
}
PHASE_SKILL_CONTENT = {
    "research": (
        "prepared concept and accepted decisions", "Choose research depth",
        "load-bearing external facts with applicable authoritative sources",
        "label it as an assumption", "does not analyse data",
        "`data-scientist` feasibility task", "data existence",
        "permitted use", "physical landing", "NFRs and security posture",
        "decision gaps", "carry it forward", "`dev-lead` alone owns stage transitions"),
    "plan": (
        "smallest meaningful set", "testable acceptance criteria",
        "approach note", "Map every requirement acceptance criterion",
        "every source step", "carried, merged or dropped",
        "`data-scientist` feasibility task", "Never bundle feasibility analysis",
        "dataset contract", "grain, keys, schema", "backlog-manager",
        "linked to the required parent", "backlog.create_tasks",
        "not authoritative when it conflicts", "approval prompts",
        "does not interpret an approval response",
        "transformation logic belongs to `coding`",
        "platform/storage/orchestration belongs to `infrastructure`",
        "modeling and evaluation belong to `data-scientist`",
        "`dev-lead` alone owns stage transitions"),
    "implement": (
        "Choose separately for each approved task", "only after Stage 4 approval",
        "direct `dev-lead` authorship", "`coding`", "`infrastructure`",
        "`data-scientist`", "never direct `dev-lead` work",
        "Interface for coding", "one implementation writer active at a time",
        "behavior-to-test mapping", "must never weaken, delete, skip or rebaseline",
        "Existing tests modified", "canonical hand-off", "supervisor-owned",
        "worker identity", "combined-diff `test-bar-gate`",
        "does not authorize skips, retries, approval changes",
        "`dev-lead` remains authoritative"),
}
STAGE_RECIPES = {
    0: ("intake-plan", "Stage 0"),
    1: ("intake-plan", "Stage 1"),
    2: ("intake-plan", "Stage 2"),
    3: ("intake-plan", "Stage 3"),
    4: ("plan-approval", "Prompt"),
    5: ("design-approval", "Prompt"),
    6: ("implementation-review", "Stage 6"),
    7: ("implementation-review", "Stage 7"),
    8: ("implementation-review", "Stage 8"),
    9: ("completion", "Stage 9"),
}
TEMPLATE_PATHS = {
    name: TEMPLATE_HOME / "references" / (name + ".md")
    for name in ("intake-plan", "implementation-review", "completion",
                 "plan-approval", "design-approval", "done-report")
}
TEMPLATE_PATHS["dev-lead-templates"] = TEMPLATE_HOME / "SKILL.md"

# Location matters: these controls must remain resident in their owning stage.
# Recipe prose cannot satisfy this oracle by copying a lost gate into a reference.
STAGE_CONTROLS = {
    0: ("delegate to `bootstrapper`", "`Ready for delivery`",
        "**You may not enter Stage 1 until all six are populated.**",
        "derived list reach Stage 9 unconfirmed", "stop condition #10",
        "stop condition #12", "run_started_at", "never replace it",
        "solution_context.solution_type == customer", "halt with `ask_user`", "USD as *unmetered*, never `0.00`"),
    1: ("**Entry:** Stage 0 passed", "Read-only", "Delegate when warranted",
        "Stage 1 blocker", "does not analyse data", "decision gap",
        "NFRs and security posture", "verified with a source",
        "one** corrective message", "stop and ask the human",
        "Breadth round (always, T-shaped)", "opens with the `Mode:` line",
        "`git status --porcelain`", "contribution-mode violation",
        "per specialist per round", "known before dispatch",
        "Reviewers are never consulted here", "to the producer that caused it"),
    2: ("independently-implementable tasks", "Every requirement criterion maps",
        "out-of-scope", "every architect follow-on", "every supplied-plan step",
        "feasibility is a separate first", "never bundled with modeling",
        "scope stop", "todo_deps", "source of truth on conflict",
        "Review is never skipped",
        "Refinement round (once, before Stage 3)", "verbatim and attributed",
        "Fold each task's agreed verification", "never run a second round",
        "stop condition #3", "workspace check as Stage 1"),
    3: ("delegate to `backlog-manager`", "`TASKS PLANNED`",
        "`pending-approval`", "every task linked to the parent",
        "stop condition #11", "never silently fall back to file-only planning",
        "`backlog.create_tasks` is false", "`backlog.platform: none`"),
    4: ("**Entry:** Stage 3 passed", "**Approve**", "**Adjust**", "**Cancel**",
        "Stage 5 conditional design approval", "only after that gate passes",
        "No silent re-planning", "user cancelled at plan gate",
        "List ids that could not be cleaned up", "derived acceptance criteria"),
    5: ("after** the mandatory plan approval", "**before** coding",
        "Read this prompt only when the conditional gate triggers",
        "only when ALL apply", "`architect` actually ran",
        "new external dependency", "non-trivial", "decision gap",
        "**Approve**", "**Adjust**", "**Stop**",
        "architect stage's one corrective retry", "one Adjust round per run",
        "persisted across resume", "second Adjust is not allowed",
        "user stopped at design gate"),
    6: ("The human's exact approval response for Stage 4 is verified",
        "Stage 5 passed or is explicitly inapplicable", "`coding`", "`infrastructure`",
        "`data-scientist`", "stop for a human scope decision",
        "Never weaken a test", "Choose the author per approved task",
        "only here and after approval", "one implementation writer and task at a time",
        "Analysis, modeling and evaluation are always delegated",
        "unavailable, inactive or disabled", "canonical fields",
        "do not emit a worker sentinel",
        "`phase=implement`", "`agent=dev-lead`",
        "dependencies are `done`", "dependency cycle",
        "Implementation tasks are sequential, never parallel",
        "only read-only agents may fan out", "Existing tests modified",
        "deleted test", "newly-skipped test", "stop condition #9",
        "all three pass this gate", "Never send a corrective round asking for a better result",
        "baseline", "uncertainty", "split rule, seed and leakage checks",
        "Cohort breakdown", "Unmeasured risks", "Not verifiable from this diff",
        "Dataset status", "Code verification", "stop condition #3",
        "one** corrective message", "never start the next task",
        "Advance to Stage 7 only when every task is `done`"),
    7: ("every Stage 6 task is `done`", "Skip 7a only", "**run 7a**",
        "Missing or invalid configuration exits 2", "not a successful skip",
        "lint → typecheck → unit-test → smoke", "not_applicable", "undetermined",
        "staged and unstaged diffs", "content hashes of relevant untracked files",
        "before and after verification", "result is stale",
        "Only when 7a passed **and**", "`infrastructure.deploy_verify` is `dev`",
        "Never production", "per deterministic gate", "does **not reset**",
        "not itself a corrective retry", "`dev-lead` for its directly authored",
        "deploy-verify failure", "3rd fail", "4th fail",
        "Halt the run", "Do not call reviewers", "quota, policy denial",
        "halts immediately with no retry"),
    8: ("**Delegate to:** `review-lead`", "quality and security unconditionally",
        "`review-lead` always invokes `security-reviewer`",
        "owns mandatory secret scanning", "all other applicable review lenses remain independent",
        "Existing tests modified", "Verdict is **✅ Approve**",
        "Zero 🔴 Critical", "Zero 🟠 Major",
        "only the finding ids that name it as owner", "Missing ids are a malformed hand-off",
        "Re-route anything marked `not mine`", "A `disputed` finding stays open",
        "Re-verify before re-review", "failed rerun prevents reviewer dispatch",
        "No-edit disputes retain valid evidence",
        "Findings owned by `dev-lead` are direct-authorship findings",
        "at most three corrective rounds", "does not reset this separate counter",
        "If a round closes nothing", "stop condition #7",
        "Only you write the session ledger", "a fixer's claim cannot close a finding",
        "separate review-round counter", "session DB",
        "spent Research/per-task/malformed hand-off corrective attempts"),
    9: ("Verify requirement coverage first", "delivered", "evidence",
        "Set `status = 'covered'` only with both", "task marked `done` is not evidence",
        "covered only by a task that ended `blocked`", "do not report ✅ Done",
        "out-of-scope", "never counted as covered", "only now",
        "explicit user approval", "human-only, always",
        "PR-open approval is per-run and explicit", "never infer it from silence",
        "except the last", "contains `prod`", "run_started_at",
        "payload.cost_summary", "collector JSON unchanged",
        "Never invent zero usage", "payload.termination_reason",
        "only a fully verified delivery may use `outcome=success`"),
}
RECIPE_CONTENT = {
    0: ("CREATE TABLE IF NOT EXISTS requirement_acs", "ac_id TEXT PRIMARY KEY",
        "covered_by TEXT", "evidence TEXT", "status TEXT DEFAULT 'uncovered'",
        "content, not its filename", "mark each **derived**", "UUIDv7",
        "payload.requirement_summary", "payload.profile_loaded",
        "max_aiu_per_run", "max_aiu_per_phase"),
    1: ("context7/*", "read-repo-context", "facts verified with sources",
        "assumptions with impacts", "Key tradeoffs", "Open questions / risks",
        "Data questions to answer before building", "approach summary"),
    2: ("Clear title", "Acceptance criteria", "Approach note",
        "tech_stack.test_discipline == bdd", "assumes `<fact>`; unverified",
        "grain, keys, schema and freshness", "every step",
        "INSERT INTO todos", "INSERT INTO todo_deps", "tracker child items"),
    3: ("parent work-item id", "title + ACs + approach note",
        "team_communication.code_language", "entry state", "pending-approval",
        "comment on the parent", "does not progress state"),
    4: ("Approve and run autonomously", "Adjust plan", "Cancel",
        "Acceptance criteria I derived", "Changes I made to your plan",
        "What dies if a feasibility task returns ❌", "Return the selected choice"),
    5: ("Approve and continue", "Adjust design", "Stop",
        "Decision gaps", "explicitly waive each gap", "Return the selected choice"),
    6: ("SELECT t.* FROM todos t", "t.status = 'pending'",
        "td.depends_on = dep.id", "dep.status != 'done'",
        "Design constraints (locked by Stage 1)", "allowed dependencies",
        "Interface for coding", "that task's",
        "After the human's plan approval is verified",
        "choose direct dev-lead authorship", "specialist delegation"),
    7: ("scripts/run-gate.sh", "quality_gates.test_bar.<check>.command",
        "testing.smoke.command", "content hashes of relevant untracked files",
        "before **and** after verification", "structured failure report"),
    8: ("scope verified at Stage 7", "only the pinned comparison (`git diff <base>...<head>`",
        "`git show <head>:<path>`, never from the checkout",
        "**Staged only:** send `git diff --cached <head>`",
        "`git show :<path>`, not from a dirty working file",
        "include the committed comparison if in scope",
        "HEAD-to-index patch (`git diff --cached <head>`)",
        "index-to-worktree patch (`git diff --`) separately",
        "actual bytes of each relevant untracked file", "deletions and both paths of renames",
        "old path on that patch's before side", "match the assembled content and current scoped identity",
        "If stale or incomplete, stop and return to Stage 7", "Existing tests modified",
        "CREATE TABLE IF NOT EXISTS findings", "id TEXT PRIMARY KEY",
        "severity TEXT", "owner TEXT",
        "dev-lead (direct author) | coding | data-scientist | infrastructure | architect",
        "summary TEXT", "status TEXT DEFAULT 'open'",
        "note TEXT", "SELECT id, owner FROM findings WHERE status = 'open'"),
    9: ("SELECT ac_id, text, covered_by, evidence, status FROM requirement_acs",
        "WHERE status = 'uncovered'", "every** criterion", "previously covered rows",
        "backlog.branch_naming", "backlog.commit_convention", "required_commit_trailers",
        "identity.repo_url", "actually available, applicable solution",
        "manual publication", "Never guess a CLI",
        "backlog.pr_link_pattern", "PR body:", "Release notes:",
        "explicit base/head ref range", "Opening a PR requires explicit approval",
        "Risk and rollback", "Breaking changes", "failures/skips", "not measured"),
}


def load_stage_files(core=CORE):
    return {
        **{name: (core / path).read_text(encoding="utf-8")
           for name, path in TEMPLATE_PATHS.items()},
        **{name: (core / path).read_text(encoding="utf-8")
           for name, path in PHASE_SKILL_PATHS.items()},
    }


def lead_stage_section(lead, stage):
    matches = re.findall(
        r"^### Stage " + str(stage) + r" — [^\n]+\n(.*?)(?=^#{1,3} |\Z)",
        lead, re.M | re.S)
    if len(matches) != 1:
        raise ValueError("missing or duplicate resident stage " + str(stage))
    return matches[0]


def resolve_stage_recipe(files, stage, core=CORE):
    resident = lead_stage_section(files["dev-lead"], stage)
    pointers = re.findall(
        r"\*\*Required read:\*\*\s+`([^`]+)`\s+→\s+\*\*([^*]+)\*\*", resident)
    name, heading = STAGE_RECIPES[stage]
    expected_path = "references/" + name + ".md"
    if pointers != [(expected_path, heading)]:
        raise ValueError("wrong or missing required read at Stage " + str(stage))
    # Resolve from the loaded skill, never from the agent or consumer cwd.
    home = (core / TEMPLATE_PATHS["dev-lead-templates"]).parent
    if (home / pointers[0][0]).resolve() != (core / TEMPLATE_PATHS[name]).resolve():
        raise ValueError("wrong stage file")
    if name not in files:
        raise ValueError("missing recipe file " + name)
    anchor = heading.lower().replace(" ", "-")
    link = "](" + expected_path + "#" + anchor + ")"
    if files["dev-lead-templates"].count(link) != 1:
        raise ValueError("missing or duplicate skill route at Stage " + str(stage))
    return named_contract_section(files[name], heading)


def stage_contract_errors(files, core=CORE):
    errors = []
    lead = " ".join(files["dev-lead"].split())
    for clause in ("at each stage entry or resume", "load `dev-lead-templates`",
                   "relative to the loaded skill's home",
                   "not the consumer repository's working directory",
                   "missing/mismatched section", "stop and surface it",
                   "do not reconstruct", "never override the transitions"):
        if clause not in lead:
            errors.append("stage loading guard missing " + clause)
    skill = " ".join(files["dev-lead-templates"].split())
    for clause in ("exact named level-two section", "do not preload all sections",
                   "Missing file", "stop and surface malformed contract/context"):
        if clause not in skill:
            errors.append("skill loading guard missing " + clause)
    for clause in ("load `research` at Stage 1",
                   "`plan` at Stages 2–5",
                   "`implement` at Stages 6–7",
                   "on entry and resume", "phase working methods only",
                   "remains authoritative", "Never let a phase skill override"):
        if clause not in lead:
            errors.append("phase skill loading guard missing " + clause)
    for stage in STAGE_RECIPES:
        try:
            resident = " ".join(lead_stage_section(files["dev-lead"], stage).split())
            recipe = " ".join(resolve_stage_recipe(files, stage, core).split())
        except ValueError as error:
            errors.append(str(error))
            continue
        phase_name = STAGE_PHASE_SKILLS.get(stage)
        if phase_name:
            route = re.findall(
                r"\*\*Phase skill:\*\*\s+load\s+`([^`]+)`\s+on entry and resume",
                resident)
            if route != [phase_name]:
                errors.append("wrong or missing phase skill route at Stage " + str(stage))
            if "supplements but does not override this agent's" not in resident:
                errors.append("phase skill authority guard missing at Stage " + str(stage))
            phase_text = files.get(phase_name)
            if phase_text is None:
                errors.append("missing phase skill file " + phase_name)
            else:
                phase_text = " ".join(phase_text.split())
                for clause in PHASE_SKILL_CONTENT[phase_name]:
                    if clause not in phase_text:
                        errors.append("%s phase skill missing %s" % (phase_name, clause))
        for clause in STAGE_CONTROLS[stage]:
            if clause not in resident:
                errors.append("Stage %s resident control missing %s" % (stage, clause))
        for clause in RECIPE_CONTENT[stage]:
            if clause not in recipe:
                errors.append("Stage %s recipe missing %s" % (stage, clause))
    # All thirteen stops must remain in the autonomy contract, not in a recipe
    # or a similarly worded entry condition elsewhere.
    autonomy = files["dev-lead"].split("### Autonomy contract", 1)[-1].split("### Stage 0", 1)[0]
    stops = [(number, " ".join(title.split())) for number, title in
             re.findall(r"^\s+(\d+)\.\s+\*\*([^*]+)\*\*", autonomy, re.M)]
    expected_stops = (
        "Ambiguity that changes what is being delivered",
        "Gate failure that survives its stated retry budget",
        "Scope-change required to deliver", "Destructive or irreversible action proposed",
        "Secret or credential needed", "Specialist review verdict ❌ Block",
        "Open 🟠 Major review findings after the review-loop budget is spent",
        "Malformed or missing hand-off block", "In-flight architecture escalation",
        "Missing parent work-item id", "Tracker-write failure",
        "Required profile field still empty after the Stage 0 interview",
        "PR not yet approved",
    )
    if stops != [(str(i), title) for i, title in enumerate(expected_stops, 1)]:
        errors.append("resident stop conditions drift")
    if "auto-loop **once**" not in " ".join(autonomy.split()):
        errors.append("Block stop budget hidden")
    if "```sql" in files["dev-lead"]:
        errors.append("SQL recipe still resident")
    for name in ("plan-approval", "design-approval"):
        template = files.get(name, "")
        if "## Handling the answer" in template or re.search(r"^- \*\*(Approve|Adjust|Cancel|Stop)\*\* →", template, re.M):
            errors.append(name + " owns transitions")
    for name in ("intake-plan", "implementation-review", "completion"):
        if re.search(r"(?:max \d+ retries|at most three corrective rounds|Cap: one Adjust)",
                     files.get(name, "")):
            errors.append(name + " owns retry budget")
    for name, heading, owner in (
        ("intake-plan", "Tracker mechanics", "## Tracker status"),
        ("done-report", "Report", "### Stage 9"),
        ("completion", "Stage 9", "## Output format"),
        ("done-report", "Report", "## Output format"),
    ):
        region = files["dev-lead"].split(owner, 1)[-1]
        region = " ".join(re.split(r"\n#{1,3} ", region, maxsplit=1)[0].split())
        pointer = "`references/%s.md` → **%s**" % (name, heading)
        if pointer not in region:
            errors.append(owner + " missing auxiliary read " + heading)
        link = "](references/%s.md#%s)" % (name, heading.lower().replace(" ", "-"))
        if files["dev-lead-templates"].count(link) != 1:
            errors.append("missing auxiliary skill route " + heading)
    try:
        report = " ".join(named_contract_section(files.get("done-report", ""), "Report").split())
        for phrase in ("Implementation + tests | dev-lead (direct) / coding (delegated)",
                       "Infrastructure + IaC tests | dev-lead (direct) / infrastructure (delegated)",
                       "Analysis + evidence | data-scientist", "Review | review-lead",
                       "Evidence is a test name or a review finding", "collect-usage.py"):
            if phrase not in report:
                errors.append("report missing " + phrase)
        if re.search(r"\|\s*(?:Testing|testing)\s*\|", report):
            errors.append("retired testing agent in report")
        named_contract_section(files.get("intake-plan", ""), "Tracker mechanics")
    except ValueError as error:
        errors.append(str(error))
    return errors


class StageRecipeTests(unittest.TestCase):
    def setUp(self):
        self.files = {**load_handoff_files(), **load_stage_files()}

    def test_stage_routes_controls_and_recipes_match_independent_oracle(self):
        self.assertEqual(stage_contract_errors(self.files), [])
        self.assertEqual(handoff_contract_errors(self.files), [])

    def test_missing_recipe_file_fails_closed(self):
        for name in {name for name, _ in STAGE_RECIPES.values()}:
            with self.subTest(name=name):
                changed = dict(self.files)
                del changed[name]
                self.assertIn("missing recipe file " + name, stage_contract_errors(changed))

    def test_missing_wrong_or_duplicate_required_pointer_is_rejected(self):
        for stage, (name, heading) in STAGE_RECIPES.items():
            old = "**Required read:** `references/%s.md` → **%s**" % (name, heading)
            for replacement in ("", old + "\n" + old, old.replace(name, "missing"),
                                old.replace("**" + heading + "**", "**Wrong stage**")):
                with self.subTest(stage=stage, replacement=replacement):
                    changed = dict(self.files)
                    self.assertIn(old, changed["dev-lead"])
                    changed["dev-lead"] = changed["dev-lead"].replace(old, replacement, 1)
                    self.assertIn("wrong or missing required read at Stage " + str(stage),
                                  stage_contract_errors(changed))

    def test_valid_section_for_wrong_stage_is_rejected(self):
        changed = dict(self.files)
        changed["dev-lead"] = changed["dev-lead"].replace(
            "`references/intake-plan.md` → **Stage 0**",
            "`references/intake-plan.md` → **Stage 1**")
        self.assertIn("wrong or missing required read at Stage 0", stage_contract_errors(changed))

    def test_missing_duplicate_or_renamed_section_fails(self):
        for stage, (name, heading) in STAGE_RECIPES.items():
            for replacement in ("## Renamed", "## " + heading + "\n\n## " + heading):
                with self.subTest(stage=stage, replacement=replacement):
                    changed = dict(self.files)
                    changed[name] = changed[name].replace("## " + heading + "\n", replacement + "\n", 1)
                    self.assertIn("missing or duplicate section " + heading,
                                  stage_contract_errors(changed))

    def test_skill_link_must_resolve_to_the_expected_file_and_section(self):
        for stage, (name, heading) in STAGE_RECIPES.items():
            link = "](references/%s.md#%s)" % (name, heading.lower().replace(" ", "-"))
            for replacement in ("", link.replace(name, "missing"), link.replace("#", "#wrong-")):
                with self.subTest(stage=stage, replacement=replacement):
                    changed = dict(self.files)
                    changed["dev-lead-templates"] = changed["dev-lead-templates"].replace(link, replacement)
                    self.assertIn("missing or duplicate skill route at Stage " + str(stage),
                                  stage_contract_errors(changed))

    def test_phase_skill_route_file_and_content_are_independently_required(self):
        for stage, phase_name in STAGE_PHASE_SKILLS.items():
            with self.subTest(stage=stage, failure="wrong route"):
                changed = dict(self.files)
                section = lead_stage_section(changed["dev-lead"], stage)
                wrong = ("plan" if phase_name != "plan"
                         else "research")
                changed["dev-lead"] = changed["dev-lead"].replace(
                    section, section.replace(
                        "`%s` on entry and resume" % phase_name,
                        "`%s` on entry and resume" % wrong, 1))
                self.assertIn("wrong or missing phase skill route at Stage " + str(stage),
                              stage_contract_errors(changed))

        for phase_name, clauses in PHASE_SKILL_CONTENT.items():
            with self.subTest(skill=phase_name, failure="missing file"):
                changed = dict(self.files)
                del changed[phase_name]
                self.assertIn("missing phase skill file " + phase_name,
                              stage_contract_errors(changed))
            with self.subTest(skill=phase_name, failure="missing content"):
                changed = dict(self.files)
                clause = clauses[0]
                changed[phase_name] = changed[phase_name].replace(clause, "removed", 1)
                self.assertIn(phase_name + " phase skill missing " + clause,
                              stage_contract_errors(changed))

    def test_each_resident_control_cannot_be_hidden_in_a_recipe(self):
        for stage, clauses in STAGE_CONTROLS.items():
            for clause in clauses:
                with self.subTest(stage=stage, clause=clause):
                    changed = dict(self.files)
                    section = lead_stage_section(changed["dev-lead"], stage)
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    self.assertRegex(section, pattern)
                    changed["dev-lead"] = changed["dev-lead"].replace(
                        section, re.sub(pattern, "removed control", section))
                    name, _ = STAGE_RECIPES[stage]
                    changed[name] += "\n" + clause
                    self.assertIn("Stage %s resident control missing %s" % (stage, clause),
                                  stage_contract_errors(changed))

    def test_each_recipe_obligation_must_stay_in_its_required_section(self):
        for stage, clauses in RECIPE_CONTENT.items():
            name, heading = STAGE_RECIPES[stage]
            for clause in clauses:
                with self.subTest(stage=stage, clause=clause):
                    changed = dict(self.files)
                    section = named_contract_section(changed[name], heading)
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    self.assertRegex(section, pattern)
                    changed[name] = changed[name].replace(
                        section, re.sub(pattern, "removed recipe", section))
                    changed[name] += "\n## Unloaded section\n" + clause
                    self.assertIn("Stage %s recipe missing %s" % (stage, clause),
                                  stage_contract_errors(changed))

    def test_every_stop_stays_in_resident_autonomy_contract(self):
        autonomy = self.files["dev-lead"].split("### Autonomy contract")[1].split("### Stage 0")[0]
        for line in re.findall(r"^  \d+\. .+$", autonomy, re.M):
            with self.subTest(stop=line[:100]):
                changed = dict(self.files)
                changed["dev-lead"] = changed["dev-lead"].replace(line, "")
                changed["completion"] += "\n" + line
                self.assertIn("resident stop conditions drift", stage_contract_errors(changed))

    def test_rendering_templates_cannot_take_over_transitions_or_budgets(self):
        for name in ("plan-approval", "design-approval"):
            changed = dict(self.files)
            changed[name] += "\n- **Approve** → proceed to Stage 6"
            with self.subTest(name=name):
                self.assertIn(name + " owns transitions", stage_contract_errors(changed))
        for name in ("intake-plan", "implementation-review", "completion"):
            changed = dict(self.files)
            changed[name] += "\nCap: one Adjust round per run"
            with self.subTest(name=name):
                self.assertIn(name + " owns retry budget", stage_contract_errors(changed))

    def test_loading_guards_cannot_be_removed(self):
        for source, clause in (
            ("dev-lead", "at each stage entry or resume"),
            ("dev-lead", "relative to the loaded skill's home"),
            ("dev-lead", "stop and surface it"),
            ("dev-lead-templates", "exact named level-two section"),
            ("dev-lead-templates", "do not preload all sections"),
        ):
            with self.subTest(source=source, clause=clause):
                changed = dict(self.files)
                pattern = re.escape(clause).replace(r"\ ", r"\s+")
                self.assertRegex(changed[source], pattern)
                changed[source] = re.sub(pattern, "removed", changed[source])
                self.assertTrue(stage_contract_errors(changed))

    def test_duplicate_shared_schema_in_recipe_is_rejected(self):
        for author, (sentinel, _) in HANDOFF_FIELDS.items():
            with self.subTest(author=author):
                changed = dict(self.files)
                changed["completion"] += "\n" + schema_block(
                    named_contract_section(changed["handoff-contracts"], sentinel), sentinel)
                self.assertIn(sentinel + " duplicate or missing definition",
                              handoff_contract_errors(changed))

    def test_obsolete_separate_testing_author_is_rejected(self):
        changed = dict(self.files)
        changed["done-report"] += "\n| Testing | testing | done |\n"
        self.assertIn("retired testing agent in report", stage_contract_errors(changed))

    def test_report_and_tracker_reads_are_explicit_in_their_callers(self):
        for name, heading, owner in (
            ("intake-plan", "Tracker mechanics", "## Tracker status"),
            ("done-report", "Report", "### Stage 9"),
            ("completion", "Stage 9", "## Output format"),
            ("done-report", "Report", "## Output format"),
        ):
            with self.subTest(owner=owner, heading=heading):
                changed = dict(self.files)
                before, region = changed["dev-lead"].split(owner, 1)
                pointer = "`references/%s.md` → **%s**" % (name, heading)
                self.assertIn(pointer, region)
                changed["dev-lead"] = before + owner + region.replace(pointer, "missing", 1)
                self.assertIn(owner + " missing auxiliary read " + heading,
                              stage_contract_errors(changed))

    def test_report_and_tracker_skill_links_cannot_be_broken(self):
        for name, heading in (("done-report", "Report"), ("intake-plan", "Tracker mechanics")):
            with self.subTest(heading=heading):
                changed = dict(self.files)
                link = "](references/%s.md#%s)" % (name, heading.lower().replace(" ", "-"))
                self.assertIn(link, changed["dev-lead-templates"])
                changed["dev-lead-templates"] = changed["dev-lead-templates"].replace(link, "")
                self.assertIn("missing auxiliary skill route " + heading, stage_contract_errors(changed))

    def test_prose_reflow_preserves_stage_contracts(self):
        changed = dict(self.files)
        for name in (*TEMPLATE_PATHS, "dev-lead"):
            # Preserve headings, pointers, tables, code and link destinations;
            # wrap ordinary prose without changing the contract's words.
            fenced = False
            lines = []
            for line in changed[name].splitlines():
                if line.startswith("```"):
                    fenced = not fenced
                if (not fenced and line and not line.startswith(("#", "|", "```"))
                        and "](references/" not in line and "**Required read:**" not in line):
                    line = line.replace(" ", " \n\t ")
                lines.append(line)
            changed[name] = "\n".join(lines)
        self.assertEqual(stage_contract_errors(changed), [])

    def test_installed_skill_home_not_consumer_controls_resolution(self):
        with tempfile.TemporaryDirectory() as temp:
            installed = Path(temp) / "installed/core"
            consumer = Path(temp) / "consumer"
            decoy = consumer / "references/intake-plan.md"
            decoy.parent.mkdir(parents=True)
            decoy.write_text("## Stage 0\nWrong recipe", encoding="utf-8")
            for name, path in {**TEMPLATE_PATHS, **PHASE_SKILL_PATHS}.items():
                target = installed / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(self.files[name], encoding="utf-8")
            loaded = {**self.files, **load_stage_files(installed)}
            self.assertEqual(stage_contract_errors(loaded, installed), [])
            self.assertIn("requirement_acs", resolve_stage_recipe(loaded, 0, installed))
            self.assertNotIn("Wrong recipe", resolve_stage_recipe(loaded, 0, installed))

    def test_whole_resident_file_is_smaller_than_pre_extraction(self):
        # Whole UTF-8 source, not tokens, selected sections or a savings claim
        # about required references. 85,942 is task 1's measured working tree.
        self.assertLess(len((CORE / HANDOFF_PATHS["dev-lead"]).read_bytes()), 85942)


def customer_budget_contract_errors(files):
    """Keep the customer prerequisite and its two explicit exceptions resident."""
    resident = " ".join(lead_stage_section(files["dev-lead"], 0).split())
    budget = " ".join(files["cost-budget"].split())
    required = (
        ("dev-lead", resident,
         "Envelope **missing** AND `solution_context.solution_type == customer` → halt with `ask_user`"),
        ("cost-budget", budget,
         "If `cost_envelope.enabled` is **false** → ⚠️ warn (\"cost gating disabled by profile\") "
         "and skip every check below for the whole run."),
        ("cost-budget", budget,
         "If `cost_envelope` is **missing** AND `solution_context.solution_type == customer` "
         "→ **halt** and ask the user to declare an envelope."),
        ("cost-budget", budget,
          "If `cost_envelope` is missing for any other or unset solution type → **warn** "
          "(\"⚠️ No cost_envelope set — run will not be cost-gated\") and continue."),
    )
    errors = ["customer budget contract missing %s" % name for name, source, clause in required
              if clause not in source]
    if not (budget.find(required[1][2]) < budget.find(required[2][2]) <
            budget.find(required[3][2])):
        errors.append("customer budget exceptions must precede the missing-envelope halt")
    return errors


def contract_errors(files):
    """Bounded textual invariants, not a general Markdown or agent parser."""
    errors = handoff_contract_errors(files)
    lead = files["dev-lead"]
    schemas = {}
    for author, (sentinel, _) in HANDOFF_FIELDS.items():
        try:
            schemas[author] = resolve_handoff_section(files, author, sentinel)
        except ValueError:
            schemas[author] = ""
    for field in ("Behavior added/modified", "Existing tests modified"):
        if "- %s:" % field not in schemas["infrastructure"]:
            errors.append("infrastructure missing " + field)
    if "Unreviewed dimensions" in lead or "Not verifiable from this diff" not in lead:
        errors.append("analysis consumer field drift")
    if "- Not verifiable from this diff:" not in schemas["data-scientist"]:
        errors.append("analysis producer field drift")
    if "- Code verification:" not in schemas["data-scientist"] or "`Code verification`" not in lead:
        errors.append("analysis code evidence drift")
    for author in ("coding", "infrastructure", "architect", "data-scientist"):
        if "- Findings addressed:" not in schemas[author]:
            errors.append(author + " missing corrective accounting")
        if "exactly once" in files[author] or "one round —" in files[author]:
            errors.append(author + " stale retry count")
    # Answer handling now belongs to the resident supervisor, not its renderer.
    approve = " ".join(lead_stage_section(lead, 4).split()).split("- **Adjust**")[0]
    if "Stage 5 conditional design approval" not in approve:
        errors.append("approval bypasses design gate")
    for required in ("Re-verify before re-review", "failed\n  rerun prevents reviewer dispatch",
                     "does **not reset**", "staged and unstaged diffs",
                     "run_started_at", "Not verifiable from this diff"):
        if required not in lead:
            errors.append("supervisor missing " + required)
    for required in ("--since", "--max-phase-aiu", "max_aiu_per_phase_overrides",
                     "stop_on_breach", "enabled", "≥110%"):
        if required not in files["cost-budget"]:
            errors.append("cost instructions missing " + required)
    errors.extend(customer_budget_contract_errors(files))
    return errors


class InstructionTests(unittest.TestCase):
    def setUp(self):
        self.files = load_handoff_files()
        self.files.update(load_stage_files())
        self.files["cost-budget"] = (CORE / "skills/cost-budget/SKILL.md").read_text(encoding="utf-8")
        self.files["event-map"] = (
            CORE / "skills/run-event-log/references/dev-lead-event-map.md"
        ).read_text(encoding="utf-8")
        self.files["test-bar"] = (
            CORE / "skills/test-bar-gate/SKILL.md"
        ).read_text(encoding="utf-8")

    def test_contracts_match(self):
        self.assertEqual(contract_errors(self.files), [])

    def test_customer_solution_requires_an_envelope_without_legacy_fallback(self):
        self.assertEqual(customer_budget_contract_errors(self.files), [])
        self.assertNotIn("engagement_context", self.files["dev-lead"])
        self.assertNotIn("engagement_context", self.files["cost-budget"])
        for name, marker in (
            ("dev-lead", "Envelope **missing** AND `solution_context.solution_type == customer` → halt with `ask_user`"),
            ("cost-budget", "If `cost_envelope.enabled` is **false** → ⚠️ warn"),
            ("cost-budget", "If `cost_envelope` is **missing** AND `solution_context.solution_type == customer`"),
            ("cost-budget", "If `cost_envelope` is missing for any other or unset solution type → **warn**"),
        ):
            with self.subTest(source=name, marker=marker):
                mutated = dict(self.files)
                self.assertIn(marker, mutated[name])
                mutated[name] = mutated[name].replace(marker, "removed", 1)
                self.assertTrue(customer_budget_contract_errors(mutated))

    def test_direct_authoring_is_post_approval_auditable_and_reviewed_independently(self):
        lead = " ".join(self.files["dev-lead"].split())
        for marker in (
            "The human's exact approval response for Stage 4 is verified",
            "Choose the author per approved task, only here and after approval",
            "The selected author owns implementation and its tests",
            "Existing tests modified",
            "phase=implement",
            "do not emit `handoff_received`",
        ):
            with self.subTest(source="dev-lead", marker=marker):
                self.assertIn(marker, lead)
        implement = " ".join(self.files["implement"].split())
        for marker in (
            "Analysis, profiling, experiments, trained models and evaluation evidence belong "
            "to `data-scientist`, never direct `dev-lead` work",
            "raise the scope/capability question",
            "one per task",
            "supervisor-owned",
            "behavior-to-test mapping",
            "Existing tests modified",
        ):
            with self.subTest(source="implement", marker=marker):
                self.assertIn(marker, implement)

        review = " ".join(self.files["review-lead"].split())
        self.assertIn("dev-lead` for its directly authored application/IaC work", review)
        self.assertIn("reviewer-read-only-rules", review)
        self.assertIn("Strictly read-only", review)
        self.assertIn("You do not perform a review lens yourself", review)
        self.assertIn("Dispatch all applicable specialists in parallel", review)
        self.assertIn("Always invoke `coding` and `security-reviewer`", review)
        self.assertIn("dev-lead: <directly-authored findings>", self.files["handoff-contracts"])
        handoffs = " ".join(self.files["handoff-contracts"].split())
        self.assertIn("This is not a worker hand-off", handoffs)
        self.assertIn("do not emit either sentinel", handoffs)
        self.assertIn("to `dev-lead` when directly fixing its own authored application/IaC work",
                      handoffs)
        self.assertIn("dev-lead (direct) / coding (delegated)", self.files["done-report"])
        self.assertIn("dev-lead (direct) / infrastructure (delegated)",
                      self.files["done-report"])

        event_map = " ".join(self.files["event-map"].split())
        self.assertIn("phase=implement", event_map)
        self.assertIn("agent=dev-lead", event_map)
        self.assertIn("no `handoff_received`", event_map)
        self.assertIn("phase=implement", self.files["cost-budget"])
        self.assertIn("by_agent.dev-lead", self.files["cost-budget"])
        self.assertIn("`dev-lead` when it directly authored the approved task",
                      " ".join(self.files["test-bar"].split()))

    def test_direct_author_may_run_required_checks_without_deployment_authority(self):
        lead = " ".join(self.files["dev-lead"].split())
        self.assertIn(
            "For directly authored approved application/IaC tasks, run the repository-required "
            "build, lint, test, and other deterministic verification checks for the task.",
            lead,
        )
        self.assertIn(
            "This is not a limited tool grant and does not authorize deployments or other "
            "human-only operations",
            lead,
        )

    def test_data_science_deliverables_are_positively_routed_to_data_scientist(self):
        implement = " ".join(self.files["implement"].split())
        self.assertIn(
            "Analysis, profiling, experiments, trained models and evaluation evidence belong "
            "to `data-scientist`, never direct `dev-lead` work",
            implement,
        )

    def test_known_contradictions_are_detected(self):
        mutations = [
            ("handoff-contracts", "- Existing tests modified:", "- Removed test field:"),
            ("handoff-contracts", "- Behavior added/modified:", "- Removed behavior field:"),
            ("dev-lead", "Not verifiable from this diff", "Unreviewed dimensions"),
            ("handoff-contracts", "- Code verification:", "- Removed code field:"),
            ("handoff-contracts", "- Findings addressed:", "- Removed corrective field:"),
            ("coding", "`dev-lead` owns the", "one round — `dev-lead` owns the"),
            ("dev-lead", "Stage 5 conditional", "Stage 6 unconditional"),
            ("dev-lead", "Re-verify before re-review", "Then re-run review"),
            ("dev-lead", "does **not reset**", "resets"),
            ("cost-budget", "--since", "--no-run-bound"),
        ]
        for name, old, new in mutations:
            with self.subTest(name=name, old=old):
                changed = dict(self.files)
                self.assertIn(old, changed[name])
                changed[name] = changed[name].replace(old, new)
                self.assertTrue(contract_errors(changed))


# Check each obligation where it is owned, not repeated policy at every caller.
# Section scoping prevents a transport summary from masking a deleted rule.
CORRECTIVE_REVIEW_CONTRACTS = {
    ("review-lead", "Your job"): (
        "### Re-review (corrective round)",
        "full initial applicable review",
        "invoke fresh `coding` and `security-reviewer`",
        "current combined scope, including secret scanning",
        "cumulative changes since each lens's last actual independent review",
        "unresolved or disputed findings attributed to it",
        "newly applicable scope",
        "direct or indirect impact",
        "Unchanged IaC alone is not enough",
        "images, ports, configuration, permissions or deployment contracts",
        "Preserve contributing lens attribution",
        "[Review coverage](#review-coverage)",
        "Reuse/no-impact is not fresh approval",
        "does not advance the last actual-review baseline",
        "unresolved findings still require independent adjudication",
        "Fall back to full applicable review",
        "prior reports, baseline content or corrective delta are missing/invalid",
        "impact is uncertain",
        "Missing current content or stale Stage 7 evidence",
        "blocks dispatch until refreshed",
        "responsible independent specialist verifies fixes against code",
        "accepts or rejects disputes with reasons",
        "Require adjudication for every routed id and contributing lens",
        "do not perform the lens yourself",
        "claim cannot close a finding",
        "re-raise disputes as new",
        "A finding that survives keeps its id",
        "recording `closed` or `still open` with its report reference",
    ),
    ("review-lead", "Review coverage"): (
        "freshly reviewed | evidence reused | specialist no-impact | "
        "not applicable | unavailable",
        "with reason",
        "current identity",
        "last actual independent-review baseline",
        "cumulative corrective delta",
        "direct/indirect impact rationale",
        "originating reviewer, revision, scope, coverage",
        "findings and report reference",
        "all contributing lenses after deduplication",
        "never for missing required evidence",
        "record each lens once",
    ),
    ("dev-lead", "Stage 8"): (
        "Retain each lens's `Review coverage` entry",
        "referenced independent reports and matching content baseline",
        "cumulative corrective changes since those baselines",
        "current combined scope and fixer accounting",
        "Update the stored baseline only after an actual independent review",
        "review-lead.agent.md#re-review-corrective-round",
        "using the Stage 8 recipe",
        "owns lens selection, reuse and fallback",
    ),
    ("implementation-review", "Stage 8"): (
        "prior `Review coverage` entries",
        "referenced independent reports",
        "each lens's last actual independent-review content baseline",
        "cumulative corrective changes since each baseline",
        "separately from the current combined scope",
        "both sides, renames/deletions and untracked bytes",
        "Persist returned `Review coverage` entries",
        "referenced reports/content",
        "../../../agents/review-lead.agent.md#re-review-corrective-round",
        "Lens selection, reuse and fallback follow",
    ),
    ("reviewer-read-only-rules", "Optional-lens corrective early exit"): (
        "cumulative delta since your last actual independent review",
        "Inspect your prior report",
        "current combined context",
        "neither direct/indirect impact nor unresolved/disputed findings",
        "without the full rubric",
        "complete required scans",
        "Only optional lenses may exit early, never general quality, security",
        "mandatory secret scanning",
        "return **no-impact**",
        "current identity, prior report reference and impact rationale",
        "../../agents/review-lead.agent.md#review-coverage",
        "not fresh approval and does not advance the baseline",
        "Missing/invalid baseline evidence or uncertain impact requires full applicable review",
        "missing current content or stale verification blocks review",
        "including shared findings",
    ),
    ("handoff-contracts", "REVIEW COMPLETE"): (
        "../../../agents/review-lead.agent.md#review-coverage",
        "must reference that report and its coverage entries",
        "not repeat them or omit skipped/unavailable coverage",
        "- Specialists invoked: <concise lens/coverage-state summary",
        "see Review coverage in <report reference>",
    ),
}


def corrective_review_contract_errors(files):
    """Check routing instructions, not a second implementation of review dispatch."""
    errors = []
    for (name, heading), clauses in CORRECTIVE_REVIEW_CONTRACTS.items():
        try:
            section = (lead_stage_section(files[name], 8) if name == "dev-lead"
                       else named_contract_section(files[name], heading))
        except ValueError as exc:
            errors.append(f"corrective review {name}: {exc}")
            continue
        prose = " ".join(section.split())
        errors.extend(f"corrective review missing {name}/{heading}: {clause}"
                      for clause in clauses if clause not in prose)
    if "Re-run the full fan-out anyway" in " ".join(files["review-lead"].split()):
        errors.append("corrective review forces unchanged fan-out")
    return errors


def boundary_contract_errors(files):
    """Scoped instruction regressions, not a simulation of model obedience."""
    errors = corrective_review_contract_errors(files)
    prose = {name: " ".join(text.split()) for name, text in files.items()}
    trade = prose["engineering-judgement"]
    for recipe in ("promote to an ADR", "→ write an ADR", "Recommend creating ADR-0001",
                   "Long reasoning belongs in an ADR"):
        if recipe in trade:
            errors.append("unsolicited ADR recipe")
    for required in ("existing decision capture", "decision gap",
                     "explicit human request", "write-capable authoring context",
                     "Reviewers remain read-only"):
        if required not in trade:
            errors.append("ADR boundary missing " + required)
    if "only when the user explicitly asks" not in prose["architecture-decision-records"]:
        errors.append("explicit ADR request guard missing")

    blocked_routes = {
        "architecture-diff-review": ("architecture-design", "architecture-decision-records",
                                  "acquire-codebase-knowledge", "threat-model-analyst"),
        "security-reviewer": ("security-review", "threat-model-analyst"),
    }
    for reviewer, routes in blocked_routes.items():
        text = files[reviewer]
        # These were automatic entries in "Skills you compose with". A warning
        # elsewhere cannot neutralize reintroducing any of those route entries.
        for route in routes:
            if re.search(r"(?m)^- \*\*`" + re.escape(route) + r"`\*\*", text):
                errors.append(reviewer + " automatic route " + route)
        for required in ("Do not invoke", "read-only", "reviewer-read-only-rules",
                         "STRIDE", "spoofing", "tampering", "repudiation",
                         "information disclosure", "denial of service",
                         "elevation of", "abuse", "existing threat",
                         "https://learn.microsoft.com/en-us/azure/security/develop/"
                         "threat-modeling-tool-threats"):
            if required not in prose[reviewer]:
                errors.append(reviewer + " analysis missing " + required)
    for required in ("Source context", "manifests", "entry points", "imports",
                     "persistence owners", "data flows", "accepted ADRs",
                     "alternatives", "consequences", "migration", "decision gap",
                     "Decision gaps for human resolution:",
                     "https://arc42.org/overview", "https://c4model.com/",
                     "https://adr.github.io/madr/", "independent `security-reviewer`"):
        if required not in prose["architecture-diff-review"]:
            errors.append("architecture analysis missing " + required)
    for recipe in ("ADRs that should exist:", "plus an ADR if irreversible"):
        if recipe in prose["architecture-diff-review"]:
            errors.append("architecture report requests ADR authoring")
    for required in ("lockfiles", "CVEs", "provenance", "integrity", "across files",
                     "entry points to sinks", "framework controls", "reachability",
                     "business-logic abuse", "race conditions", "rate limits",
                     "independent `architect` review lens"):
        if required not in prose["security-reviewer"]:
            errors.append("security analysis missing " + required)
    for requirement in ("actual versions", "authoritative advisories/documentation",
                        "Missing optional guidance never skips this check",
                        "report inaccessible evidence", "actual capability",
                        "read-only compatibility"):
        if requirement not in prose["security-reviewer"]:
            errors.append("security evidence missing " + requirement)

    lead = files["review-lead"]
    for lens in ("coding", "security-reviewer"):
        if "| **Always** | `" + lens + "`" not in lead:
            errors.append("unconditional dispatch missing " + lens)
    for owner in ("review-lead", "dev-lead"):
        text = prose[owner]
        for exemption in ("carve-out", "docs-only allow-list"):
            if exemption in text.lower():
                errors.append(owner + " security exemption")
        if re.search(r"(?:security-reviewer.{0,100}may be skipped"
                     r"|may skip.{0,100}security-reviewer)", text):
            errors.append(owner + " security exemption")
        if "owns mandatory secret scanning" not in text:
            errors.append(owner + " orphan secret scan")
    if "`review-lead` always invokes `security-reviewer`" not in prose["dev-lead"]:
        errors.append("supervisor security dispatch missing")

    security = files["security-reviewer"]
    for mechanism in ("`secret-scanning`", "`github/run_secret_scanning`",
                      "otherwise sweep the diff yourself with `search`",
                      "The check itself is never skipped"):
        if mechanism not in prose["security-reviewer"]:
            errors.append("secret scan fallback missing " + mechanism)
    for pattern in ("AKIA[0-9A-Z]{16}", "ghp_", "github_pat_", "sk-[A-Za-z0-9]{20,}",
                    "-----BEGIN .*PRIVATE KEY-----", "xox[baprs]-", "AccountKey=",
                    "SharedAccessSignature", r"password\s*=", "client_secret",
                    ".pem", ".pfx", ".p12"):
        if pattern not in security:
            errors.append("secret pattern missing " + pattern)
    return errors


class InstructionBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.files = {
            name: (CORE / "agents" / (name + ".agent.md")).read_text(encoding="utf-8")
            for name in ("dev-lead", "review-lead", "security-reviewer")
        }
        architecture_lens = CORE / "skills/architecture-diff-review"
        self.files["architecture-diff-review"] = "\n".join(
            (architecture_lens / path).read_text(encoding="utf-8")
            for path in ("SKILL.md", "references/rubric.md"))
        for name in ("engineering-judgement", "architecture-decision-records"):
            self.files[name] = (CORE / "skills" / name / "SKILL.md").read_text(encoding="utf-8")
        for name, path in (
            ("reviewer-read-only-rules", "skills/reviewer-read-only-rules/SKILL.md"),
            ("implementation-review",
             "skills/dev-lead-templates/references/implementation-review.md"),
            ("handoff-contracts", "skills/read-repo-context/references/handoff-contracts.md"),
        ):
            self.files[name] = (CORE / path).read_text(encoding="utf-8")

    def assert_mutation_detected(self, name, old, new, expected):
        changed = dict(self.files)
        pattern = re.escape(old).replace(r"\ ", r"\s+")
        self.assertRegex(changed[name], pattern)
        changed[name] = re.sub(pattern, lambda _: new, changed[name])
        self.assertIn(expected, boundary_contract_errors(changed))

    def test_instruction_boundaries_match(self):
        self.assertEqual(boundary_contract_errors(self.files), [])

    def test_corrective_review_preserves_routing_evidence_and_exit_guards(self):
        self.assertEqual(corrective_review_contract_errors(self.files), [])
        for (name, heading), clauses in CORRECTIVE_REVIEW_CONTRACTS.items():
            for clause in clauses:
                with self.subTest(source=name, section=heading, removed_obligation=clause):
                    changed = dict(self.files)
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    self.assertRegex(changed[name], pattern)
                    changed[name] = re.sub(pattern, "removed", changed[name])
                    self.assertIn(f"corrective review missing {name}/{heading}: {clause}",
                                  corrective_review_contract_errors(changed))

    def test_corrective_review_obligations_cannot_move_outside_the_owner_section(self):
        for (name, heading), clauses in CORRECTIVE_REVIEW_CONTRACTS.items():
            for clause in clauses:
                # The heading itself is checked by section lookup/routing.
                if clause.startswith("### "):
                    continue
                with self.subTest(source=name, section=heading, moved_obligation=clause):
                    changed = dict(self.files)
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    changed[name] = re.sub(pattern, "moved", changed[name])
                    changed[name] += "\n## Non-owner summary\n" + clause + "\n"
                    self.assertIn(f"corrective review missing {name}/{heading}: {clause}",
                                  corrective_review_contract_errors(changed))

    def test_corrective_review_allows_whitespace_reflow(self):
        changed = dict(self.files)
        # Reflow prose, not Markdown headings, whose syntax is structural.
        for name, text in changed.items():
            changed[name] = "\n".join(
                line if re.match(r"^#{1,3} ", line) else line.replace(" ", "\n\t")
                for line in text.splitlines())
        self.assertEqual(corrective_review_contract_errors(changed), [])

    def test_corrective_review_rejects_restored_unconditional_fanout(self):
        for separator in (" ", "\n", "\t", "\n\t"):
            with self.subTest(separator=repr(separator)):
                changed = dict(self.files)
                changed["review-lead"] += "\n" + separator.join(
                    ("Re-run", "the", "full", "fan-out", "anyway")) + "\n"
                self.assertIn("corrective review forces unchanged fan-out",
                              corrective_review_contract_errors(changed))

    def test_review_lead_passes_scoped_content_to_every_lens(self):
        lead = " ".join(self.files["review-lead"].split())
        for clause in ("implementation-review.md#review-payload",
                       "Stage 7 scope and identity, not a fresh branch diff",
                       "every lens the same scoped patches, access to the matching file versions",
                       "If evidence is missing or stale, stop"):
            with self.subTest(clause=clause):
                self.assertIn(clause, lead)

    def test_peer_rubrics_keep_their_policy_boundaries(self):
        for lens, clauses in {
            "code": ("`cloud-native-patterns` §7",
                     "go to `security-reviewer` without a parallel quality grade"),
            "architecture": ("applicable platform's guidance or a neutral source",),
            "infrastructure": ("Persisted, long-lived or exposed credentials → 🔴 Critical",
                               "short-lived managed-store secret or OIDC token injected only for the authorized job",
                               "neither persisted nor exposed, **when solution policy allows it**",
                               "**Run secret scanning unconditionally**", "otherwise `search`",
                               "stateful replacement as 🔴 Critical until"),
        }.items():
            path = CORE / "skills" / f"{lens}-diff-review/references/rubric.md"
            rubric = " ".join(path.read_text(encoding="utf-8").split())
            for clause in clauses:
                with self.subTest(lens=lens, clause=clause):
                    self.assertIn(clause, rubric)

    def test_prose_obligations_allow_whitespace_reflow(self):
        for name, phrase in (
            ("security-reviewer", "across files"),
            ("security-reviewer", "entry points to sinks"),
            ("architecture-diff-review", "Source context"),
            ("engineering-judgement", "explicit human request"),
            ("dev-lead", "owns mandatory secret scanning"),
            ("security-reviewer", "otherwise sweep the diff yourself with `search`"),
        ):
            with self.subTest(name=name, phrase=phrase):
                changed = dict(self.files)
                pattern = re.escape(phrase).replace(r"\ ", r"\s+")
                self.assertRegex(changed[name], pattern)
                changed[name] = re.sub(
                    pattern, lambda _: phrase.replace(" ", " \n\t "), changed[name])
                self.assertEqual(boundary_contract_errors(changed), [])

    def test_both_unsolicited_adr_recipes_are_rejected(self):
        for recipe in (
            "For longer reasoning → **promote to an ADR** via `architecture-decision-records`.",
            "If a trade-off is architectural → write an ADR via `architecture-decision-records`.",
        ):
            with self.subTest(recipe=recipe):
                changed = dict(self.files)
                changed["engineering-judgement"] += "\n" + recipe
                self.assertIn("unsolicited ADR recipe", boundary_contract_errors(changed))

    def test_explicit_human_adr_request_remains_supported(self):
        self.assert_mutation_detected(
            "engineering-judgement", "explicit human request", "autonomous decision",
            "ADR boundary missing explicit human request")
        self.assert_mutation_detected(
            "architecture-decision-records", "only when the user explicitly asks", "automatically",
            "explicit ADR request guard missing")

    def test_architecture_report_requests_decisions_not_new_adrs(self):
        self.assert_mutation_detected(
            "architecture-diff-review", "Decision gaps for human resolution:",
            "ADRs that should exist:", "architecture report requests ADR authoring")
        self.assert_mutation_detected(
            "architecture-diff-review",
            "cite existing rationale or report a decision gap if irreversible",
            "plus an ADR if irreversible", "architecture report requests ADR authoring")

    def test_automatic_authoring_routes_fail_even_with_read_only_warning(self):
        routes = {
            "architecture-diff-review": ("architecture-design", "architecture-decision-records",
                                      "acquire-codebase-knowledge", "threat-model-analyst"),
            "security-reviewer": ("security-review", "threat-model-analyst"),
        }
        for reviewer, skills in routes.items():
            for skill in skills:
                with self.subTest(reviewer=reviewer, skill=skill):
                    self.assert_mutation_detected(
                        reviewer, "## Skills you compose with",
                        "## Skills you compose with\n\n- **`%s`** — invoke for context." % skill,
                        reviewer + " automatic route " + skill)

    def test_substantive_read_only_analysis_cannot_be_removed(self):
        for reviewer, marker, expected in (
            ("architecture-diff-review", "Source context", "architecture analysis missing Source context"),
            ("architecture-diff-review", "decision gap", "architecture analysis missing decision gap"),
            ("security-reviewer", "entry points to sinks",
             "security analysis missing entry points to sinks"),
            ("security-reviewer", "STRIDE", "security-reviewer analysis missing STRIDE"),
            ("architecture-diff-review", "independent `security-reviewer`",
             "architecture analysis missing independent `security-reviewer`"),
            ("security-reviewer", "independent `architect` review lens",
             "security analysis missing independent `architect` review lens"),
        ):
            with self.subTest(reviewer=reviewer, marker=marker):
                self.assert_mutation_detected(reviewer, marker, "removed", expected)

    def test_docs_and_manifest_exemptions_are_rejected_at_both_dispatchers(self):
        # Textual counterexamples only: no filename classifier or fake dispatch
        # implementation, and no claim that a model would detect a README secret.
        for owner in ("review-lead", "dev-lead"):
            for path in ("README.md", "requirements.txt", "CMakeLists.txt",
                         "docs/workflow.yaml", "package-lock.json", "docs/guide.md"):
                with self.subTest(owner=owner, path=path):
                    changed = dict(self.files)
                    changed[owner] += (
                        "\nFor a %s-only diff, `security-reviewer` may be skipped; "
                        "secret scanning still runs unconditionally.\n" % path)
                    self.assertIn(owner + " security exemption", boundary_contract_errors(changed))

    def test_original_allow_list_and_orphan_scan_promise_are_rejected(self):
        for owner in ("review-lead", "dev-lead"):
            with self.subTest(owner=owner):
                changed = dict(self.files)
                changed[owner] += (
                    "\nDocs-only carve-out: `*.md`, `docs/**`, `*.txt`, `LICENSE` — "
                    "may skip the full `security-reviewer` fan-out; secret scanning still runs.\n")
                self.assertIn(owner + " security exemption", boundary_contract_errors(changed))
                self.assert_mutation_detected(
                    owner, "owns mandatory secret scanning", "may perform security checks",
                    owner + " orphan secret scan")

    def test_secret_scan_mechanisms_and_manual_patterns_are_preserved(self):
        for marker in ("`secret-scanning`", "`github/run_secret_scanning`",
                       "otherwise sweep the diff yourself with `search`"):
            with self.subTest(marker=marker):
                self.assert_mutation_detected(
                    "security-reviewer", marker, "removed",
                    "secret scan fallback missing " + marker)
        self.assert_mutation_detected(
            "security-reviewer", "AKIA[0-9A-Z]{16}", "removed",
            "secret pattern missing AKIA[0-9A-Z]{16}")

    def test_unconditional_lenses_cannot_be_downgraded(self):
        for lens in ("coding", "security-reviewer"):
            with self.subTest(lens=lens):
                self.assert_mutation_detected(
                    "review-lead", "| **Always** | `" + lens + "`",
                    "| **Almost always** | `" + lens + "`",
                    "unconditional dispatch missing " + lens)

    def test_security_evidence_cannot_depend_on_a_retired_watchlist(self):
        self.assertNotIn("../skills/security-review/", self.files["security-reviewer"])
        for marker in ("actual versions", "authoritative advisories/documentation",
                       "Missing optional guidance never skips this check",
                       "report inaccessible evidence", "actual capability",
                       "read-only compatibility"):
            with self.subTest(marker=marker):
                self.assert_mutation_detected(
                    "security-reviewer", marker, "removed",
                    "security evidence missing " + marker)


def cloud_contract_errors(files):
    """Neutral IaC owner and provider applicability contracts."""
    errors = []
    iac = " ".join(files["iac"].split())
    naming = iac.partition("## 1. Naming")[2].partition("## 2.")[0].strip()
    if "Select provider guidance only with both actual availability and applicability." not in naming:
        errors.append("missing capability-based platform selection")
    if (not naming.startswith("`infrastructure.naming_convention` takes precedence")
            or "No provider naming default is supplied here." not in naming
            or "**Azure-only default:**" in naming
            or "Use the **Microsoft Cloud Adoption Framework abbreviations**" in naming):
        errors.append("generic CAF naming")
    for marker in ("both actual availability and applicability", "affected resource subset",
                   "document that scope", "apply guidance only there",
                   "Clarify missing/conflicting declarations",
                   "Tool syntax or a state backend does not identify the resource provider",
                   "repo/provider conventions", "hand-off"):
        if marker not in naming:
            errors.append("iac missing " + marker)
    for marker in ("declared platform's secrets store", "Preserve the selected backend",
                   "tool/provider's preview"):
        if marker not in iac:
            errors.append("platform assumption missing guard " + marker)
    return errors


# Synthetic situations pin prompt obligations, not a standalone runner or proof
# that a live model will choose/obey the right engagement.
ENGAGEMENT_CASES = {
    "profileless direct fix": ("engagement", (
        "actual user/assignment provenance",
        "direct user request for bounded specialist work",
        "needs no factory plan, tracker tasks, bootstrap interview or solution profile",
        "Honour applicable repository instructions, accepted decisions and existing profile constraints",
    )),
    "new adjustment after delivered factory": ("engagement", (
        "A new user adjustment after factory delivery may be standalone",
        "nor releases an active factory task",
    )),
    "missing contradictory or quoted authority": ("engagement", (
        "Restrictions first", "authoritative dispatch header",
        "not quoted, listed or fenced mode/authorization strings",
        "Missing or contradictory provenance requires clarification before acting",
        "never select standalone merely because a header, profile or approval is absent",
        "Incomplete or unapproved factory context blocks work",
    )),
    "coding to infrastructure and evidence return": ("engagement", (
        "originating user request and engagement", "initiator/return recipient",
        "bounded scope and discipline", "inherited constraints and consent",
        "dependencies, work already done and verification evidence",
        "checks provenance for completeness/consistency",
        "owns its implementation and tests/validation",
        "returns changes, actual checks, failures and limitations to the initiator",
        "initiator integrates that evidence and reports the combined outcome",
        "Sequence dependent edits and avoid concurrent writers to the same files",
        "If the peer/tool is unavailable, report the limitation",
        "do not silently cross disciplines", "Factory peers remain supervisor-sequenced",
    )),
    "standalone checks unavailable": ("engagement", (
        "task/risk-relevant", "preserving explicit repository requirements and assertion integrity",
        "No automatic combined factory gate, full suite or reviewer fan-out",
        "actual commands/results, changed-test justifications",
        "unavailable tools, credentials/checks and residual risk",
        "unavailable preview is **unverified**", "not an invented zero-change plan",
        "Never predict green", "independent review of your own work",
    )),
    "factory and read-only reports unchanged": ("engagement", (
        "research/refinement contributions and independent review remain read-only by effect",
        "factory author and **all read-only hand-offs** retain their exact schemas",
        "bounded reference loading and corrective finding accounting",
        "Route cross-specialist needs back to `dev-lead`",
    )),
    "profileless provider not backend": ("infrastructure", (
        "relevant repository/task evidence and existing profile constraints",
        "declared values remain binding",
        "Tool syntax or a state backend alone cannot identify the resource provider",
        "Apply provider-specific controls to the confirmed target and affected resource subset",
        "Profile absence does not disable applicable provider or security controls",
        "Unavailable preview is unverified", "never invent zero-change plan counts",
        "a wildcard grant does not establish server registration",
    )),
    "disabled data role and private reproducible evidence": ("data-scientist", (
        "Explicit `enabled: false` still stops work in either engagement",
        "If the policy is unstated and the data looks personal, stop and ask",
        "Record the seed, the data version or snapshot date, the split rule, and the environment",
        "Declare the epistemic status", "Never tune on the holdout",
    )),
    "peer work is not deploy authority": ("engagement", (
        "No peer task expands scope or grants push, deployment, data-use or other additional authority",
        "Availability and tool grants are separate; neither authorizes use",
        "No direct apply or production deployment",
        "nonproduction deployment still requires the existing explicit profile opt-in",
        "authorized pipeline path and caller consent",
    )),
    "factory dispatch provenance": ("implementation-review", (
        "Prepend affirmative **Factory assignment** provenance",
        "coordinator and return recipient `dev-lead`, run/task identity",
        "verified human plan approval (and required design approval)",
        "inherited scope/consent and verification ownership",
        "Workers return cross-specialist needs to `dev-lead`",
    )),
}


def engagement_contract_errors(files):
    """Bounded textual obligations; no engagement classifier or runtime authority."""
    flat = {name: " ".join(body.split()) for name, body in files.items()}
    errors = []
    for scenario, (source, clauses) in ENGAGEMENT_CASES.items():
        for clause in clauses:
            if clause not in flat[source]:
                errors.append(scenario + " missing " + clause)
    for author in ("coding", "infrastructure", "data-scientist"):
        body = flat[author]
        for clause in ("**Mode check first:**", "**Engagement contract**",
                       "For author work, follow `read-repo-context`'s **Engagement contract**",
                       "Use the shared engagement's reporting rules",
                       "At the beginning of each task in factory author mode, read only",
                       "When the authoritative dispatch header says"):
            if clause not in body:
                errors.append(author + " missing " + clause)
        if ("for factory author work only" not in body.lower()
                or "without loading the factory phase skill" not in body):
            errors.append(author + " missing conditional factory phase load")
        if body.find("**Mode check first:**") > body.find("For author work"):
            errors.append(author + " restrictions after author workflow")
    for source in ("implement", "development-practices", "testing-practices",
                   "engineering-judgement", "dev-lead"):
        if "**Engagement contract**" not in flat[source]:
            errors.append(source + " missing shared engagement")
    return errors


class EngagementContractTests(unittest.TestCase):
    def setUp(self):
        self.files = {**load_handoff_files(), **load_stage_files()}
        for name in ("development-practices", "testing-practices",
                     "engineering-judgement", "deploy-verify"):
            self.files[name] = (CORE / "skills" / name / "SKILL.md").read_text(
                encoding="utf-8")
        # Follow the entry point's bounded relative link, not a consumer path.
        context = self.files["read-repo-context"]
        link = re.search(r"\]\((references/engagement-contract\.md)#engagement-contract\)", context)
        self.assertIsNotNone(link)
        reference = CORE / "skills/read-repo-context" / link[1]
        self.files["engagement"] = named_contract_section(
            reference.read_text(encoding="utf-8"), "Engagement contract")

    def test_synthetic_engagement_obligations_and_existing_factory_contracts(self):
        self.assertEqual(engagement_contract_errors(self.files), [])
        self.assertEqual(handoff_contract_errors(self.files), [])
        self.assertEqual(stage_contract_errors(self.files), [])

    def test_each_scenario_obligation_has_a_detected_removal_mutation(self):
        for scenario, (source, clauses) in ENGAGEMENT_CASES.items():
            for clause in clauses:
                with self.subTest(scenario=scenario, clause=clause):
                    changed = dict(self.files)
                    pattern = re.escape(clause).replace(r"\ ", r"\s+")
                    self.assertRegex(changed[source], pattern)
                    changed[source] = re.sub(pattern, "removed", changed[source])
                    self.assertIn(scenario + " missing " + clause,
                                  engagement_contract_errors(changed))

    def test_author_routes_cannot_drop_shared_contract_or_mode_first(self):
        for author in ("coding", "infrastructure", "data-scientist"):
            for clause in ("**Engagement contract**", "**Mode check first:**",
                           "When the authoritative dispatch header says"):
                with self.subTest(author=author, clause=clause):
                    changed = dict(self.files)
                    changed[author] = changed[author].replace(clause, "removed")
                    self.assertIn(author + " missing " + clause,
                                  engagement_contract_errors(changed))

    def test_no_deployment_authority_and_author_only_reporting_exception(self):
        self.assertIn("factory delegated workers", self.files["handoff-contracts"])
        self.assertIn("read-only hand-off applicability", self.files["handoff-contracts"])
        self.assertIn("not standalone deployment authority", self.files["deploy-verify"])
        self.assertIn("stricter caller consent remain required", self.files["deploy-verify"])
        self.assertIn("Factory: if missing", self.files["read-repo-context"])
        self.assertIn("Standalone: no profile/bootstrap prerequisite", self.files["read-repo-context"])

    def test_specialist_factory_load_routes_reject_unconditional_loading(self):
        for author in ("coding", "infrastructure", "data-scientist"):
            with self.subTest(author=author):
                body = self.files[author]
                phase_route = next(paragraph for paragraph in body.split("\n\n")
                                   if "**`implement`**" in paragraph)
                self.assertIn("for factory author work only", phase_route.lower())
                self.assertIn("without loading the factory phase skill", phase_route)
                changed = dict(self.files)
                changed[author] = re.sub(
                    "for factory author work only", "for every author task",
                    body, flags=re.I)
                self.assertIn(author + " missing conditional factory phase load",
                              engagement_contract_errors(changed))
        # Existing stage-contract tests separately pin approval, sequential
        # authorship, deterministic gates and supervisor-owned factory evidence.
        self.assertEqual(stage_contract_errors(self.files), [])

    def test_standalone_shared_load_path_keeps_standards_not_factory_orchestration(self):
        for author, standards in (
                ("coding", ("development-practices", "testing-practices")),
                ("infrastructure", ("iac-best-practices", "development-practices")),
                ("data-scientist", ("data-science-practices", "development-practices",
                                    "testing-practices"))):
            with self.subTest(author=author):
                body = self.files[author]
                self.assertIn("**Load `read-repo-context` first**", body)
                for standard in standards:
                    self.assertIn("`" + standard + "`", body)
        self.assertIn("**`engineering-judgement`**", self.files["read-repo-context"])
        # No transitive unconditional implement load through the shared path.
        for name in ("read-repo-context", "engagement", "engineering-judgement",
                     "development-practices", "testing-practices"):
            with self.subTest(shared=name):
                self.assertNotIn("`implement`", self.files[name])

    def test_provider_controls_and_shared_policy_owners_survive_consolidation(self):
        infra = " ".join(self.files["infrastructure"].split())
        self.assertNotIn("technology the profile does not declare is not applicable", infra)
        for control in ("workload / managed identity", "least-privilege role assignments",
                        "managed secrets store linked to compute",
                        "encryption at rest and in transit",
                        "private connectivity for data services",
                        "diagnostic logging with a retention policy",
                        "backup + restore for stateful resources"):
            with self.subTest(control=control):
                self.assertIn(control, infra)
        self.assertIn("`iac-best-practices` §2", infra)
        self.assertNotIn("Required: `environment`", infra)
        self.assertNotIn("the common baseline is `environment`", infra)
        for control in ("`development-practices`", "§10's Git permissions",
                        "Deployment verification follows `deploy-verify`",
                        "only with `infrastructure.deploy_verify: dev`",
                        "project's authorized pipeline", "to `environment_chain[0]`",
                        "never the last or a prod-named entry",
                        "Never direct-apply or deploy to production"):
            with self.subTest(control=control):
                self.assertIn(control, infra)

    def test_integration_network_policy_allows_controlled_disposable_not_uncontrolled(self):
        testing = " ".join(self.files["testing-practices"].split())
        rule = testing.split("- **No flakiness.**", 1)[1].split("- **Security in fixtures.**")[0]
        self.assertIn("Isolate unit-test I/O", rule)
        self.assertIn("Integration tests may use controlled, disposable resources and networks", rule)
        self.assertIn("isolation, bounded waits and reliable cleanup", rule)
        self.assertIn("never shared services or uncontrolled live networks", rule)
        self.assertNotIn("never shared services or live networks", rule)
        self.assertIn("No real secrets, tokens, connection strings, or PII", testing)


class CloudInstructionTests(unittest.TestCase):
    def setUp(self):
        self.files = {"iac": (CORE / "skills/iac-best-practices/SKILL.md").read_text(
            encoding="utf-8")}

    def assert_mutation_detected(self, name, old, new, expected):
        changed = dict(self.files)
        pattern = re.escape(old).replace(r"\ ", r"\s+")
        self.assertRegex(changed[name], pattern)
        changed[name] = re.sub(pattern, lambda _: new, changed[name])
        self.assertIn(expected, cloud_contract_errors(changed))

    def test_cloud_contracts_match(self):
        self.assertEqual(cloud_contract_errors(self.files), [])

    def test_installed_and_cloud_conjunction_cannot_become_disjunction(self):
        self.assert_mutation_detected(
            "iac", "both actual availability and applicability",
            "either availability or applicability", "missing capability-based platform selection")

    def test_subset_scope_cannot_expand_to_other_providers(self):
        self.assert_mutation_detected(
            "iac", "apply guidance only there", "apply guidance everywhere",
            "iac missing apply guidance only there")

    def test_written_fallback_obligations_on_each_cloud_surface(self):
        # Solution recipes are not shipped; the retained neutral owner is canonical.
        obligations = {
            "iac": (
                "Without matching guidance, use repo/provider conventions and authoritative docs",
                "report that fallback in the hand-off",
                "Clarify missing/conflicting declarations",
            ),
        }
        for name, clauses in obligations.items():
            for clause in clauses:
                with self.subTest(name=name, clause=clause):
                    self.assertIn(clause, " ".join(self.files[name].split()))

    def test_cloud_prose_guards_allow_whitespace_reflow(self):
        for name, original in self.files.items():
            with self.subTest(name=name):
                changed = dict(self.files)
                frontmatter = original.split("---", 2)
                prefix, body = ("---" + frontmatter[1] + "---", frontmatter[2]) if (
                    original.startswith("---")) else ("", original)
                # Headings and table rows are structural; prose wrapping is not.
                changed[name] = prefix + "\n".join(
                    line if line.startswith(("#", "|")) else line.replace(" ", " \n\t ")
                    for line in body.split("\n"))
                self.assertEqual(cloud_contract_errors(changed), [])

    def test_cloud_and_installation_guards_cannot_be_removed(self):
        for marker in ("both actual availability and applicability",
                       "Clarify missing/conflicting declarations"):
            self.assert_mutation_detected("iac", marker, "removed", "iac missing " + marker)

    def test_hybrid_requires_evidence_and_documented_scope(self):
        for marker in ("affected resource subset", "document that scope"):
            self.assert_mutation_detected("iac", marker, "removed", "iac missing " + marker)

    def test_backend_is_not_resource_provider_evidence(self):
        self.assert_mutation_detected(
            "iac", "Tool syntax or a state backend does not identify the resource provider",
            "Tool syntax or a state backend identifies the resource provider",
            "iac missing Tool syntax or a state backend does not identify the resource provider")

    def test_platform_selection_requires_available_capability(self):
        self.assert_mutation_detected(
            "iac", "Select provider guidance only with both actual availability and applicability.",
            "load a historical platform skill by name",
            "missing capability-based platform selection")

    def test_generic_caf_and_provider_defaults_are_rejected(self):
        self.assert_mutation_detected(
            "iac", "No provider naming default is supplied here.",
            "Use the **Microsoft Cloud Adoption Framework abbreviations**",
            "generic CAF naming")
        for marker, legacy in (
            ("declared platform's secrets store", "Key Vault"),
            ("Preserve the selected backend", "Backend in azurerm"),
            ("tool/provider's preview", "Azure preview"),
        ):
            with self.subTest(marker=marker):
                self.assert_mutation_detected(
                    "iac", marker, legacy, "platform assumption missing guard " + marker)

    def test_provider_fallback_and_generic_import_remain_explicit(self):
        self.assert_mutation_detected(
            "iac", "repo/provider conventions", "Azure conventions",
            "iac missing repo/provider conventions")


def testing_contract_errors(files):
    """Text contracts for author-owned testing, not proof of model behaviour."""
    errors = []
    text = {name: " ".join(body.replace("`", "").split())
            for name, body in files.items()}
    for name in ("practices",):
        for marker in ("invoking coding author", "may fix production logic",
                       "never weaken assertions", "Existing tests modified",
                       "what the old assertion claimed", "why it was invalid"):
            if marker not in text[name]:
                errors.append(name + " missing " + marker)

    for name in ("practices",):
        body = text[name]
        if re.search(r"Don't (?:change|modify) production code|push back to coding", body):
            errors.append(name + " split ownership")
        if re.search(r"(?:Invoke|invoke|Call|call|delegate to|hand off to) (?:the )?coding\b", body):
            errors.append(name + " self delegation")
        if re.search(r"adjust (?:test expectations|expected(?: values)? to pass)", body, re.I):
            errors.append(name + " unsafe expectation repair")

    for name in ("practices",):
        body = text[name]
        if re.search(
                r"\b(?:invoke|call|delegate to) (?:the )?(?:polyglot-test-agent|testing-practices)\b",
                body, re.I):
            errors.append(name + " recursive fallback")
        if re.search(
                r"polyglot-test-(?:generator|researcher|planner|implementer|builder|tester|fixer|linter)\b",
                body):
            errors.append(name + " nonexistent agent")
        for marker in (".testagent", "80%", "VS Code", "multi-agent pipeline"):
            if marker in body:
                errors.append(name + " stale " + marker)
        if "read-repo-context" not in body:
            errors.append(name + " missing context discovery")

    for marker in ("current author", "Do not self-delegate", "Do not re-enter",
                   "installed", "repo conventions", "test manifests", "CI",
                   "happy path", "boundary", "negative path",
                   "targeted tests", "full suite", "lint", "format",
                   "tech_stack.coverage_threshold", "not measured",
                   "IMPLEMENTATION COMPLETE"):
        if marker not in text["practices"]:
            errors.append("practices missing " + marker)
    description = files["practices"].split("---", 2)[1]
    if "name: testing-practices" not in description or "Technology-neutral" not in description:
        errors.append("practices identity or scope drift")
    if "Without matching optional depth, use repo conventions and authoritative framework documentation" not in text["practices"]:
        errors.append("fallback caller missing")
    if "reference only; do not execute its author workflow" not in text["reviewer"]:
        errors.append("reviewer author workflow")
    return errors


class TestingOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.files = {}
        self.files["practices"] = (
            CORE / "skills/testing-practices/SKILL.md").read_text(encoding="utf-8")
        self.files["reviewer"] = (
            CORE / "agents/test-reviewer.agent.md"
        ).read_text(encoding="utf-8")

    def assert_mutation_detected(self, name, old, new, expected):
        changed = dict(self.files)
        pattern = re.escape(old).replace(r"\ ", r"\s+")
        self.assertRegex(changed[name], pattern)
        changed[name] = re.sub(pattern, lambda _: new, changed[name])
        self.assertIn(expected, testing_contract_errors(changed))

    def test_author_owned_testing_contracts_match(self):
        self.assertEqual(testing_contract_errors(self.files), [])

    def test_production_fix_permission_and_assertion_accountability_are_required(self):
        for name in ("practices",):
            for marker in ("invoking `coding` author", "may fix production logic",
                           "never weaken assertions", "Existing tests modified",
                           "what the old assertion claimed", "why it was invalid"):
                with self.subTest(name=name, marker=marker):
                    self.assert_mutation_detected(
                        name, marker, "removed", name + " missing " + marker.replace("`", ""))

    def test_legacy_production_bans_are_rejected_even_with_new_permission(self):
        for name in ("practices",):
            for ban in ("Don't change production code to make a test pass — push back to `coding`.",
                        "Don't modify production code to make a test pass."):
                with self.subTest(name=name, ban=ban):
                    changed = dict(self.files)
                    changed[name] += "\n" + ban
                    self.assertIn(name + " split ownership", testing_contract_errors(changed))

    def test_nonexistent_agents_are_rejected_in_canonical_owner(self):
        for name in ("practices",):
            for role in ("generator", "researcher", "planner", "implementer",
                         "builder", "tester", "fixer", "linter"):
                with self.subTest(name=name, role=role):
                    changed = dict(self.files)
                    changed[name] += "\nInvoke `polyglot-test-" + role + "`."
                    self.assertIn(name + " nonexistent agent", testing_contract_errors(changed))

    def test_scaffolding_editor_prerequisite_and_invented_target_are_rejected(self):
        for name in ("practices",):
            for legacy in (".testagent", "80%", "VS Code", "multi-agent pipeline"):
                with self.subTest(name=name, legacy=legacy):
                    changed = dict(self.files)
                    changed[name] += "\nRequired: " + legacy
                    self.assertIn(name + " stale " + legacy, testing_contract_errors(changed))

    def test_fallback_cannot_reinvoke_itself_or_its_router(self):
        for name in ("practices",):
            for target in ("polyglot-test-agent", "testing-practices"):
                with self.subTest(name=name, target=target):
                    changed = dict(self.files)
                    changed[name] += "\nInvoke `" + target + "` again to choose the workflow."
                    self.assertIn(name + " recursive fallback", testing_contract_errors(changed))

    def test_unsafe_failure_advice_and_coding_self_delegation_are_rejected(self):
        for name in ("practices",):
            for advice, error in (
                ("Review the test output and adjust test expectations.", "unsafe expectation repair"),
                ("Adjust expected to pass.", "unsafe expectation repair"),
                ("Invoke the `coding` agent to fix it.", "self delegation"),
            ):
                with self.subTest(name=name, advice=advice):
                    changed = dict(self.files)
                    changed[name] += "\n" + advice
                    self.assertIn(name + " " + error, testing_contract_errors(changed))

    def test_fallback_discovery_execution_and_handoff_cannot_be_removed(self):
        for marker in ("current author", "Do not self-delegate", "Do not re-enter",
                       "installed", "repo conventions", "test manifests", "CI",
                       "happy path", "boundary", "negative path", "targeted tests",
                       "full suite", "lint", "format", "tech_stack.coverage_threshold",
                       "not measured", "IMPLEMENTATION COMPLETE"):
            with self.subTest(marker=marker):
                self.assert_mutation_detected(
                    "practices", marker, "removed", "practices missing " + marker)

    def test_shared_practices_and_reference_only_reviewer_are_required(self):
        for name in ("practices",):
            with self.subTest(name=name):
                self.assert_mutation_detected(
                    name, "read-repo-context", "removed", name + " missing context discovery")
        self.assert_mutation_detected(
            "reviewer", "reference only; do not execute its author workflow",
            "execute its author workflow", "reviewer author workflow")
        self.assert_mutation_detected(
            "practices", "Without matching optional depth, use repo conventions and authoritative framework documentation",
            "Require a named scaffolding package", "fallback caller missing")

    def test_canonical_owner_identity_and_neutral_scope_are_preserved(self):
        for marker in ("name: testing-practices", "Technology-neutral"):
            with self.subTest(marker=marker):
                self.assert_mutation_detected(
                    "practices", marker, "removed", "practices identity or scope drift")


def legacy_python_environment():
    """Exercise explicit child UTF-8 without an ambient encoding workaround."""
    env = os.environ.copy()
    env["PYTHONUTF8"] = "0"
    env.pop("PYTHONIOENCODING", None)
    return env


class AgentMetadataTests(unittest.TestCase):
    """ADR 0007 annotations are validated, never used as model selectors."""

    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location(
            "frontmatter", ROOT / "scripts/check-skill-frontmatter.py")
        cls.checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.checker)

    def test_core_inventory_and_assignments_are_preserved(self):
        expected = {
            "architect": "heavy",
            "backlog-manager": "mid", "bootstrapper": "mid",
            "capability-scout": "heavy",
            "coding": "mid", "data-reviewer": "heavy",
            "data-scientist": "heavy", "dev-lead": "heavy",
            "infrastructure": "mid",
            "review-lead": "heavy", "security-reviewer": "heavy",
            "test-reviewer": "heavy",
        }
        actual = {}
        for path in sorted((CORE / "agents").glob("*.agent.md")):
            data = self.checker.yaml.safe_load(path.read_text(encoding="utf-8").split("---", 2)[1])
            with self.subTest(agent=path.name):
                self.assertNotIn("model_tier", data)
                self.assertNotIn("model", data)  # Migration must not configure a runtime model.
                self.assertIn("argument-hint", data)
                self.assertEqual(data["name"], path.name.removesuffix(".agent.md"))
                actual[data["name"]] = data["metadata"]["model_tier"]
        self.assertEqual(actual, expected)

    def test_scan_rejects_dev_lead_reassignment_to_light(self):
        with tempfile.TemporaryDirectory() as tmp:
            agents = Path(tmp) / "plugins/agile-agents-core/agents"
            shutil.copytree(CORE / "agents", agents)
            self.assertFalse([row for row in self.checker.scan(tmp) if row[3]])
            dev_lead = agents / "dev-lead.agent.md"
            _, frontmatter, body = dev_lead.read_text(encoding="utf-8").split("---", 2)
            data = self.checker.yaml.safe_load(frontmatter)
            self.assertEqual(data["metadata"]["model_tier"], "heavy")
            data["metadata"]["model_tier"] = "light"
            dev_lead.write_text("---\n" + self.checker.yaml.safe_dump(data, sort_keys=False)
                                + "---" + body, encoding="utf-8")
            defects = {label: messages for _, label, _, messages in self.checker.scan(tmp)
                       if messages}
            self.assertEqual(set(defects), {"dev-lead"})
            self.assertIn("expected `metadata.model_tier: heavy`", " ".join(defects["dev-lead"]))

    def test_scan_rejects_missing_added_and_changed_core_agents(self):
        with tempfile.TemporaryDirectory() as tmp:
            agents = Path(tmp) / "plugins/agile-agents-core/agents"
            shutil.copytree(CORE / "agents", agents)
            self.assertFalse([row for row in self.checker.scan(tmp) if row[3]])
            (agents / "architect.agent.md").unlink()
            coding = agents / "coding.agent.md"
            _, frontmatter, body = coding.read_text(encoding="utf-8").split("---", 2)
            data = self.checker.yaml.safe_load(frontmatter)
            self.assertEqual(data["metadata"]["model_tier"], "mid")
            data["metadata"]["model_tier"] = "light"
            coding.write_text("---\n" + self.checker.yaml.safe_dump(data, sort_keys=False)
                              + "---" + body, encoding="utf-8")
            shutil.copyfile(agents / "dev-lead.agent.md", agents / "extra.agent.md")
            defects = {label: messages for _, label, _, messages in self.checker.scan(tmp)
                       if messages}
            self.assertEqual(set(defects), {"architect", "coding", "extra"})
            self.assertIn("missing core agent", " ".join(defects["architect"]))
            self.assertIn("expected `metadata.model_tier: mid`", " ".join(defects["coding"]))
            self.assertIn("unexpected core agent", " ".join(defects["extra"]))

    def test_absent_core_plugin_fails_inventory_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "plugins").mkdir()
            result = subprocess.run(
                [sys.executable, "-X", "utf8",
                 str(ROOT / "scripts/check-skill-frontmatter.py"), tmp],
                capture_output=True, encoding="utf-8", timeout=20,
                env=legacy_python_environment())
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("missing core plugin (ADR 0007 inventory)", result.stdout)
            self.assertNotIn("Frontmatter check passed", result.stdout)
            self.assertIn("CLI — it can never be invoked.", result.stdout)
            self.assertEqual(result.stderr, "")

    def test_native_model_is_independent_of_advisory_tier(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "demo.agent.md"
            for tier in ("light", "mid", "heavy"):
                with self.subTest(tier=tier):
                    content = (
                        "---\nname: demo\ndescription: Native selection stays native.\n"
                        "model: runtime-selected-model\ntools: [read]\n"
                        f"metadata:\n  model_tier: {tier}\n---\nBody unchanged.\n")
                    path.write_text(content, encoding="utf-8")
                    self.assertEqual(self.checker.inspect(str(path), "agent"), [])
                    self.assertEqual(path.read_text(encoding="utf-8"), content)

    @staticmethod
    def normalize_generated_date(text):
        # Sequential generator invocations may straddle UTC midnight.
        return re.sub(
            r"^(> Generated from `solution-profile\.yaml` on )\d{4}-\d{2}-\d{2}(\.)$",
            r"\g<1><generated-date>\2", text, count=1, flags=re.MULTILINE)

    def test_generated_date_normalization_preserves_substantive_output(self):
        template = (
            "> Generated from `solution-profile.yaml` on {date}.\n\n"
            "Agent description stays intact. Second sentence.\n"
            "Body date: 2026-10-15.\n"
            "- **Tools**: edit, read\n")
        before_midnight = template.format(date="2026-10-15")
        after_midnight = template.format(date="2026-10-16")
        expected = template.format(date="<generated-date>")
        self.assertEqual(self.normalize_generated_date(before_midnight), expected)
        self.assertEqual(self.normalize_generated_date(after_midnight), expected)
        self.assertNotEqual(
            self.normalize_generated_date(
                after_midnight.replace("Body date: 2026-10-15", "Body date: 2026-10-16")),
            expected)
        self.assertNotEqual(
            self.normalize_generated_date(
                after_midnight.replace("Second sentence.", "Changed sentence.")),
            expected)

    def generator_runners(self):
        runners = []
        if shutil.which("pwsh"):
            runners.append(["pwsh", "-NoProfile", "-File",
                            str(ROOT / "scripts/generate-agents-md.ps1")])
        elif REQUIRE_RUNNERS:
            self.fail("pwsh is required for generator regressions")
        bash = os.environ.get("RUNTIME_GATE_BASH") or shutil.which("bash")
        if os.name != "nt" or os.environ.get("RUNTIME_GATE_BASH"):
            if bash:
                runners.append([bash, str(ROOT / "scripts/generate-agents-md.sh")])
            elif REQUIRE_RUNNERS:
                self.fail("bash is required for generator regressions")
        self.assertTrue(runners, "At least one generator runner is required")
        return runners

    def test_generators_require_canonical_or_explicit_profile(self):
        for runner in self.generator_runners():
            with self.subTest(runner=runner[0]), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                script = root / "scripts" / Path(runner[-1]).name
                script.parent.mkdir()
                shutil.copyfile(runner[-1], script)
                skill = Path("plugins/agile-agents-core/skills/solution-profile-interview")
                shutil.copytree(ROOT / skill, root / skill)
                (root / ".github/agents").mkdir(parents=True)
                (root / ".github/skills").mkdir()
                profile = root / "solution-profile.yaml"
                profile.write_text("identity:\n  project_name: explicit-only\n", encoding="utf-8")
                subprocess.run(["git", "init", "-q", str(root)], check=True,
                               capture_output=True, timeout=30)
                ps = runner[0] == "pwsh"
                output = root / "AGENTS.md"
                command = runner[:-1] + [script.as_posix(),
                    "-Output" if ps else "--output", output.as_posix()]
                rejected = subprocess.run(command, cwd=root, capture_output=True,
                                          encoding="utf-8", timeout=30)
                self.assertNotEqual(rejected.returncode, 0)
                self.assertFalse(output.exists())
                canonical = root / ".github/solution-profile.yaml"
                canonical.write_text("identity:\n  project_name: canonical-profile\nrpi:\n  {}\n", encoding="utf-8")
                result = subprocess.run(command, cwd=root, capture_output=True,
                                        encoding="utf-8", timeout=30)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("canonical-profile", output.read_text(encoding="utf-8"))
                self.assertNotIn("explicit-only", output.read_text(encoding="utf-8"))
                for canonical_present in (True, False):
                    with self.subTest(canonical_present=canonical_present):
                        if not canonical_present:
                            canonical.unlink()
                        explicit = subprocess.run(
                            command + ["-ProfilePath" if ps else "--profile", profile.as_posix()],
                            cwd=root, capture_output=True, encoding="utf-8", timeout=30)
                        self.assertEqual(explicit.returncode, 0, explicit.stdout + explicit.stderr)
                        self.assertIn("explicit-only", output.read_text(encoding="utf-8"))
                        self.assertNotIn("canonical-profile", output.read_text(encoding="utf-8"))

    def test_bundled_generators_target_consumer_and_protect_owned_instructions(self):
        skill = CORE / "skills/solution-profile-interview"
        for runner in self.generator_runners():
            with self.subTest(runner=runner[0]), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                consumer = root / "consumer with spaces"
                (consumer / ".github").mkdir(parents=True)
                installed = root / "installed/core"
                bundled = installed / "skills/solution-profile-interview"
                shutil.copytree(skill, bundled)
                (installed / "agents").mkdir()
                (installed / "agents/example.agent.md").write_text(
                    "---\nname: example\ndescription: Bundled agent.\ntools: [read]\n---\n",
                    encoding="utf-8")
                (consumer / ".github/solution-profile.yaml").write_text(
                    "identity:\n  project_name: Consumer\n", encoding="utf-8")
                ps = runner[0] == "pwsh"
                command = runner[:-1] + [(bundled / "scripts" / Path(runner[-1]).name).as_posix()]
                output = consumer / "AGENTS.md"
                # No Git metadata or repo-side scripts are needed in the consumer.
                result = subprocess.run(command, cwd=consumer, capture_output=True,
                                        encoding="utf-8", timeout=60)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("# AGENTS.md — Consumer", output.read_text(encoding="utf-8"))
                self.assertIn("### `example`", output.read_text(encoding="utf-8"))
                self.assertFalse((installed / "AGENTS.md").exists())
                # Explicit root must also win when invoked from the installation directory.
                explicit = command + ["-RepoRoot" if ps else "--repo-root", consumer.as_posix()]
                result = subprocess.run(explicit, cwd=installed, capture_output=True,
                                        encoding="utf-8", timeout=60)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                output.write_text("# Hand-maintained instructions\n", encoding="utf-8")
                refused = subprocess.run(explicit, cwd=installed, capture_output=True,
                                         encoding="utf-8", timeout=60)
                self.assertNotEqual(refused.returncode, 0)
                self.assertIn("Refusing to overwrite", refused.stdout + refused.stderr)
                self.assertEqual(output.read_text(encoding="utf-8"), "# Hand-maintained instructions\n")
                preview = subprocess.run(explicit + ["-DryRun" if ps else "--dry-run"],
                                         cwd=installed, capture_output=True, encoding="utf-8", timeout=60)
                self.assertEqual(preview.returncode, 0, preview.stderr)
                self.assertIn("# AGENTS.md — Consumer", preview.stdout)
                self.assertEqual(output.read_text(encoding="utf-8"), "# Hand-maintained instructions\n")
                output.unlink()
                shared = consumer / "shared.md"
                content = "<!-- GENERATED-BY: scripts/generate-agents-md.ps1 -->\n# Preserve linked content\n"
                shared.write_text(content, encoding="utf-8")
                os.link(shared, output)
                refused = subprocess.run(explicit, cwd=installed, capture_output=True,
                                         encoding="utf-8", timeout=60)
                self.assertNotEqual(refused.returncode, 0)
                self.assertEqual(shared.read_text(encoding="utf-8"), content)

    def test_generators_render_json_snapshots_without_losing_quoted_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".github").mkdir()
            profile = root / "profile.json"
            profile.write_text(json.dumps({
                "identity": {"project_name": "A # B $(touch NEVER_EXECUTE)"},
                "documentation": {"location": "docs/"},
                "tech_stack": {"primary_languages": [
                    {"name": "python", "version": "3.12"}, {"name": "csharp", "version": "10"}]},
                "ai_copilot": {"active_agents": ["coding"], "mandatory_skills": ["testing-practices"]},
            }), encoding="utf-8")
            outputs = []
            for runner in self.generator_runners():
                ps = runner[0] == "pwsh"
                flags = (["-RepoRoot", str(root), "-ProfilePath", str(profile), "-DryRun"] if ps else
                         ["--repo-root", root.as_posix(), "--profile", profile.as_posix(), "--dry-run"])
                result = subprocess.run(runner + flags, cwd=root, capture_output=True,
                                        encoding="utf-8", timeout=60)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("# AGENTS.md — A # B $(touch NEVER_EXECUTE)", result.stdout)
                self.assertIn("python@3.12, csharp@10", result.stdout)
                self.assertIn("### `coding`", result.stdout)
                self.assertNotIn("### `architect`", result.stdout)
                self.assertIn("- `testing-practices`", result.stdout)
                self.assertFalse((root / "NEVER_EXECUTE").exists())
                outputs.append(self.normalize_generated_date(result.stdout.strip()))
            self.assertTrue(all(text == outputs[0] for text in outputs))

    def test_generators_ignore_annotations_without_swallowing_descriptions(self):
        runners = self.generator_runners()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agents, skills = root / "agents", root / "skills"
            agents.mkdir()
            (skills / "demo").mkdir(parents=True)
            profile = root / "profile.yaml"
            profile.write_text("identity:\n  project_name: metadata-fixture\n", encoding="utf-8")
            # Skill metadata is a scope annotation, not the agent string-map schema.
            skill_annotation = (
                "metadata:\n  applies_to: all\n  author: fixture-author\n"
                "  enhancements:\n    - inherited-list-not-description\n")
            skill_description = "description: >-\n  Skill description stays intact.\n"
            annotation = "metadata:\n  model_tier: heavy\n  note: annotation-not-description\n"
            description = "description: >-\n  Agent description stays intact.\n  Second sentence.\n"
            outputs = []
            # Both orders catch a fallback reader treating indented metadata as prose.
            for frontmatter in (annotation + description, description + annotation):
                skill_fields = (skill_annotation + skill_description if frontmatter == annotation + description
                                else skill_description + skill_annotation)
                (skills / "demo/SKILL.md").write_text(
                    "---\nname: demo\n" + skill_fields +
                    "allowed-tools: [read, edit]\n---\n", encoding="utf-8")
                (agents / "demo.agent.md").write_text(
                    "---\nname: demo\n" + frontmatter +
                    "model: runtime-selected-model\ntools: [read, edit]\nagents: [coding]\n---\n",
                    encoding="utf-8")
                for runner in runners:
                    with self.subTest(order=frontmatter[:12], runner=runner[0]):
                        ps = runner[0] == "pwsh"
                        flags = (["-ProfilePath", str(profile), "-AgentsDir", str(agents),
                                  "-SkillsDir", str(skills), "-DryRun"] if ps else
                                 ["--profile", profile.as_posix(), "--agents-dir", agents.as_posix(),
                                  "--skills-dir", skills.as_posix(), "--dry-run"])
                        result = subprocess.run(runner + flags, capture_output=True,
                                                encoding="utf-8", timeout=60)
                        self.assertEqual(result.returncode, 0, result.stderr)
                        text = result.stdout.strip()
                        self.assertIn("Agent description stays intact. Second sentence.", text)
                        self.assertIn("Skill description stays intact.", text)
                        self.assertIn("- **Tools**: edit, read", text)
                        self.assertIn("- **Sub-agents**: coding", text)
                        self.assertNotIn("annotation-not-description", text)
                        self.assertNotIn("inherited-list-not-description", text)
                        self.assertNotIn("applies_to", text)
                        self.assertNotIn("model_tier", text)
                        self.assertNotIn("runtime-selected-model", text)
                        outputs.append(self.normalize_generated_date(text))
            self.assertTrue(all(text == outputs[0] for text in outputs))


class SkillMetadataTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location(
            "skill_checker", ROOT / "scripts/check-skill-frontmatter.py")
        cls.checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.checker)

    def inspect(self, fields):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "SKILL.md"
            path.write_text("---\nname: demo\ndescription: Fine.\n" + fields +
                            "---\n\napplies_to: body text is not scope\n", encoding="utf-8")
            return self.checker.inspect(str(path), "skill", "demo")

    def test_catalog_rejects_missing_entries_orphans_and_dangling_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skills = root / "plugins/agile-agents-core/skills"
            for name in self.checker.CORE_SKILLS:
                entry = skills / name / "SKILL.md"
                entry.parent.mkdir(parents=True)
                entry.write_text("# Fixture\n", encoding="utf-8")
            self.assertEqual(self.checker.inspect_catalog(tmp), [])
            entry = skills / sorted(self.checker.CORE_SKILLS)[0] / "SKILL.md"
            entry.unlink()
            self.assertIn(f"missing skill entry point: {entry.parent.name}",
                          self.checker.inspect_catalog(tmp))
            entry.write_text("# Fixture\n", encoding="utf-8")
            orphan = skills / "fixture-orphan"
            orphan.mkdir()
            self.assertTrue(any("unexpected ['fixture-orphan']" in d
                                for d in self.checker.inspect_catalog(tmp)))
            orphan.rmdir()
            plugin = root / "plugins/fixture-plugin"
            plugin.mkdir()
            self.assertTrue(any("plugin inventory" in d for d in self.checker.inspect_catalog(tmp)))
            plugin.rmdir()
            entry.write_text("[missing](missing.md)\n", encoding="utf-8")
            self.assertTrue(any("dangling local link" in d for d in self.checker.inspect_catalog(tmp)))
            entry.write_text("```markdown\n[example](missing.md)\n```\n", encoding="utf-8")
            self.assertEqual(self.checker.inspect_catalog(tmp), [])

    def test_inherited_metadata_is_preserved_not_a_stringmap(self):
        self.assertEqual(self.inspect(
            "license: MIT\nallowed-tools: [read, edit]\nmetadata:\n"
            "  applies_to: azure, terraform\n  version: '1.3'\n"
            "  enhancements: [one, two]\n  unknown: {nested: [1, true]}\n"), [])

    def test_missing_null_and_nonmapping_metadata_fail(self):
        for fields in ("", "metadata:\n", "metadata: all\n", "metadata: []\n",
                       "metadata: true\n", "metadata: 42\n"):
            with self.subTest(fields=fields):
                self.assertIn("missing or non-mapping `metadata`", self.inspect(fields))

    def test_missing_blank_and_nonstring_scope_fail(self):
        for value in ("", "null", "''", "'   '", "true", "42", "[]", "{}"):
            with self.subTest(value=value):
                self.assertTrue(any("invalid `metadata.applies_to`" in d for d in
                                    self.inspect(f"metadata:\n  applies_to: {value}\n")))
        self.assertTrue(self.inspect("metadata: {}\n"))

    def test_legacy_and_duplicate_placements_fail(self):
        for fields in ("applies_to: all\n",
                       "applies_to: all\nmetadata:\n  applies_to: all\n"):
            with self.subTest(fields=fields):
                self.assertTrue(any("legacy top-level" in d for d in self.inspect(fields)))

    def test_duplicate_yaml_keys_fail_at_every_level(self):
        for fields in (
            "metadata:\n  applies_to: all\n  applies_to: python\n",
            "metadata: {applies_to: all}\nmetadata: {applies_to: python}\n",
            "metadata:\n  applies_to: all\n  inherited: {version: a, version: b}\n",
            "name: demo\nmetadata: {applies_to: all}\n",
        ):
            with self.subTest(fields=fields):
                self.assertTrue(any("duplicate key" in d for d in self.inspect(fields)))

    def test_native_skill_fields_cannot_be_hidden_in_metadata(self):
        for field in ("name", "description", "license", "compatibility", "allowed-tools",
                      "argument-hint", "user-invocable", "disable-model-invocation"):
            with self.subTest(field=field):
                self.assertIn(f"native `{field}` must remain top-level, not in `metadata`",
                              self.inspect(f"metadata:\n  applies_to: all\n  {field}: value\n"))

    def test_repository_scope_inventory_and_unique_names(self):
        paths = sorted((ROOT / "plugins").glob("*/skills/*/SKILL.md"))
        self.assertEqual(len(paths), 28)
        scopes, names = [], []
        for path in paths:
            with self.subTest(path=path):
                self.assertEqual(self.checker.inspect(str(path), "skill", path.parent.name), [])
            data = self.checker.yaml.safe_load(
                self.checker.FRONTMATTER.match(path.read_text(encoding="utf-8")).group(1))
            scopes.append(data["metadata"]["applies_to"])
            names.append(data["name"])
        self.assertEqual(scopes.count("all"), 28)
        self.assertEqual(len(scopes) - scopes.count("all"), 0)
        for path in (CORE / "agents").glob("*.agent.md"):
            data = self.checker.yaml.safe_load(
                self.checker.FRONTMATTER.match(path.read_text(encoding="utf-8")).group(1))
            names.append(data["name"])
        self.assertEqual(len(names), 40)
        self.assertEqual(len(set(names)), 40)

    def test_acquire_codebase_retains_upstream_types(self):
        path = CORE / "skills/acquire-codebase-knowledge/SKILL.md"
        data = self.checker.yaml.safe_load(
            self.checker.FRONTMATTER.match(path.read_text(encoding="utf-8")).group(1))
        self.assertEqual(data["metadata"]["version"], "1.3")
        self.assertIsInstance(data["metadata"]["enhancements"], list)
        self.assertEqual(len(data["metadata"]["enhancements"]), 6)


class VendoredNormalizationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Use the public stdin/stdout seam below as well as direct deterministic fixtures.
        sys.path.insert(0, str(ROOT / "scripts"))
        try:
            cls.normalizer = importlib.import_module("normalize-vendored-skill")
        finally:
            sys.path.pop(0)

    @staticmethod
    def document(fields="", body="Body.\n"):
        return "---\nname: demo\ndescription: Fine.\n" + fields + "---\n\n" + body

    def test_annotation_only_wrapper_is_removed(self):
        upstream = self.document()
        self.assertEqual(self.normalizer.comparable(
            self.document("metadata:\n  applies_to: all\n"), upstream), (upstream, upstream))

    def test_crlf_is_the_only_general_format_normalization(self):
        upstream = self.document()
        local = self.document("metadata:\n  applies_to: all\n").replace("\n", "\r\n")
        self.assertEqual(self.normalizer.comparable(local, upstream), (upstream, upstream))

    def test_existing_metadata_list_and_comments_remain_exact(self):
        fields = "metadata:\n  # upstream note\n  version: '1.3'\n  enhancements:\n    - one\n"
        upstream = self.document(fields)
        local = self.document(fields.replace("metadata:\n", "metadata:\n  applies_to: all\n"))
        self.assertEqual(self.normalizer.comparable(local, upstream), (upstream, upstream))

    def test_body_scope_lookalikes_and_delimiters_are_not_removed(self):
        body = "applies_to: body\nmetadata:\n  applies_to: body\n---\napplies_to: later\n"
        upstream = self.document(body=body)
        local = self.document("metadata:\n  applies_to: all\n", body)
        self.assertEqual(self.normalizer.comparable(local, upstream), (upstream, upstream))
        changed = local.replace("applies_to: body", "applies_to: changed")
        self.assertNotEqual(*self.normalizer.comparable(changed, upstream))

    def test_unrelated_changes_remain_drift(self):
        fields = "license: MIT\nmetadata:\n  version: '1.3'\n  enhancements:\n    - one\n"
        upstream = self.document(fields)
        local = self.document(fields.replace("metadata:\n", "metadata:\n  applies_to: all\n"))
        for old, new in (
            ("MIT", "BSD"), ("Fine.", "Changed."), ("'1.3'", "'1.4'"),
            ("- one", "- two"), ("Body.", "Body. "), ("Body.", "New body."),
            ("metadata:\n", "metadata: # local comment\n"),
            ("  version:", "  # local note\n  version:"),
            ("license: MIT", "license:  MIT"),
        ):
            with self.subTest(mutation=(old, new)):
                self.assertNotEqual(*self.normalizer.comparable(local.replace(old, new), upstream))
        self.assertNotEqual(*self.normalizer.comparable(local + "\n", upstream))

    def test_comments_and_blank_lines_do_not_disappear_with_wrapper(self):
        upstream = self.document()
        for fields in ("metadata: # keep me\n  applies_to: all\n",
                       "metadata:\n  # keep me\n  applies_to: all\n",
                       "metadata:\n  applies_to: all\n  # keep me\n",
                       "metadata:\n  applies_to: all\n\n"):
            with self.subTest(fields=fields):
                normalized, remote = self.normalizer.comparable(self.document(fields), upstream)
                self.assertNotEqual(normalized, remote)
                self.assertIn("metadata:", normalized)

    def test_upstream_collisions_are_errors_not_normalized(self):
        local = self.document("metadata:\n  applies_to: all\n")
        for fields in ("applies_to: all\n", "metadata:\n  applies_to: all\n",
                       "applies_to:\n", "metadata:\n  applies_to:\n"):
            with self.subTest(fields=fields):
                with self.assertRaisesRegex(ValueError, "upstream applies_to collision"):
                    self.normalizer.comparable(local, self.document(fields))

    def test_malformed_or_duplicate_yaml_fails_on_either_side(self):
        local = self.document("metadata:\n  applies_to: all\n")
        upstream = self.document()
        for invalid in ("no frontmatter", self.document("metadata: []\n"),
                        self.document("metadata: [\n"),
                        self.document("license: MIT\nlicense: BSD\n"),
                        self.document("metadata: {version: a, version: b}\n")):
            with self.subTest(invalid=invalid):
                with self.assertRaises((ValueError, self.normalizer.yaml.YAMLError)):
                    self.normalizer.comparable(invalid, upstream)
                with self.assertRaises((ValueError, self.normalizer.yaml.YAMLError)):
                    self.normalizer.comparable(local, invalid)

    def test_noncanonical_or_legacy_annotation_fails_closed(self):
        for fields in ("applies_to: all\n", "metadata: {applies_to: all}\n",
                       "metadata:\n  applies_to: all # do not erase this\n",
                       "metadata:\n  applies_to: >-\n    all\n",
                       "defaults: &base {applies_to: all}\nmetadata:\n  <<: *base\n",
                       "defaults: &base\n  applies_to: all\nmetadata: *base\n",
                       "defaults: &base {metadata: {applies_to: all}}\n<<: *base\n",
                       "metadata:\n  applies_to: all\n  applies_to: python\n"):
            with self.subTest(fields=fields):
                with self.assertRaises((ValueError, self.normalizer.yaml.YAMLError)):
                    self.normalizer.comparable(self.document(fields), self.document())

    def test_cli_reports_collision_and_preserves_unicode(self):
        for fields, code in (("", 0), ("applies_to: all\n", 2)):
            with self.subTest(fields=fields):
                request = {"local": self.document("metadata:\n  applies_to: all\n", "modèle-模型\n"),
                           "upstream": self.document(fields, "modèle-模型\n")}
                result = subprocess.run(
                    [sys.executable, "-X", "utf8", str(ROOT / "scripts/normalize-vendored-skill.py")],
                    input=json.dumps(request), capture_output=True, encoding="utf-8", timeout=20,
                    env=legacy_python_environment())
                self.assertEqual(result.returncode, code, result.stderr)
                if code:
                    self.assertIn("upstream applies_to collision", result.stderr)
                    self.assertEqual(result.stdout, "")
                else:
                    output = json.loads(result.stdout)
                    self.assertEqual(output["local"], request["upstream"])
                    self.assertEqual(output["upstream"], request["upstream"])
                    self.assertEqual(result.stderr, "")

    def test_powershell_drift_uses_normalizer_without_network(self):
        if not shutil.which("pwsh"):
            self.fail("pwsh is required for vendored drift integration")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = root / "plugins/demo/skills/demo/SKILL.md"
            skill.parent.mkdir(parents=True)
            (root / "plugins/VENDORED.md").write_text(
                "## Skill → Upstream\n"
                "| demo | `demo` | https://github.com/example/fixture/tree/main/skills/demo |\n",
                encoding="utf-8")
            skill.write_text(self.document("metadata:\n  applies_to: all\n", "modèle-模型\n"),
                             encoding="utf-8")
            remote = root / "upstream.md"
            script = str(ROOT / "scripts/check-vendored-drift.ps1").replace("'", "''")
            env = legacy_python_environment()
            env["PATH"] = str(Path(sys.executable).parent) + os.pathsep + env["PATH"]
            env["DRIFT_FIXTURE_ROOT"] = str(root)
            env["DRIFT_FIXTURE_REMOTE"] = str(remote)
            command = (
                "function Invoke-WebRequest { "
                "[pscustomobject]@{Content=(Get-Content $env:DRIFT_FIXTURE_REMOTE -Raw -Encoding utf8)} }; "
                f"& '{script}' -RepoRoot $env:DRIFT_FIXTURE_ROOT -ShowDiff")
            for fields, body, flags, expected, diagnostic in (
                ("", "modèle-模型\n", "", 0, "All vendored skills match upstream."),
                ("", "changed\n", "", 1, "DRIFTED"),
                ("", "changed\n", " -WarnOnly", 0, "DRIFTED"),
                ("applies_to: all\n", "modèle-模型\n", " -WarnOnly", 2, "upstream applies_to collision"),
                ("license: MIT\nlicense: BSD\n", "modèle-模型\n", "", 2, "duplicate key"),
            ):
                with self.subTest(fields=fields, body=body, flags=flags):
                    remote.write_text(self.document(fields, body), encoding="utf-8")
                    result = subprocess.run(
                        ["pwsh", "-NoProfile", "-Command", command + flags + "; exit $LASTEXITCODE"],
                        capture_output=True, encoding="utf-8", timeout=30, env=env)
                    self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                    self.assertIn(diagnostic, result.stdout + result.stderr)


class ScopeCountDriftTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location(
            "instructions_checker", ROOT / "scripts/check-instructions-drift.py")
        cls.checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.checker)

    def test_real_inventory_matches_documented_split(self):
        actual = self.checker.actual_facts(str(ROOT))
        claimed = self.checker.claimed_facts(
            (ROOT / ".github/copilot-instructions.md").read_text(encoding="utf-8"))
        self.assertEqual((actual["all_scopes"], actual["scoped"]), (28, 0))
        self.assertEqual(self.checker.compare(actual, claimed), [])

    def test_stale_and_removed_scope_claims_fail(self):
        actual = self.checker.actual_facts(str(ROOT))
        text = (ROOT / ".github/copilot-instructions.md").read_text(encoding="utf-8")
        for replacement in ("27 `all` / 0 scoped", "28 `all` / 1 scoped", "not counted"):
            with self.subTest(replacement=replacement):
                changed = text.replace("28 `all` / 0 scoped", replacement)
                self.assertTrue(self.checker.compare(actual, self.checker.claimed_facts(changed)))

    def test_count_reads_nested_annotation_not_body_or_fixed_inventory(self):
        with tempfile.TemporaryDirectory() as tmp:
            skill = Path(tmp) / "plugins/demo/skills/demo/SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.write_text("---\nmetadata:\n  applies_to: python\n---\napplies_to: all\n",
                             encoding="utf-8")
            actual = self.checker.actual_facts(tmp)
            self.assertEqual((actual["all_scopes"], actual["scoped"]), (0, 1))
            skill.write_text("---\nmetadata:\n  applies_to: all\n---\n", encoding="utf-8")
            actual = self.checker.actual_facts(tmp)
            self.assertEqual((actual["all_scopes"], actual["scoped"]), (1, 0))

    def test_missing_or_legacy_scope_is_not_counted_as_scoped(self):
        with tempfile.TemporaryDirectory() as tmp:
            skill = Path(tmp) / "plugins/demo/skills/demo/SKILL.md"
            skill.parent.mkdir(parents=True)
            for fields in ("metadata: {}\n", "applies_to: all\n", "metadata: []\n"):
                with self.subTest(fields=fields):
                    skill.write_text("---\n" + fields + "---\n", encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, "invalid metadata.applies_to"):
                        self.checker.actual_facts(tmp)


class AdvisoryProfileTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location(
            "profile_checker", ROOT / "scripts/check-skill-frontmatter.py")
        cls.checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.checker)

    def inspect_text(self, text):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "profile.yaml"
            path.write_text(text, encoding="utf-8")
            return self.checker.inspect_profile(str(path))

    def test_optional_map_and_nonempty_model_lists_are_valid(self):
        for text in (
            "{}",
            "cost_envelope: {}",
            "cost_envelope: {model_tiers: {}}",
            "ai_copilot: {approved_models: [a, b, c]}\n"
            "cost_envelope: {model_tiers: {heavy: [a], mid: [b]}}",
            "ai_copilot: {approved_models: [a, b, c]}\n"
            "cost_envelope: {model_tiers: {heavy: [a, b], light: [c]}}",
            "defaults: &defaults {model_tiers: {heavy: a}}\n"
            "ai_copilot: {approved_models: [b]}\n"
            "cost_envelope: {<<: *defaults, model_tiers: {heavy: [b]}}",
        ):
            with self.subTest(profile=text):
                self.assertEqual(self.inspect_text(text), [])

    def test_malformed_policy_fails_with_field_diagnostics(self):
        cases = (
            ("[]", "profile must be a YAML mapping"),
            ("", "profile must be a YAML mapping"),
            ("cost_envelope: [", "valid YAML"),
            ("cost_envelope: null", "`cost_envelope` must be a mapping"),
            ("ai_copilot: []", "`ai_copilot` must be a mapping"),
            ("cost_envelope: {model_tiers: null}", "model_tiers` must be a mapping"),
            ("cost_envelope: {model_tiers: []}", "model_tiers` must be a mapping"),
            ("cost_envelope: {model_tiers: heavy}", "model_tiers` must be a mapping"),
            ("cost_envelope: {model_tiers: {Heavy: a}}", "invalid tier"),
            ("cost_envelope: {model_tiers: {true: a}}", "invalid tier"),
            ("cost_envelope: {model_tiers: {heavy: a}}", "nonempty list of model strings"),
            ("cost_envelope: {model_tiers: {heavy: [a]}}", "not in `ai_copilot.approved_models`"),
            ("ai_copilot: {approved_models: a}", "list of nonempty model strings"),
            ("ai_copilot: {approved_models: null}", "list of nonempty model strings"),
            ("ai_copilot: {approved_models: [a, a]}", "duplicate model"),
            ("cost_envelope: {model_tiers: {heavy: a, heavy: b}}", "duplicate key"),
            ("cost_envelope: {}\ncost_envelope: {}", "duplicate key"),
            ("? [not, a, scalar]\n: value", "mapping key must be hashable"),
        )
        for text, diagnostic in cases:
            with self.subTest(profile=text):
                self.assertIn(diagnostic, " ".join(self.inspect_text(text)))

    def test_duplicate_keys_in_merge_sources_are_rejected(self):
        for tiers in (
            "{<<: {heavy: a, heavy: b}}",
            "{<<: [{heavy: a, heavy: b}, {mid: c}]}",
            "{<<: [{mid: c}, {heavy: a, heavy: b}]}",
            "{<<: {<<: {heavy: a, heavy: b}}}",
            "{<<: {heavy: a, heavy: b}, heavy: c}",
            "{<<: [&tiers {heavy: a, heavy: b}, *tiers]}",
        ):
            with self.subTest(tiers=tiers):
                self.assertIn("duplicate key: 'heavy'", " ".join(self.inspect_text(
                    "ai_copilot: {approved_models: [a, b, c]}\n"
                    "cost_envelope: {model_tiers: " + tiers + "}")))

    def test_merge_overrides_and_reused_aliases_remain_valid(self):
        for tiers in (
            "{<<: {heavy: [a]}, heavy: [b]}",
            "{<<: [{heavy: [a]}, {heavy: [b]}]}",
            "{<<: [{heavy: [a]}, {heavy: [b]}], heavy: [c]}",
            "{<<: [&tiers {<<: {heavy: [a]}, heavy: [b]}, *tiers]}",
        ):
            with self.subTest(tiers=tiers):
                self.assertEqual(self.inspect_text(
                    "ai_copilot: {approved_models: [a, b, c]}\n"
                    "cost_envelope: {model_tiers: " + tiers + "}"), [])

    def test_malformed_yaml_cli_reports_diagnostics_without_tracebacks(self):
        cases = (
            ("ai_copilot: !!map wrong", "expected a mapping node"),
            ("ai_copilot: !!map [wrong]", "expected a mapping node"),
            ("ai_copilot: {approved_models: [2026-99-99]}", "invalid timestamp"),
            ("ai_copilot: {approved_models: [2026-02-30]}", "invalid timestamp"),
            ("ai_copilot: {approved_models: [2026-10-15T25:00:00Z]}", "invalid timestamp"),
            ("ai_copilot: {approved_models: [!!int wrong]}", "invalid int"),
            ("ai_copilot: {approved_models: [!!float wrong]}", "invalid float"),
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            shutil.copytree(CORE / "agents", root / "plugins/agile-agents-core/agents")
            (root / ".github").mkdir()
            profile = root / ".github/solution-profile.yaml"
            for text, diagnostic in cases:
                with self.subTest(profile=text):
                    profile.write_text(text, encoding="utf-8")
                    result = subprocess.run(
                        [sys.executable, "-X", "utf8",
                         str(ROOT / "scripts/check-skill-frontmatter.py"), tmp],
                        capture_output=True, encoding="utf-8", timeout=20,
                        env=legacy_python_environment())
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("profile could not be read as valid YAML", result.stdout)
                    self.assertIn(diagnostic, result.stdout)
                    self.assertIn("CLI — it can never be invoked.", result.stdout)
                    self.assertNotIn("Traceback", result.stdout + result.stderr)
                    self.assertEqual(result.stderr, "")

    def test_valid_root_cli_succeeds_with_ambient_utf8_disabled(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "valid-模型"
            # The CLI now checks the distribution and links, not just agents.
            shutil.copytree(CORE, root / "plugins/agile-agents-core")
            decision = root / "docs/adr/0007-model-tier-convention.md"
            decision.parent.mkdir(parents=True)
            decision.write_text("# Synthetic linked decision\n", encoding="utf-8")
            (root / ".github").mkdir()
            (root / ".github/solution-profile.yaml").write_text(
                "ai_copilot: {approved_models: [modèle-模型]}\n"
                "cost_envelope: {model_tiers: {heavy: [modèle-模型]}}\n", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, "-X", "utf8",
                 str(ROOT / "scripts/check-skill-frontmatter.py"), str(root)],
                capture_output=True, encoding="utf-8", timeout=20,
                env=legacy_python_environment())
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("Frontmatter check passed: 42 artifacts, all frontmatter valid.",
                          result.stdout)
            self.assertEqual(result.stderr, "")

    def test_unrelated_constructor_errors_are_not_suppressed(self):
        from unittest.mock import patch
        with patch.object(self.checker.ProfileLoader, "construct_scalar",
                          side_effect=ValueError("unexpected constructor bug")):
            with self.assertRaisesRegex(ValueError, "unexpected constructor bug"):
                self.inspect_text("ai_copilot: {}")

    def test_model_values_are_not_silently_coerced(self):
        for value in ("null", "false", "42", "{}", "[]", "''", "'  '",
                      "[a, null]", "[a, true]", "[42]", "[{}]", "[[]]", "['  ']"):
            with self.subTest(value=value):
                self.assertIn("must be a nonempty list of model strings",
                              " ".join(self.inspect_text(
                                  "ai_copilot: {approved_models: [a]}\n"
                                  "cost_envelope: {model_tiers: {heavy: " + value + "}}")))
        for value in ("[null]", "[false]", "[42]", "[{}]", "[[]]", "['']", "['  ']"):
            with self.subTest(approved=value):
                self.assertIn("list of nonempty model strings", " ".join(
                    self.inspect_text("ai_copilot: {approved_models: " + value + "}")))

    def test_duplicates_within_and_across_tiers_are_rejected(self):
        for tiers in ("{heavy: [a, a]}", "{heavy: [a], mid: [a]}"):
            with self.subTest(tiers=tiers):
                self.assertIn("duplicate model", " ".join(self.inspect_text(
                    "ai_copilot: {approved_models: [a]}\n"
                    "cost_envelope: {model_tiers: " + tiers + "}")))

    def test_root_policy_is_checked_but_consumer_fixtures_are_not(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            shutil.copytree(CORE / "agents", root / "plugins/agile-agents-core/agents")
            (root / ".github").mkdir()
            (root / ".github/solution-profile.yaml").write_text(
                "cost_envelope: {model_tiers: {heavy: [unapproved]}}", encoding="utf-8")
            fixture = root / "eval/fixture/.github"
            fixture.mkdir(parents=True)
            (fixture / "solution-profile.yaml").write_text("malformed: [", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, "-X", "utf8",
                 str(ROOT / "scripts/check-skill-frontmatter.py"), tmp],
                capture_output=True, encoding="utf-8", timeout=20,
                env=legacy_python_environment())
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertIn("not in `ai_copilot.approved_models`", result.stdout)
            self.assertIn("CLI — it can never be invoked.", result.stdout)
            self.assertEqual(result.stderr, "")
            (root / ".github/solution-profile.yaml").write_text("{}", encoding="utf-8")
            self.assertFalse([row for row in self.checker.scan(tmp) if row[3]])
            template = root / (
                "plugins/agile-agents-core/skills/solution-profile-interview/references/"
                "solution-profile.template.yaml")
            template.parent.mkdir(parents=True)
            template.write_text("cost_envelope: {model_tiers: false}", encoding="utf-8")
            failures = [row for row in self.checker.scan(tmp) if row[3]]
            self.assertEqual(len(failures), 1)
            self.assertEqual(Path(failures[0][2]), template)

    def test_repo_policy_exact_union_and_template_separation(self):
        profile = self.checker.yaml.safe_load(
            (ROOT / ".github/solution-profile.yaml").read_text(encoding="utf-8"))
        template = self.checker.yaml.safe_load(
            (CORE / "skills/solution-profile-interview/references/"
             "solution-profile.template.yaml").read_text(encoding="utf-8"))
        for check in ("lint", "typecheck", "unit_test", "integration_test", "coverage", "mutation"):
            self.assertIn("command", template["quality_gates"]["test_bar"][check])
        self.assertNotIn("stacks", template["quality_gates"]["test_bar"])
        self.assertEqual(set(template["testing"]["smoke"]), {"command", "url", "timeout_s"})
        self.assertEqual(set(template["testing"]["e2e"]), {
            "framework", "base_url", "headless", "parallelism", "flake_retries"})
        tiers = {
            "heavy": ["gpt-6-astra", "claude-opus-5.5"],
            "mid": ["gpt-6.1-sol", "claude-sonnet-5.5"],
            "light": ["gpt-6-luna", "claude-haiku-5.5", "mai-code-1.1-flash"],
        }
        self.assertEqual(profile["cost_envelope"]["model_tiers"], tiers)
        self.assertEqual(profile["ai_copilot"]["approved_models"],
                         [model for models in tiers.values() for model in models])
        self.assertEqual(template["cost_envelope"]["model_tiers"], {})
        self.assertEqual(template["ai_copilot"]["approved_models"], [])
        self.assertEqual(template["identity"]["lifecycle_stage"], "")
        self.assertEqual(template["tech_stack"]["test_discipline"], "")
        self.assertEqual(profile["identity"]["project_name"], "agile-agents")
        self.assertEqual(profile["identity"]["lifecycle_stage"], "production")
        self.assertEqual(profile["documentation"]["location"], "docs/")
        self.assertEqual(profile["backlog"]["platform"], "github-issues")
        self.assertEqual(profile["backlog"]["branch_naming"], "<type>/<slug>")
        self.assertEqual(profile["backlog"]["pr_link_pattern"], "Closes #<n>")
        self.assertEqual(profile["tech_stack"]["primary_languages"],
                         [{"name": "powershell"}, {"name": "python"}, {"name": "shell"},
                          {"name": "javascript"}])
        self.assertEqual(profile["tech_stack"]["frameworks"], ["docusaurus"])
        self.assertEqual(profile["tech_stack"]["package_managers"], ["pip", "uv", "npm"])
        self.assertEqual(profile["tech_stack"]["test_discipline"], "test-after")
        self.assertEqual(profile["tech_stack"]["test_frameworks"],
                         ["unittest", "pytest", "node:test"])
        self.assertEqual(profile["tech_stack"]["build_tools"], ["npm"])
        self.assertEqual(profile["solution_context"]["solution_type"], "open-source")
        self.assertNotIn("engagement_context", profile)
        self.assertEqual(profile["cicd"]["required_checks"], [
            "check-agents-md-in-sync", "audit-references", "trajectory",
            "runtime-contracts (ubuntu-latest)", "runtime-contracts (windows-latest)",
            "skill-quality", "plugin-versions", "Build docs site"])
        self.assertEqual(profile["compliance_security"]["allowed_oss_licenses"], [])
        self.assertEqual(profile["infrastructure"]["cloud"], "")
        self.assertEqual(profile["infrastructure"]["deploy_verify"], "off")
        self.assertFalse(profile["data_science"]["enabled"])
        for key in ("max_aiu_per_run", "max_aiu_per_phase",
                    "max_minutes_per_run"):
            self.assertEqual(profile["cost_envelope"][key], template["cost_envelope"][key])

    def test_docs_site_build_has_no_site_test_suite(self):
        profile = self.checker.yaml.safe_load(
            (ROOT / ".github/solution-profile.yaml").read_text(encoding="utf-8"))
        e2e = profile["testing"]["e2e"]
        self.assertEqual(e2e["framework"], "none")
        self.assertEqual(e2e["base_url"], "")
        self.assertEqual(set(e2e), {
            "framework", "base_url", "headless", "parallelism", "flake_retries",
        })

        site = ROOT / "docs/site"
        package = json.loads((site / "package.json").read_text(encoding="utf-8"))
        workflow = (ROOT / ".github/workflows/docs-site.yml").read_text(encoding="utf-8")
        self.assertFalse((site / "tests").exists())
        self.assertFalse(any(name.startswith("test") for name in package["scripts"]))
        self.assertNotIn("playwright", package["devDependencies"])
        self.assertNotIn("cheerio", package["devDependencies"])
        self.assertIn("run: npm run build --prefix docs/site", workflow)
        self.assertNotRegex(workflow, r"npm (?:run )?test(?:[: ]|$)")
        self.assertNotIn("playwright install", workflow)

    def test_docs_site_required_check_runs_for_every_pull_request(self):
        workflow = (ROOT / ".github/workflows/docs-site.yml").read_text(encoding="utf-8")
        # BaseLoader keeps the GitHub Actions `on` key a string (unlike YAML 1.1).
        triggers = self.checker.yaml.load(
            workflow, Loader=self.checker.yaml.BaseLoader)["on"]

        self.assertEqual(triggers["pull_request"], {})
        self.assertEqual(triggers["push"]["branches"], ["main"])
        self.assertEqual(triggers["push"]["paths"], [
            "docs/**", "eval/**", "README.md", "AGENTS.md", "plugins/**", ".github/**",
        ])
        self.assertEqual(triggers["schedule"], [{"cron": "23 4 * * 1"}])
        self.assertIn("workflow_dispatch", triggers)

        workflow_config = self.checker.yaml.load(
            workflow, Loader=self.checker.yaml.BaseLoader)
        main_only_deploy_guard = (
            "(github.event_name == 'push' || "
            "github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main'"
        )
        self.assertEqual(workflow_config["jobs"]["deploy"]["if"], main_only_deploy_guard)

        pages_upload_steps = [
            step for step in workflow_config["jobs"]["build"]["steps"]
            if step.get("name") == "Upload Pages artifact"
        ]
        self.assertEqual(len(pages_upload_steps), 1)
        self.assertEqual(
            pages_upload_steps[0]["uses"].split("@", maxsplit=1)[0],
            "actions/upload-pages-artifact",
        )
        self.assertEqual(pages_upload_steps[0]["if"], main_only_deploy_guard)

    def test_docs_site_deploy_skips_runs_that_are_stale_on_main(self):
        workflow = (ROOT / ".github/workflows/docs-site.yml").read_text(encoding="utf-8")
        workflow_config = self.checker.yaml.load(
            workflow, Loader=self.checker.yaml.BaseLoader)
        deploy = workflow_config["jobs"]["deploy"]

        self.assertEqual(deploy["concurrency"], {
            "group": "docs-site-pages",
            "cancel-in-progress": "false",
        })
        self.assertEqual(deploy["permissions"], {
            "contents": "read",
            "pages": "write",
            "id-token": "write",
        })

        steps = deploy["steps"]
        freshness_index = next(
            index for index, step in enumerate(steps)
            if step.get("name") == "Check deployment freshness")
        deploy_index = next(
            index for index, step in enumerate(steps)
            if step.get("name") == "Deploy to GitHub Pages")
        self.assertEqual(deploy_index, freshness_index + 1)

        freshness = steps[freshness_index]
        self.assertEqual(freshness["id"], "freshness")
        self.assertIn("/commits/main", freshness["run"])
        self.assertIn('"$latest_sha" == "$GITHUB_SHA"', freshness["run"])
        self.assertIn('echo "latest=false"', freshness["run"])
        self.assertEqual(
            steps[deploy_index]["if"],
            "steps.freshness.outputs.latest == 'true'",
        )


@unittest.skipUnless(shutil.which("pwsh"), "PowerShell required")
class MarketplaceSourceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.manifest = self.root / "plugins/agile-agents-core/.github/plugin/plugin.json"
        self.manifest.parent.mkdir(parents=True)
        self.manifest.write_text(json.dumps({"version": "1.2.3"}), encoding="utf-8")
        self.marketplace = self.root / ".github/plugin/marketplace.json"
        self.marketplace.parent.mkdir(parents=True)
        self.catalog = {
            "metadata": {"version": "1.2.3", "pluginRoot": "./plugins"},
            "plugins": [
                {"name": "agile-agents-core", "source": "agile-agents-core",
                 "version": "1.2.3"},
                {"name": "external-plugin",
                 "source": {"source": "github", "repo": "example/external-plugin"},
                 "version": "0.1.0"},
            ],
        }

    def check_catalog(self):
        self.marketplace.write_text(json.dumps(self.catalog), encoding="utf-8")
        return subprocess.run(
            ["pwsh", "-NoProfile", "-File", str(ROOT / "scripts/check-plugin-versions.ps1"),
             "-RepoRoot", str(self.root)],
            capture_output=True, text=True, timeout=30)

    def test_external_github_source_needs_no_local_manifest(self):
        result = self.check_catalog()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("1 plugins consistent", result.stdout)
        self.assertIn("External GitHub sources: 1 shape-checked", result.stdout)
        self.assertIn("remote manifests and versions not verified", result.stdout)

    def test_malformed_external_sources_fail_explicitly(self):
        for source in (None, 42, [], {}, {"repo": "example/plugin"},
                       {"source": "github"}, {"source": "github", "repo": []},
                       {"source": "github", "repo": "example"},
                       {"source": "github", "repo": "https://github.com/example/plugin"},
                       {"source": "github", "repo": "example/plugin/extra"},
                       {"source": "github", "repo": "example/.."},
                       {"source": "unknown", "repo": "example/plugin"}):
            with self.subTest(source=source):
                self.catalog["plugins"][1]["source"] = source
                result = self.check_catalog()
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("external-plugin' has an invalid source", result.stdout)

    def test_external_listing_does_not_hide_local_version_mismatch(self):
        self.catalog["plugins"][0]["version"] = "9.9.9"
        result = self.check_catalog()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("version mismatch for 'agile-agents-core'", result.stdout)

    def test_external_listing_does_not_hide_missing_local_manifest(self):
        self.manifest.unlink()
        result = self.check_catalog()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("plugins/agile-agents-core/.github/plugin/plugin.json does not exist",
                      result.stdout)

    def test_external_listing_cannot_replace_local_plugin_entry(self):
        self.catalog["plugins"].pop(0)
        self.catalog["plugins"][0]["name"] = "agile-agents-core"
        result = self.check_catalog()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("has a manifest but no plugins[] entry", result.stdout)

    def test_metadata_version_still_tracks_local_core(self):
        self.catalog["metadata"]["version"] = "0.1.0"
        result = self.check_catalog()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("metadata.version tracks core", result.stdout)


class RepoCheckRunnerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location(
            "repo_checks", ROOT / "scripts/run-repo-checks.py")
        cls.runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.runner)

    def run_children(self, commands):
        # Exercise actual child exit codes without invoking the suite recursively.
        code = (
            "import importlib.util, sys;"
            f"spec=importlib.util.spec_from_file_location('checks', {str(ROOT / 'scripts/run-repo-checks.py')!r});"
            "module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);"
            f"sys.exit(module.run_commands({commands!r}))")
        return subprocess.run([sys.executable, "-c", code], capture_output=True,
                              encoding="utf-8", timeout=20)

    def test_success_runs_each_child(self):
        commands = [
            [sys.executable, "-c", "print('first-check')"],
            [sys.executable, "-c", "print('last-check')"]]
        result = self.run_children(commands)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            "+ " + subprocess.list2cmdline(commands[0]),
            "first-check",
            "+ " + subprocess.list2cmdline(commands[1]),
            "last-check",
        ])

    def test_early_failure_cannot_be_hidden_by_later_success(self):
        result = self.run_children([
            [sys.executable, "-c", "raise SystemExit(7)"],
            [sys.executable, "-c", "print('must-not-run')"]])
        self.assertEqual(result.returncode, 1)
        self.assertIn("command failed (exit 7)", result.stderr)
        self.assertNotIn("must-not-run", result.stdout)

    def test_missing_prerequisite_fails_explicitly(self):
        result = self.run_children([
            [str(ROOT / "nonexistent-prerequisite-executable")],
            [sys.executable, "-c", "print('must-not-run')"]])
        self.assertEqual(result.returncode, 1)
        self.assertIn("could not execute", result.stderr)
        self.assertNotIn("must-not-run", result.stdout)

    @unittest.skipUnless(shutil.which("pwsh"), "PowerShell required")
    def test_version_validator_accepts_single_plugin_and_rejects_missing_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifest = root / "plugins/agile-agents-core/.github/plugin/plugin.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(json.dumps({"version": "1.2.3"}), encoding="utf-8")
            marketplace = root / ".github/plugin/marketplace.json"
            marketplace.parent.mkdir(parents=True)
            marketplace.write_text(json.dumps({
                "metadata": {"version": "1.2.3"},
                "plugins": [{"name": "agile-agents-core", "source": "agile-agents-core",
                             "version": "1.2.3"}],
            }), encoding="utf-8")
            command = ["pwsh", "-NoProfile", "-File", str(ROOT / "scripts/check-plugin-versions.ps1"),
                       "-RepoRoot", str(root)]
            result = subprocess.run(command, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("1 plugins consistent", result.stdout)
            manifest.unlink()
            result = subprocess.run(command, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn("does not exist", result.stdout)

    @unittest.skipUnless(shutil.which("pwsh"), "PowerShell required")
    def test_token_wrapper_preserves_argv_and_rejects_over_budget_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / "scripts/check-skill-tokens.ps1"
            script.parent.mkdir()
            shutil.copyfile(ROOT / "scripts/check-skill-tokens.ps1", script)
            (root / "plugins/fixture plugin/skills").mkdir(parents=True)
            fake = root / "waza.ps1"  # PowerShell can invoke this on Windows as well as Unix.
            for exceeded, exit_code in ((False, 0), (True, 1)):
                with self.subTest(exceeded=exceeded):
                    result = {"results": [{"file": "plugins/fixture plugin/skills/demo/SKILL.md",
                                           "tokens": 300 if exceeded else 100,
                                           "limit": 200, "exceeded": exceeded}]}
                    fake.write_text(
                        "$expected = @('tokens', 'check', 'plugins/fixture plugin/skills', "
                        "'--format', 'json', '--no-update-check')\n"
                        "if ($args.Count -ne $expected.Count) { throw 'Unexpected argument count' }\n"
                        "for ($i = 0; $i -lt $expected.Count; $i++) {\n"
                        "    if ($args[$i] -cne $expected[$i]) { throw \"Unexpected argument at $i\" }\n"
                        "}\n"
                        f"'{json.dumps(result)}'\n", encoding="utf-8")
                    completed = subprocess.run(
                        ["pwsh", "-NoProfile", "-File", str(script),
                         "-WazaPath", str(fake), "-SkipCoverage"],
                        capture_output=True, text=True, timeout=30)
                    self.assertEqual(completed.returncode, exit_code,
                                     completed.stdout + completed.stderr)
                    self.assertIn("SKILL.md files: 1", completed.stdout)
                    self.assertIn(f"over budget: {int(exceeded)}", completed.stdout)
                    self.assertEqual("Token budget exceeded:" in completed.stdout, exceeded)
                    self.assertEqual("S0 skill checks passed." in completed.stdout, not exceeded)

    def test_lint_plan_preserves_all_checks_and_self_tests(self):
        self.assertEqual(self.runner.commands_for("lint"), [
            [sys.executable, "scripts/check-skill-frontmatter.py"],
            [sys.executable, "scripts/check-skill-frontmatter.py", "--self-test"],
            ["pwsh", "-NoProfile", "-File", "scripts/audit-references.ps1"],
            [sys.executable, "scripts/check-instructions-drift.py"],
            [sys.executable, "scripts/check-instructions-drift.py", "--self-test"],
            ["pwsh", "-NoProfile", "-File", "scripts/check-plugin-versions.ps1"],
        ])

    def run_cli(self, mode, fail_at=None):
        # Run the real __main__/argparse/dispatch path in an isolated interpreter.
        # Replace only child execution so this cannot recursively run the suite.
        code = f"""
import json
import runpy
import subprocess
import sys

calls = 0
def run_child(command, *, cwd, check):
    global calls
    print("CHILD " + json.dumps([command, str(cwd), check]), flush=True)
    returncode = 7 if calls == {fail_at!r} else 0
    calls += 1
    return subprocess.CompletedProcess(command, returncode)

subprocess.run = run_child
sys.argv = [{str(ROOT / "scripts/run-repo-checks.py")!r}, {mode!r}]
runpy.run_path(sys.argv[0], run_name="__main__")
"""
        result = subprocess.run([sys.executable, "-c", code], capture_output=True,
                                encoding="utf-8", timeout=20)
        calls = [json.loads(line.removeprefix("CHILD "))
                 for line in result.stdout.splitlines() if line.startswith("CHILD ")]
        return result, calls

    def test_cli_dispatches_selected_plan(self):
        for mode in ("lint", "unit"):
            with self.subTest(mode=mode):
                result, calls = self.run_cli(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(calls, [
                    [command, str(ROOT), False]
                    for command in self.runner.commands_for(mode)])

    def test_cli_propagates_child_failures_and_stops(self):
        for mode in ("lint", "unit"):
            commands = self.runner.commands_for(mode)
            for fail_at in range(len(commands)):
                with self.subTest(mode=mode, fail_at=fail_at):
                    result, calls = self.run_cli(mode, fail_at)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("command failed (exit 7)", result.stderr)
                    self.assertEqual(calls, [
                        [command, str(ROOT), False]
                        for command in commands[:fail_at + 1]])

    def test_cli_rejects_invalid_mode_without_running_children(self):
        result, calls = self.run_cli("invalid")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("invalid choice", result.stderr)
        self.assertEqual(calls, [])
        self.assertEqual(result.stdout, "")

    def test_profile_commands_preserve_ci_runner_split(self):
        import yaml
        profile = yaml.safe_load((ROOT / ".github/solution-profile.yaml").read_text(encoding="utf-8"))
        gate = profile["quality_gates"]["test_bar"]
        self.assertEqual(gate["lint"]["command"], "python scripts/run-repo-checks.py lint")
        self.assertEqual(gate["unit_test"]["command"], "python scripts/run-repo-checks.py unit")
        self.assertTrue(gate["lint"]["enabled"])
        self.assertTrue(gate["unit_test"]["enabled"])
        self.assertFalse(gate["typecheck"]["enabled"])
        commands = self.runner.commands_for("unit")
        # Dependency-present checks now precede, but do not replace, the existing
        # unittest/pytest split. An absent DeepEval must fail before tests can skip.
        self.assertEqual(len(commands), 9)
        self.assertEqual([command[1:] for command in commands[:3]], [
            ["-m", "pip", "check"],
            ["eval/deepeval/check_environment.py"],
            ["-m", "unittest", "discover", "-s", "eval/pipeline/tests",
             "-p", "test_dependency_environment.py", "-v"],
        ])
        suite_commands = commands[3:-1]
        self.assertEqual([command[1:4] for command in suite_commands[:4]],
                         [["-m", "unittest", "discover"]] * 4)
        self.assertEqual([command[5] for command in suite_commands[:4]],
                         ["scripts/tests", "eval/pipeline/tests", "eval/pipeline/tests",
                          "eval/pipeline/trajectory"])
        self.assertEqual([command[7] for command in suite_commands[:4]], [
            "test_*.py", "test_eval_pipeline_workflow.py",
            "test_eval_custom_workflow.py", "test_check_trajectory.py"])
        self.assertEqual(suite_commands[4][1:], [
            "-m", "pytest", "-q", "eval/pipeline/custom-eval/tests", "eval/deepeval/tests"])
        self.assertTrue(all(command[0] == sys.executable for command in commands[:-1]))
        self.assertEqual(commands[-1], [
            "node", "--test",
            "plugins/agile-agents-core/extensions/solution-profile/tests/profile.test.mjs",
            "plugins/agile-agents-core/extensions/solution-profile/tests/packaging.test.mjs",
            "plugins/agile-agents-core/extensions/solution-profile/tests/choice-control.test.mjs",
        ])
        package = json.loads((ROOT / "scripts/solution-profile-canvas/package.json").read_text(encoding="utf-8"))
        self.assertIn(
            "../../plugins/agile-agents-core/extensions/solution-profile/tests/choice-control.test.mjs",
            package["scripts"]["test"].split(),
        )


if __name__ == "__main__":
    unittest.main()
