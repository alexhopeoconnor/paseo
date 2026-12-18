import importlib.util
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("guard", Path(__file__).with_name("check-runtime-dependencies.py"))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


def archive(manifests):
    files = {}
    payload = b""
    for path, data in manifests:
        encoded = json.dumps(data).encode()
        parent = files
        parts = path.split("/")
        for part in parts[:-1]:
            parent = parent.setdefault(part, {"files": {}})["files"]
        parent[parts[-1]] = {"size": len(encoded), "offset": str(len(payload))}
        payload += encoded
    header = json.dumps({"files": files}).encode()
    return io.BytesIO(struct.pack("<4I", 4, len(header) + 8, len(header) + 4, len(header)) + header + payload)


class DependencyGuardTests(unittest.TestCase):
    def setUp(self):
        self.policy = {"ip-address": {"version": "10.7.7"}, "semver": {"major": 7, "version": "7.8.6"}}
        self.records = [
            {"name": "ip-address", "version": "10.7.7", "path": "node_modules/ip-address"},
            {"name": "semver", "version": "7.8.6", "path": "node_modules/semver"},
        ]

    def test_nested_supported_majors_are_checked_independently(self):
        policy = {"semver": {"versionsByMajor": {"5": "5.7.3", "6": "6.3.2", "7": "7.8.6"}}}
        for version in ["5.7.2", "6.3.1", "7.7.4", "8.0.0"]:
            with self.subTest(version=version), self.assertRaisesRegex(ValueError, "nested"):
                guard.validate([{"path": "nested", "name": "semver", "version": version}], policy)

    def test_reviewed_versions_pass(self):
        self.assertEqual(guard.validate(self.records, self.policy, True), 2)

    def test_original_shipped_ip_version_is_rejected(self):
        self.records[0]["version"] = "10.2.0"
        with self.assertRaisesRegex(ValueError, "ip-address 10.2.0"):
            guard.validate(self.records, self.policy, True)

    def test_nested_old_copy_cannot_hide_behind_fixed_root(self):
        self.records.append({"name": "semver", "version": "7.7.4", "path": "node_modules/updater/node_modules/semver"})
        with self.assertRaisesRegex(ValueError, "updater/node_modules/semver"):
            guard.validate(self.records, self.policy, True)

    def test_other_major_keeps_its_separate_compatibility_contract(self):
        self.records.append({"name": "semver", "version": "6.3.1", "path": "node_modules/helper/node_modules/semver"})
        self.assertEqual(guard.validate(self.records, self.policy, True), 2)

    def test_empty_inventory_is_not_a_successful_install(self):
        with self.assertRaisesRegex(ValueError, "Missing dependency"):
            guard.validate([], self.policy, True)

    def test_omitted_dependency_is_allowed_in_actual_package(self):
        self.assertEqual(guard.validate(self.records[:1], self.policy), 1)

    def test_actual_install_is_checked_instead_of_trusting_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / "node_modules/ip-address"
            target.mkdir(parents=True)
            (target / "package.json").write_text(json.dumps({"name": "ip-address", "version": "10.2.0"}))
            with self.assertRaisesRegex(ValueError, "10.2.0"):
                guard.installed_records(root, self.records[:1], self.policy)

    def test_missing_install_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(FileNotFoundError):
                guard.installed_records(Path(directory), self.records, self.policy)

    def test_installed_identity_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / "node_modules/ip-address"
            target.mkdir(parents=True)
            (target / "package.json").write_text(json.dumps({"name": "other", "version": "10.7.7"}))
            with self.assertRaisesRegex(ValueError, "identity differs"):
                guard.installed_records(root, self.records[:1], self.policy)

    def test_unrelated_major_install_is_not_required(self):
        records = [{"name": "semver", "version": "6.3.1", "path": "node_modules/optional/node_modules/semver"}]
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(guard.installed_records(Path(directory), records, self.policy), [])

    def test_packaged_nested_versions_are_read_independently(self):
        data = archive([
            ("node_modules/ip-address/package.json", {"name": "ip-address", "version": "10.7.7"}),
            ("node_modules/a/node_modules/ip-address/package.json", {"name": "ip-address", "version": "10.2.0"}),
        ])
        records = guard.asar_manifests(data)
        self.assertEqual(len(records), 2)
        with self.assertRaisesRegex(ValueError, "a/node_modules/ip-address"):
            guard.validate(records, self.policy)

    def test_truncated_header_fails(self):
        with self.assertRaisesRegex(ValueError, "Truncated ASAR header"):
            guard.asar_manifests(io.BytesIO(b"bad"))

    def test_truncated_manifest_fails(self):
        data = archive([("package.json", {"name": "example", "version": "1.0.0"})]).getvalue()
        with self.assertRaisesRegex(ValueError, "Truncated ASAR manifest"):
            guard.asar_manifests(io.BytesIO(data[:-3]))


if __name__ == "__main__":
    unittest.main()
