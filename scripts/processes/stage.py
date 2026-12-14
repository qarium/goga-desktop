"""Stage the native structural preview, without pip install/build or executing package code.

Usage: python3 scripts/processes/stage.py [arm64|x64]
Only a build-time Python is needed. End users get the runtime in the app.
"""

import hashlib, json, os, platform, shutil, sys, tarfile, tempfile, urllib.request, zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
BUILD = "20251014"
VERSION = "3.14.0"
ARCHS = {
    "arm64": (
        "aarch64",
        "057476264b07222a2baeff68a733647f91a9d61c94f79beba46a44eb42101749",
    ),
    "x64": (
        "x86_64",
        "56dcb0cdafabac9d6d976690fb05d9ee92d20ce798c3aabe9049259ebe7d3e0d",
    ),
}
PKGS = [
    (
        "goga",
        "2.1.6",
        "9dccde6635e1e24ab7b79b3419c0b5715ee94c96c5f0467e4ddf37f7af800f8e",
        "https://files.pythonhosted.org/packages/3a/b7/51d40034c2e6309c8a1bbc1158eb292a302a7e6045d6772962aec8becbd5/goga-2.1.6-py3-none-any.whl",
        "goga/",
    ),
    (
        "jinja2",
        "3.1.6",
        "85ece4451f492d0c13c5dd7c13a64681a86afae63a5f347908daf103ce6d2f67",
        "https://files.pythonhosted.org/packages/62/a1/3d680cbfd5f4b8f15abc1d571870c5fc3e594bb582bc3b64ea099db13e56/jinja2-3.1.6-py3-none-any.whl",
        "jinja2/",
    ),
    (
        "yaml",
        "6.0.3",
        "d76623373421df22fb4cf8817020cbb7ef15c725b9d5e45f17e189bfc384190f",
        "https://files.pythonhosted.org/packages/05/8e/961c0007c59b8dd7729d542c61a4d537767a59645b82a0b521206e1e25c2/pyyaml-6.0.3.tar.gz",
        "pyyaml-6.0.3/lib/yaml/",
    ),
    (
        "markupsafe",
        "3.0.3",
        "722695808f4b6457b320fdc131280796bdceb04ab50fe1795cd540799ebe1698",
        "https://files.pythonhosted.org/packages/7e/99/7690b6d4034fffd95959cbe0c02de8deb3098cc577c67bb6a24fe5d7caa7/markupsafe-3.0.3.tar.gz",
        "markupsafe-3.0.3/src/markupsafe/",
    ),
]


def digest(p):
    h = hashlib.sha256()
    with p.open("rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def fetch(url, sha):
    cache = Path(
        os.environ.get(
            "GOGA_PROCESSES_DOWNLOAD_CACHE", ROOT / "node_modules/.cache/goga-processes"
        )
    )
    cache.mkdir(parents=True, exist_ok=True)
    dest = cache / sha
    if dest.is_file() and digest(dest) == sha:
        return dest
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as f:
        tmp = Path(f.name)
        try:
            with urllib.request.urlopen(
                urllib.request.Request(
                    url, headers={"User-Agent": "Goga-Desktop-Build"}
                ),
                timeout=90,
            ) as r:
                shutil.copyfileobj(r, f)
            f.flush()
            if digest(tmp) != sha:
                raise ValueError("Checksum mismatch: " + url)
            os.replace(tmp, dest)
        finally:
            tmp.unlink(missing_ok=True)
    return dest


def put(root, rel, data):
    target = root / rel
    if Path(rel).is_absolute() or ".." in Path(rel).parts:
        raise ValueError("Invalid resource path")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return target


def stage(arch):
    cpu, sha = ARCHS[arch]
    b = f"cpython-{VERSION}+{BUILD}-{cpu}-apple-darwin-install_only_stripped.tar.gz"
    bundle = fetch(
        "https://github.com/astral-sh/python-build-standalone/releases/download/"
        + BUILD
        + "/"
        + b,
        sha,
    )
    parent = ROOT / "dist-electron"
    parent.mkdir(exist_ok=True)
    d = Path(tempfile.mkdtemp(prefix=".process-preview-", dir=parent))
    try:
        with tarfile.open(bundle, "r:gz") as t:
            for m in t:
                if not m.isfile():
                    continue
                rel = m.name.removeprefix("python/")
                parts = Path(rel).parts
                required = rel in ("bin/python3.14", "lib/libpython3.14.dylib")
                std = (
                    rel.startswith("lib/python3.14/")
                    and rel.endswith((".py", ".txt", ".pem", ".json"))
                    and not set(parts)
                    & {
                        "site-packages",
                        "__pycache__",
                        "test",
                        "tests",
                        "idlelib",
                        "tkinter",
                        "ensurepip",
                        "turtledemo",
                    }
                )
                license = rel.startswith("licenses/") or rel.casefold().startswith(
                    "license"
                )
                if required or std or license:
                    out = put(d, rel, t.extractfile(m).read())
                    if required:
                        out.chmod(0o755)
        (d / "lib/python3.14/lib-dynload").mkdir(exist_ok=True)
        for name, ver, sha, url, prefix in PKGS:
            archive = fetch(url, sha)
            if url.endswith(".whl"):
                with zipfile.ZipFile(archive) as z:
                    for n in z.namelist():
                        if n.startswith(prefix) and n.endswith(".py"):
                            put(
                                d, "modules/" + name + "/" + n[len(prefix) :], z.read(n)
                            )
                        elif ".dist-info/licenses/" in n and not n.endswith("/"):
                            put(d, "licenses/" + name + "/" + Path(n).name, z.read(n))
            else:
                with tarfile.open(archive, "r:gz") as t:
                    for m in t:
                        if not m.isfile():
                            continue
                        n = m.name
                        if n.startswith(prefix) and n.endswith(".py"):
                            put(
                                d,
                                "modules/" + name + "/" + n[len(prefix) :],
                                t.extractfile(m).read(),
                            )
                        elif len(Path(n).parts) == 2 and Path(n).name.startswith(
                            "LICENSE"
                        ):
                            put(
                                d,
                                "licenses/" + name + "/" + Path(n).name,
                                t.extractfile(m).read(),
                            )
            if (
                not (d / "modules" / name / "__init__.py").is_file()
                or not (d / "licenses" / name).is_dir()
            ):
                raise ValueError("Incomplete module/licence: " + name)
        if (
            not (d / "bin/python3.14").exists()
            or not (d / "lib/python3.14/LICENSE.txt").exists()
            or not (d / "lib/libpython3.14.dylib").exists()
        ):
            raise ValueError("Incomplete interpreter")
        shutil.copy(HERE / "preview.py", d / "preview.py")
        (d / "manifest.json").write_text(
            json.dumps(
                {
                    "contract": 1,
                    "arch": arch,
                    "python": VERSION,
                    "build": BUILD,
                    "engine": "2.1.6",
                    "dependencies": {p[0]: p[1] for p in PKGS},
                }
            )
            + "\n"
        )
        d.chmod(0o755)
        target = parent / "processes-runtime"
        if target.is_dir():
            shutil.rmtree(target)
        d.rename(target)
        print("Staged native Processes runtime: " + arch + ", Goga 2.1.6")
    finally:
        if d.is_dir():
            shutil.rmtree(d)


if __name__ == "__main__":
    stage(
        sys.argv[1]
        if len(sys.argv) > 1
        else ("arm64" if platform.machine() == "arm64" else "x64")
    )
