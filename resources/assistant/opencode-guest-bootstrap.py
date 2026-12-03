"""Prepare the pinned stock OpenCode executable in the private Linux guest."""

import hashlib
import json
import os
import socket
import stat
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT = Path("/lab")
UID = 65532
VERSION = "2.4.1"
ARCHIVE_SHA256 = "cb28cf94541aeb62a4b2ea5997a99b5dd6bae595a772f36fbe279299f2032a4f"
ARCHIVE_LIMIT = 160 * 1024**2
EXECUTABLE_LIMIT = 400 * 1024**2
CHUNK = 1024**2
DIRECTORIES = ("home", "config", "data", "cache", "state", "tmp", "project", "ca", "control")


def bounded_copy(source, target, limit, digest=None):
    size = 0
    while data := source.read(min(CHUNK, limit - size + 1)):
        size += len(data)
        if size > limit:
            raise ValueError("asset exceeds size bound")
        if digest is not None:
            digest.update(data)
        target.write(data)
    return size


def check_isolation():
    info = ROOT.lstat()
    if sys.platform != "linux" or os.geteuid() != UID or info.st_uid != UID:
        raise ValueError("invalid guest identity")
    if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077:
        raise ValueError("invalid private guest directory")
    mounts = Path("/proc/self/mountinfo").read_text().splitlines()
    if not any(row.split(" - ", 1)[0].split()[4] == "/lab" and
               row.split(" - ", 1)[1].split()[0] == "tmpfs" for row in mounts):
        raise ValueError("guest requires a private tmpfs")
    active = {name for _, name in socket.if_nameindex() if
              int((Path("/sys/class/net") / name / "flags").read_text(), 16) & 1}
    if active != {"lo"} or os.path.lexists("/var/run/docker.sock"):
        raise ValueError("guest network boundary unavailable")


def extract(archive, output):
    with tarfile.open(fileobj=archive, mode="r:gz") as tar:
        member = tar.next()
        if (not member or member.name != "opencode" or
                not member.isfile() or not 64 <= member.size <= EXECUTABLE_LIMIT or
                tar.next() is not None):
            raise ValueError("unexpected release archive layout")
        with tar.extractfile(member) as executable:
            magic = executable.read(20)
            # ELF64, little endian, EM_AARCH64.
            if magic[:6] != b"\x7fELF\x02\x01" or magic[18:20] != b"\xb7\x00":
                raise ValueError("invalid stock executable")
            output.write(magic)
            if bounded_copy(executable, output, member.size - len(magic)) != member.size - len(magic):
                raise ValueError("truncated release executable")


def stage():
    check_isolation()
    os.umask(0o077)
    if any(os.path.lexists(ROOT / name) for name in (*DIRECTORIES, "opencode")):
        raise ValueError("guest path is not new")
    with tempfile.TemporaryFile(dir=ROOT) as archive:
        digest = hashlib.sha256()
        bounded_copy(sys.stdin.buffer, archive, ARCHIVE_LIMIT, digest)
        if digest.hexdigest() != ARCHIVE_SHA256:
            raise ValueError("unexpected OpenCode archive")
        archive.seek(0)
        fd, staging = tempfile.mkstemp(prefix=".stock-", dir=ROOT)
        try:
            with os.fdopen(fd, "wb") as executable:
                extract(archive, executable)
                executable.flush()
                os.fchmod(executable.fileno(), 0o500)
            os.link(staging, ROOT / "opencode", follow_symlinks=False)
        finally:
            os.unlink(staging)
    for name in DIRECTORIES:
        (ROOT / name).mkdir(mode=0o700)
    (ROOT / "config" / "opencode").mkdir(mode=0o700)
    print(json.dumps({"ready": True, "version": VERSION}), flush=True)


if __name__ == "__main__":
    try:
        stage()
    except (OSError, RuntimeError, ValueError, tarfile.TarError):
        # Internal paths and stdin contents must never be printed.
        sys.exit("OpenCode guest staging refused")
