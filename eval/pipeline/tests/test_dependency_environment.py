"""Offline infrastructure tests: uv locks, real closure, CI gates, hash failures.

Run in the locked environment. The synthetic wheel contains metadata only; uv
never builds or executes generated package code, and every install test uses no index.
"""
from __future__ import annotations

from collections import deque
import hashlib
import importlib.metadata as metadata
import importlib.util
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest import mock
import zipfile

from pip._vendor.packaging.markers import default_environment
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.specifiers import SpecifierSet
from pip._vendor.packaging.utils import canonicalize_name
import yaml


ROOT = Path(__file__).resolve().parents[3]
EVAL = ROOT / "eval/deepeval"
LOCK = ROOT / "uv.lock"


def read_lock(*groups):
    """Read the hash-pinned requirements exported from the checked-in uv lock."""
    command = ["uv", "export", "--locked", "--offline", "--no-emit-project",
               "--no-header", "--no-annotate", *groups]
    exported = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=True).stdout
    result = {}
    for line in exported.replace("\\\n", "").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        text, *options = re.split(r"\s+--hash=sha256:", line)
        requirement = Requirement(text)
        assert options and all(re.fullmatch(r"[a-f0-9]{64}", h.strip()) for h in options), line
        assert len(options) == len(set(options)), line
        assert not requirement.url and not requirement.extras, line
        pins = list(requirement.specifier)
        assert len(pins) == 1 and pins[0].operator == "==" and "*" not in pins[0].version, line
        entries = {canonicalize_name(requirement.name): (requirement, set(options))}
        assert not result.keys() & entries.keys(), "duplicate lock requirement"
        result.update(entries)
    return result


def roots():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    return [Requirement(line) for line in project["project"]["dependencies"]]


def active_requirements(lock, environment):
    return {
        name: req for name, (req, _) in lock.items()
        if not req.marker or req.marker.evaluate(dict(environment, extra=""))
    }


def verify_installed_closure(lock):
    """Check actual installed METADATA, including extras, against the active lock."""
    environment = default_environment()
    active = active_requirements(lock, environment)
    pending = deque((req, "") for req in roots())
    visited = set()
    while pending:
        requirement, extra = pending.popleft()
        if requirement.marker and not requirement.marker.evaluate(dict(environment, extra=extra)):
            continue
        name = canonicalize_name(requirement.name)
        assert name in active, f"missing transitive pin: {name}"
        dist = metadata.distribution(name)
        assert dist.version in active[name].specifier, f"installed version differs: {name}"
        assert dist.version in requirement.specifier, f"incompatible transitive pin: {requirement}"
        assert environment["python_full_version"] in SpecifierSet(
            dist.metadata.get("Requires-Python", "")
        ), f"unsupported Python: {name}"
        for context in {""} | set(requirement.extras):
            if (name, context) in visited:
                continue
            visited.add((name, context))
            pending.extend((Requirement(dep), context) for dep in dist.requires or [])
    assert {name for name, _ in visited} == set(active), "lock has unreachable packages"


class LockTests(unittest.TestCase):
    def test_outdated_lock_is_rejected_without_rewriting(self):
        with tempfile.TemporaryDirectory(prefix="eval-uv-lock-") as directory:
            root = Path(directory)
            project = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
            (root / "pyproject.toml").write_text(
                project.replace("pytest==9.1.1", "pytest==9.1.0"), encoding="utf-8"
            )
            original = LOCK.read_bytes()
            (root / "uv.lock").write_bytes(original)
            result = subprocess.run(
                ["uv", "export", "--project", str(root), "--locked", "--offline"],
                capture_output=True, text=True, timeout=30,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual((root / "uv.lock").read_bytes(), original)

    def test_exact_roots_and_shared_yaml(self):
        lock = read_lock()
        self.assertEqual(
            {canonicalize_name(req.name): str(req.specifier) for req in roots()},
            {"deepeval": "==4.1.8", "pip": "", "pytest": "==9.1.1", "pyyaml": "==6.0.3"},
        )
        for req in roots():
            self.assertIn(metadata.version(req.name), req.specifier)
        self.assertEqual(set(read_lock("--only-group", "yaml")), {"pyyaml"})
        self.assertEqual(lock["pyyaml"], read_lock("--only-group", "yaml")["pyyaml"])

    def test_platform_markers_select_windows_only_colorama(self):
        lock = read_lock()
        for version in ("3.11", "3.12"):
            for platform, system in (("win32", "Windows"), ("linux", "Linux")):
                with self.subTest(python=version, platform=platform):
                    env = dict(default_environment(), python_version=version,
                               python_full_version=version + ".0",
                               sys_platform=platform, platform_system=system)
                    active = active_requirements(lock, env)
                    self.assertEqual("colorama" in active, platform == "win32")
                    excluded = {"httpx2-jsfetch"}
                    if platform == "linux":
                        excluded.add("colorama")
                    self.assertEqual(set(active), set(lock) - excluded)

    def test_real_installed_transitive_closure_is_complete_and_consistent(self):
        verify_installed_closure(read_lock())

    def test_missing_transitive_pin_is_detected(self):
        lock = read_lock()
        del lock["idna"]
        with self.assertRaisesRegex(AssertionError, "missing transitive pin: idna"):
            verify_installed_closure(lock)

    def test_incompatible_transitive_pin_is_detected(self):
        lock = read_lock()
        lock["idna"] = (Requirement("idna==0.0.0"), lock["idna"][1])
        with self.assertRaisesRegex(AssertionError, "installed version differs: idna"):
            verify_installed_closure(lock)


class HashEnforcementTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="eval-uv-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.wheel = self.root / "offline_hash_fixture-1.0-py3-none-any.whl"
        prefix = "offline_hash_fixture-1.0.dist-info/"
        with zipfile.ZipFile(self.wheel, "w") as archive:
            for name, content in {
                "METADATA": "Metadata-Version: 2.1\nName: offline-hash-fixture\nVersion: 1.0\n",
                "WHEEL": "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
                "RECORD": "",
            }.items():
                archive.writestr(zipfile.ZipInfo(prefix + name, (2020, 1, 1, 0, 0, 0)), content)
        self.digest = hashlib.sha256(self.wheel.read_bytes()).hexdigest()

    def install(self, *, hashed=True):
        requirement = self.root / "requirements.txt"
        requirement.write_text(
            "offline-hash-fixture==1.0"
            + (f" --hash=sha256:{self.digest}" if hashed else "") + "\n",
            encoding="utf-8",
        )
        return subprocess.run(
            ["uv", "pip", "install", "--no-cache", "--offline", "--no-index",
             "--find-links", str(self.root), "--only-binary=:all:", "--require-hashes",
             "--python", sys.executable, "--no-deps", "--target",
             str(self.root / "installed"), "-r", str(requirement)],
            capture_output=True, text=True, timeout=60,
        )

    def test_correct_hash_installs_metadata_only_wheel(self):
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((self.root / "installed/offline_hash_fixture-1.0.dist-info/METADATA").is_file())

    def test_tampered_artifact_is_rejected(self):
        with zipfile.ZipFile(self.wheel, "a") as wheel:
            wheel.writestr("tampered.txt", "tampered")
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Hash mismatch", result.stderr)

    def test_missing_hash_is_rejected(self):
        result = self.install(hashed=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "all requirements must have a hash, but none were provided for: "
            "offline-hash-fixture==1.0",
            result.stderr,
        )

    def test_missing_artifact_is_rejected_without_resolution_fallback(self):
        self.wheel.unlink()
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "offline-hash-fixture was not found in the provided package locations",
            result.stderr,
        )


class RequiredImportTests(unittest.TestCase):
    def test_real_deepeval_contract_gate(self):
        result = subprocess.run(
            [sys.executable, str(EVAL / "check_environment.py")],
            capture_output=True, text=True, timeout=60,
            env=dict(os.environ, DEEPEVAL_TELEMETRY_OPT_OUT="1"),
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("real import and offline metric OK", result.stdout)

    def test_absent_dependency_fails_required_gate(self):
        result = subprocess.run(
            [sys.executable, "-I", "-S", str(EVAL / "check_environment.py")],
            capture_output=True, text=True, timeout=30,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("No module named 'deepeval'", result.stderr)

    def test_required_fixture_raises_instead_of_skipping_absent_or_broken_import(self):
        spec = importlib.util.spec_from_file_location("eval_conftest", EVAL / "tests/conftest.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for error in (ModuleNotFoundError("missing deepeval"), ImportError("broken dependency")):
            with self.subTest(error=error), mock.patch.dict(os.environ, EVAL_REQUIRE_DEEPEVAL="1"):
                with mock.patch.object(module.importlib, "import_module", side_effect=error):
                    with self.assertRaises(type(error)):
                        module.deepeval_module.__wrapped__()


class WorkflowTests(unittest.TestCase):
    def test_surviving_workflow_suites_run_separately_on_both_operating_systems(self):
        workflow = yaml.safe_load((ROOT / ".github/workflows/eval-skills.yml").read_text(encoding="utf-8"))
        job = workflow["jobs"]["runtime-contracts"]
        self.assertEqual(job["strategy"]["matrix"]["os"], ["ubuntu-latest", "windows-latest"])
        self.assertEqual(job["runs-on"], "${{ matrix.os }}")
        self.assertNotIn("if", job)
        steps = job["steps"]
        for module in ("test_dependency_environment.py", "test_eval_pipeline_workflow.py"):
            with self.subTest(module=module):
                command = f"python -m unittest discover -s eval/pipeline/tests -p {module} -v"
                matches = [step for step in steps if step.get("run") == command]
                self.assertEqual(len(matches), 1)
                step = matches[0]
                self.assertNotIn("if", step)
                self.assertFalse(step.get("continue-on-error", False))

    def test_both_native_lanes_use_clean_hash_installs_and_required_gate(self):
        workflow = yaml.safe_load((ROOT / ".github/workflows/eval-skills.yml").read_text(encoding="utf-8"))
        job = workflow["jobs"]["runtime-contracts"]
        self.assertEqual(job["strategy"]["matrix"]["os"], ["ubuntu-latest", "windows-latest"])
        self.assertEqual(job["env"]["EVAL_REQUIRE_DEEPEVAL"], "1")
        self.assertEqual(job["env"]["DEEPEVAL_TELEMETRY_OPT_OUT"], "1")
        steps = job["steps"]
        setup = next(s for s in steps if s.get("uses", "").startswith("actions/setup-python@"))
        self.assertEqual(setup["with"]["python-version"], "3.12")
        setup_index = next(i for i, s in enumerate(steps) if s.get("uses") == "./.github/actions/setup-eval")
        gate_index = next(i for i, s in enumerate(steps) if s.get("run") == "python eval/deepeval/check_environment.py")
        tests_index = next(i for i, s in enumerate(steps) if "python -m pytest" in s.get("run", ""))
        self.assertLess(setup_index, gate_index)
        self.assertLess(gate_index, tests_index)
        action = yaml.safe_load((ROOT / ".github/actions/setup-eval/action.yml").read_text())
        setup_uv, install = action["runs"]["steps"]
        self.assertRegex(setup_uv["uses"], r"^astral-sh/setup-uv@[a-f0-9]{40}$")
        self.assertEqual(setup_uv["with"]["version"], "0.13.13")
        run = install["run"]
        ordered = ["python -m venv", "uv export --locked --offline", "pip --isolated download",
                   "uv pip install --no-cache --offline --no-index", "-m pip check", "GITHUB_PATH"]
        positions = [run.index(part) for part in ordered]
        self.assertEqual(positions, sorted(positions))
        lines = [line.strip() for line in run.splitlines()]
        guarded_commands = [
            "python -m venv $venv",
            "uv export --locked --offline --no-emit-project @groups --output-file $requirements",
            "& $python -m pip --isolated download --index-url https://pypi.org/simple "
            "--require-hashes --only-binary=:all: --dest $wheels --requirement $requirements",
            "uv pip install --no-cache --offline --no-index --find-links $wheels "
            "--require-hashes --only-binary=:all: --python $python --requirement $requirements",
            "& $python -m pip check",
        ]
        for command in guarded_commands:
            with self.subTest(command=command):
                command_index = lines.index(command)
                self.assertEqual(
                    lines[command_index + 1],
                    "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
                )
        download = next(line for line in run.splitlines() if "pip --isolated download" in line)
        install_line = next(line for line in run.splitlines() if "uv pip install" in line)
        for line in (download, install_line):
            self.assertIn("--require-hashes", line)
            self.assertIn("--only-binary=:all:", line)
            self.assertNotIn("--no-deps", line)
        self.assertIn("--find-links", install_line)
        self.assertTrue(all(not s.get("continue-on-error", False) for s in steps))

    def test_setup_action_failure_propagates_and_stops_later_commands(self):
        action = yaml.safe_load((ROOT / ".github/actions/setup-eval/action.yml").read_text())
        run = action["runs"]["steps"][1]["run"]
        prefixes = (
            "python -m venv ",
            "uv export ",
            "& $python -m pip --isolated download ",
            "uv pip install ",
            "& $python -m pip check",
        )
        source_lines = run.splitlines()
        operations = [
            (line_number, line.strip())
            for line_number, line in enumerate(source_lines)
            if line.strip().startswith(prefixes)
        ]
        self.assertEqual(len(operations), len(prefixes), run)

        def quote(value):
            return "'" + str(value).replace("'", "''") + "'"

        with tempfile.TemporaryDirectory(prefix="setup-eval-failure-") as directory:
            root = Path(directory)
            helper = root / "fake_setup_command.py"
            helper.write_text(
                "import sys\nfrom pathlib import Path\n"
                "with Path(sys.argv[1]).open('a', encoding='utf-8') as calls:\n"
                "    calls.write(sys.argv[2] + '\\n')\n"
                "raise SystemExit(int(sys.argv[3]))\n",
                encoding="utf-8",
            )
            operation_numbers = {
                line_number: number for number, (line_number, _) in enumerate(operations)
            }
            for failing_number in range(len(operations)):
                with self.subTest(failing_command=operations[failing_number][1]):
                    calls = root / f"calls-{failing_number}.txt"
                    github_path = root / f"github-path-{failing_number}.txt"
                    script = root / f"action-{failing_number}.ps1"
                    test_lines = []
                    for line_number, line in enumerate(source_lines):
                        if line_number not in operation_numbers:
                            test_lines.append(line)
                            continue
                        number = operation_numbers[line_number]
                        exit_code = 23 if number == failing_number else 0
                        test_lines.append(
                            f"& {quote(sys.executable)} {quote(helper)} {quote(calls)} "
                            f"{quote(number)} {exit_code}"
                        )
                    script.write_text("\n".join(test_lines) + "\n", encoding="utf-8")
                    result = subprocess.run(
                        [
                            "pwsh",
                            "-NoLogo",
                            "-NoProfile",
                            "-NonInteractive",
                            "-File",
                            str(script),
                        ],
                        cwd=ROOT,
                        env=dict(
                            os.environ,
                            RUNNER_TEMP=str(root),
                            EVAL_DEPENDENCIES="eval",
                            GITHUB_PATH=str(github_path),
                        ),
                        capture_output=True,
                        text=True,
                        timeout=30,
                    )
                    self.assertEqual(result.returncode, 23, result.stdout + result.stderr)
                    self.assertEqual(
                        calls.read_text(encoding="utf-8").splitlines(),
                        [str(number) for number in range(failing_number + 1)],
                    )
                    self.assertFalse(github_path.exists())

    def test_lightweight_lane_reuses_yaml_lock_only(self):
        workflow = yaml.safe_load((ROOT / ".github/workflows/eval-skills.yml").read_text(encoding="utf-8"))
        steps = workflow["jobs"]["skill-quality"]["steps"]
        setup = next(s for s in steps if s.get("uses") == "./.github/actions/setup-eval")
        self.assertEqual(setup["with"]["profile"], "yaml")
        action = yaml.safe_load((ROOT / ".github/actions/setup-eval/action.yml").read_text())
        self.assertIn("'yaml' { @('--only-group', 'yaml') }", action["runs"]["steps"][1]["run"])


if __name__ == "__main__":
    unittest.main()
