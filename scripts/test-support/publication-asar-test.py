"""Exercise ASAR location attribution independently of Gitleaks chunk boundaries."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("publication", Path(__file__).resolve().parents[1] / "check-publication.py")
publication = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publication)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


class AsarAttributionTest(unittest.TestCase):
    def test_only_the_reviewed_member_line_matches(self):
        line = b"public test identifier"
        module = b"first\n" + line + b"\nlast\n"
        header = json.dumps({"files": {"module.js": {"size": len(module), "offset": "0"}}}).encode()
        archive = struct.pack("<IIII", 4, len(header) + 8, len(header) + 4, len(header)) + header + module
        rule = "fixture-rule"
        allow = {"path": "app.asar!module.js", "rule": rule, "reason": "test fixture",
                 "sha256": sha256(module), "asarLineSha256": sha256(line)}
        cases = [
            ("exact member and line", {}, {}, False),
            ("different member", {"sha256": sha256(b"old module")}, {}, True),
            ("different line content", {"asarLineSha256": sha256(b"old line")}, {}, True),
            ("different member path", {"path": "app.asar!different.js"}, {}, True),
            ("boundary line", {}, {"StartLine": 1, "EndLine": 1}, True),
            ("crosses a line", {}, {"EndLine": 3}, True),
            ("other rule", {}, {"RuleID": "other-rule"}, True),
            ("different match", {}, {"Secret": "absent"}, True),
        ]
        for name, policy_change, finding_change, should_report in cases:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                inspector = publication.Inspector(tmp, allowances=[allow | policy_change])
                inspector.inspect(io.BytesIO(archive), "app.asar", len(archive), 0)
                finding = {"File": "00000000.txt", "RuleID": rule, "StartLine": 2, "EndLine": 2,
                           "Secret": "identifier"} | finding_change
                result = subprocess.CompletedProcess([], 42, stdout=json.dumps([finding]).encode())
                with patch.object(publication, "scanner_cpus", return_value=1), patch.object(subprocess, "run", return_value=result):
                    inspector.scan()
                self.assertEqual(bool(inspector.findings), should_report)


if __name__ == "__main__":
    unittest.main()
