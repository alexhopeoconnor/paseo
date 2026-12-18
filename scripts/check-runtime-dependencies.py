#!/usr/bin/env python3
"""Verify reviewed dependency versions in the lock, install, and exact Debian artifact."""
import argparse
import json
from pathlib import Path
import struct
import subprocess
import tarfile


def validate(records, policy, require_all=False):
    seen = set()
    failures = []
    for record in records:
        name, version = record["name"], record["version"]
        rule = policy.get(name)
        if not rule:
            continue
        if "major" in rule and version.split(".")[0] != str(rule["major"]):
            continue
        seen.add(name)
        expected = rule.get("version")
        if "versionsByMajor" in rule:
            expected = rule["versionsByMajor"].get(version.split(".")[0], "unsupported major")
        if version != expected:
            failures.append(f'{record["path"]}: {name} {version}, expected {expected}')
    if require_all:
        failures.extend(f"Missing dependency: {name}" for name in sorted(set(policy) - seen))
    if failures:
        raise ValueError("\n".join(failures))
    return len(seen)


def lock_records(root):
    lock = json.loads((root / "package-lock.json").read_text())
    return [
        {"path": path, "name": path.rsplit("node_modules/", 1)[1], "version": entry["version"]}
        for path, entry in lock["packages"].items()
        if "node_modules/" in path and "version" in entry and not entry.get("link")
    ]


def installed_records(root, records, policy):
    result = []
    for record in records:
        rule = policy.get(record["name"])
        if not rule or ("major" in rule and record["version"].split(".")[0] != str(rule["major"])):
            continue
        data = json.loads((root / record["path"] / "package.json").read_text())
        if data["name"] != record["name"]:
            raise ValueError(f'Installed package identity differs at {record["path"]}')
        if data["version"] != record["version"]:
            raise ValueError(f'Installed package version differs at {record["path"]}: {data["version"]}')
        result.append({"path": record["path"], "name": data["name"], "version": data["version"]})
    return result


def asar_manifests(stream):
    prefix = stream.read(16)
    if len(prefix) != 16:
        raise ValueError("Truncated ASAR header")
    _, header_size, _, json_size = struct.unpack("<4I", prefix)
    if not 0 < json_size <= header_size <= 64 * 1024 * 1024 or json_size + 16 > header_size + 8:
        raise ValueError("Invalid ASAR header size")
    header = json.loads(stream.read(json_size))
    stream.read(header_size + 8 - 16 - json_size)
    entries = []

    def walk(node, path=""):
        for name, child in node.get("files", {}).items():
            full = f"{path}/{name}" if path else name
            if "files" in child:
                walk(child, full)
            elif name == "package.json" and "offset" in child and not child.get("unpacked"):
                entries.append((int(child["offset"]), child["size"], full))

    walk(header)
    position = 0
    result = []
    for offset, size, path in sorted(entries):
        if offset < position or not 0 <= size <= 1024 * 1024:
            raise ValueError(f"Invalid ASAR manifest entry: {path}")
        remaining = offset - position
        while remaining:
            chunk = stream.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise ValueError("Truncated ASAR data")
            remaining -= len(chunk)
        data = stream.read(size)
        if len(data) != size:
            raise ValueError("Truncated ASAR manifest")
        manifest = json.loads(data)
        position = offset + size
        if "name" in manifest and "version" in manifest:
            result.append({"path": f"app.asar/{path}", "name": manifest["name"], "version": manifest["version"]})
    return result


def deb_records(package):
    process = subprocess.Popen(["dpkg-deb", "--fsys-tarfile", str(package)], stdout=subprocess.PIPE)
    records = []
    try:
        with tarfile.open(fileobj=process.stdout, mode="r|") as archive:
            for entry in archive:
                if not entry.isfile():
                    continue
                if entry.name.endswith("/resources/app.asar"):
                    records.extend(asar_manifests(archive.extractfile(entry)))
                elif "/resources/" in entry.name and entry.name.endswith("/package.json"):
                    if entry.size > 1024 * 1024:
                        raise ValueError("Oversized package manifest")
                    data = json.load(archive.extractfile(entry))
                    if "name" in data and "version" in data:
                        records.append({"path": entry.name, "name": data["name"], "version": data["version"]})
        if process.wait() != 0:
            raise ValueError("Failed to read Debian artifact")
    finally:
        process.stdout.close()
        if process.poll() is None:
            process.terminate()
        process.wait()
    if not any(r["name"] == "@getpaseo/desktop" for r in records):
        raise ValueError("Missing packaged desktop manifest")
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--installed", action="store_true")
    parser.add_argument("--deb", type=Path)
    parser.add_argument("--inventory-output", type=Path)
    args = parser.parse_args()
    policy = json.loads((args.root / "scripts/runtime-dependencies.json").read_text())["packages"]
    records = lock_records(args.root)
    validate(records, policy, require_all=True)
    mode = "lock"
    if args.installed:
        records = installed_records(args.root, records, policy)
        validate(records, policy, require_all=True)
        mode = "installed"
    if args.deb:
        records = deb_records(args.deb)
        validate(records, policy)
        mode = "package"
    if args.inventory_output:
        args.inventory_output.write_text(json.dumps({"packages": records}, indent=2) + "\n")
    print(json.dumps({"status": "passed", "mode": mode, "records": len(records)}))


if __name__ == "__main__":
    main()
