"""Offline maintainer check against a clean Goga Git object (Python 3.11+).

Read only Git objects and the hash-pinned wheel; never import the candidate.
This is evidence for review, not automatic acceptance of new revisions.
"""
import hashlib
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tomllib
from email.parser import BytesParser
from zipfile import ZipFile


def main(repo, revision):
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise SystemExit("Supply the full Git commit SHA.")
    stage = runpy.run_path(str(Path(__file__).with_name("stage.py")))
    _, version, digest, _, _ = next(x for x in stage["PKGS"] if x[0] == "goga")
    cache = Path(os.getenv("GOGA_PROCESSES_DOWNLOAD_CACHE", stage["ROOT"] / "node_modules/.cache/goga-processes"))
    wheel = cache / digest
    if not wheel.is_file() or stage["digest"](wheel) != digest:
        raise SystemExit("Stage the pinned native runtime first (wheel absent or digest mismatch).")

    def git(*args):
        return subprocess.check_output(["git", "--no-replace-objects", "-C", repo, *args])

    if git("cat-file", "-t", revision).strip() != b"commit":
        raise SystemExit("The supplied SHA is not a commit.")
    modules = {}
    for record in git("ls-tree", "-rz", revision, "--", "goga").split(b"\0"):
        if not record:
            continue
        info, filename = record.split(b"\t", 1)
        if filename.endswith(b".py"):
            mode, objtype, sha = info.split()
            if mode not in (b"100644", b"100755") or objtype != b"blob":
                raise SystemExit(f"Non-regular Python source: {filename!r}")
            modules[filename.decode()] = sha.decode()
    with ZipFile(wheel) as z:
        release = {}
        for filename in z.namelist():
            if filename.startswith("goga/") and filename.endswith(".py"):
                data = z.read(filename)
                release[filename] = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        metadata = BytesParser().parsebytes(z.read(f"goga-{version}.dist-info/METADATA"))
    if modules.keys() != release.keys():
        raise SystemExit("Python modules added or removed: " + ", ".join(sorted(modules.keys() ^ release.keys())))
    different = sorted(k for k in modules if modules[k] != release[k])
    # Only these CLI connection commands are outside the verified compiler path.
    if set(different) - {"goga/commands/connect/connect.py", "goga/connect/connect.py"}:
        raise SystemExit("Review required; differing Python sources: " + ", ".join(different))
    project = tomllib.loads(git("show", f"{revision}:pyproject.toml").decode())["project"]
    deps = [d for d in metadata.get_all("Requires-Dist") if '; extra == ' not in d]
    if set(deps) != set(project["dependencies"]) or metadata["Requires-Python"] != project["requires-python"]:
        raise SystemExit("Runtime dependency declarations differ; review required.")
    print(f"Goga {version} vs {revision}: {len(modules)-len(different)}/{len(modules)} identical "
          f"Python modules and unchanged dependency declarations. Non-preview differences: "
          + (", ".join(different) or "none"))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: verify-compiler-parity.py GOGA_CHECKOUT FULL_COMMIT_SHA")
    main(*sys.argv[1:])
