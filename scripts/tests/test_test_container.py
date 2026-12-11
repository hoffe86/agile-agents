"""Contracts for the isolated, one-shot repository test environment."""

from pathlib import Path
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[2]


class TestContainerTests(unittest.TestCase):
    def test_test_gate_runs_with_read_only_source_and_no_network(self):
        compose = yaml.safe_load((ROOT / "compose.test.yaml").read_text())
        service = compose["services"]["test"]
        self.assertEqual(service["network_mode"], "none")
        self.assertIn(".:/repo:ro", service["volumes"])
        self.assertIn("./docs/site:/source-docs:ro", service["volumes"])
        self.assertTrue(any(item.startswith("/repo/docs/site:") for item in service["tmpfs"]))
        self.assertIn("test-bar-gate/scripts/run-gate.sh", service["command"][0])


if __name__ == "__main__":
    unittest.main()
