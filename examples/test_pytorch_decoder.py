"""Executable checks for the independent PyTorch adapter example."""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "examples"))

import pytorch_decoder as example  # noqa: E402


class PyTorchAdapterExampleTest(unittest.TestCase):
    def test_independent_full_and_cached_paths_agree_at_every_position(self):
        tokens = [17, 28]
        weights = example.make_weights(1001)
        full = example.full_forward(tokens, weights)
        cached = example.cached_decode(tokens, weights)
        np.testing.assert_array_equal(full["logits"], np.asarray(cached["logits"]))
        np.testing.assert_array_equal(full["hidden"][0], np.asarray(cached["hidden"])[:, 0, :])
        np.testing.assert_array_equal(full["cache"][0]["keys"], np.asarray(cached["cache"])[0]["keys"])

    def test_weight_fingerprint_matches_the_frozen_oracle(self):
        fixture = json.loads((ROOT / "tests" / "fixtures" / "reference.json").read_text(encoding="utf-8"))
        self.assertEqual(example.weights_sha256(example.make_weights(1001)), fixture["cases"][1]["weightsSha256"])

    def test_emitted_run_is_json_safe_and_has_both_paths(self):
        run = example.build_run(1001, [17, 28])
        encoded = json.dumps(run, allow_nan=False)
        decoded = json.loads(encoded)
        self.assertEqual(len(decoded["steps"]), 2)
        self.assertEqual(len(decoded["steps"][1]["fullLogits"]), 32)
        self.assertEqual(len(decoded["steps"][1]["cachedHidden"]), 2)
        self.assertNotIn("work", decoded)
        self.assertEqual(len(decoded["cache"][0]["keys"]), 32)
        self.assertRegex(decoded["weightsSha256"], r"^[0-9a-f]{64}$")

    def test_negative_controls_are_distinct_mechanisms_and_localize_at_position_one(self):
        baseline = example.build_run(1001, [17, 28])
        artifacts = {}
        with tempfile.TemporaryDirectory(prefix="pytorch adapter controls ") as directory:
            for fault in ("cache-overwrite", "position-offset"):
                output = Path(directory) / f"{fault}.json"
                stdout = io.StringIO()
                with redirect_stdout(stdout):
                    status = example.main([
                        "--output", str(output), "--inject", fault,
                    ])
                self.assertEqual(status, 1, stdout.getvalue())
                audit = subprocess.run([
                    shutil.which("node") or "node", str(ROOT / "dist" / "src" / "cli.js"),
                    "audit-adapter", str(output),
                ], check=False, capture_output=True, text=True, encoding="utf-8", timeout=120)
                self.assertEqual(audit.returncode, 1, audit.stdout + audit.stderr)
                report = json.loads(audit.stdout)
                self.assertEqual(report["firstFailure"]["seed"], 1001)
                self.assertEqual(report["firstFailure"]["position"], 1)
                artifacts[fault] = json.loads(output.read_text(encoding="utf-8"))["runs"][1]

        overwrite = artifacts["cache-overwrite"]
        offset = artifacts["position-offset"]
        self.assertNotEqual(
            json.dumps(overwrite, sort_keys=True),
            json.dumps(offset, sort_keys=True),
            "cache and positional controls must not produce byte-identical artifacts",
        )
        self.assertNotEqual(overwrite["cache"], baseline["cache"])
        self.assertNotEqual(offset["cache"], baseline["cache"])
        self.assertNotEqual(offset["steps"][1]["cachedHidden"], baseline["steps"][1]["cachedHidden"])
        self.assertTrue(all(
            event["overwrittenSlot"] == 0
            for event in overwrite["steps"][1]["cacheEvents"]
        ))
        self.assertTrue(all(
            event["overwrittenSlot"] is None
            for event in offset["steps"][1]["cacheEvents"]
        ))


if __name__ == "__main__":
    unittest.main()
