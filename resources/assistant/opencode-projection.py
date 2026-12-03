"""Stage and read one host-selected ordinary UTF-8 file in a mountless guest."""
from contextlib import ExitStack
import os
from pathlib import Path
import stat
import sys

ROOT = "/lab/project"
MAX_BYTES = 48 * 1024
UID = 65532


def fail():
    raise ValueError("invalid projection")


def safe_parts(relative):
    if not relative or len(relative.encode()) > 2048 or "\\" in relative:
        fail()
    if any(ord(c) < 32 or ord(c) == 127 for c in relative):
        fail()
    parts = relative.split("/")
    if len(parts) > 32 or any(p in ("", ".", "..", ".git") for p in parts):
        fail()
    return parts


def checked_dir(fd):
    s = os.fstat(fd)
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o022:
        fail()


def checked_data(data):
    if len(data) > MAX_BYTES or b"\0" in data:
        fail()
    data.decode("utf-8", errors="strict")
    return data


def selected(root, relative, mode, source, output):
    parts = safe_parts(relative)
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    with ExitStack() as stack:
        directory = os.open(root, flags)
        stack.callback(os.close, directory)
        checked_dir(directory)
        for part in parts[:-1]:
            if mode == "seed":
                try:
                    os.mkdir(part, 0o700, dir_fd=directory)
                except FileExistsError:
                    pass
            directory = os.open(part, flags, dir_fd=directory)
            stack.callback(os.close, directory)
            checked_dir(directory)
        if mode == "seed":
            data = checked_data(source.read(MAX_BYTES + 1))
            fd = os.open(parts[-1], os.O_WRONLY | os.O_NOFOLLOW | os.O_CREAT | os.O_EXCL,
                         0o600, dir_fd=directory)
            with os.fdopen(fd, "wb") as target:
                target.write(data)
        else:
            fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                         dir_fd=directory)
            with os.fdopen(fd, "rb") as item:
                s = os.fstat(item.fileno())
                if (not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid() or
                        s.st_nlink != 1 or s.st_mode & 0o022 or s.st_size > MAX_BYTES):
                    fail()
                output.write(checked_data(item.read(MAX_BYTES + 1)))


if __name__ == "__main__":
    try:
        if (sys.platform != "linux" or os.getuid() != UID or os.geteuid() != UID or
                len(sys.argv) != 3 or sys.argv[1] not in ("seed", "read") or
                os.path.realpath(ROOT) != ROOT):
            fail()
        mounts = Path("/proc/self/mountinfo").read_text().splitlines()
        if not any(row.split(" - ", 1)[0].split()[4] == "/lab" and
                   row.split(" - ", 1)[1].split()[0] == "tmpfs" for row in mounts):
            fail()
        os.umask(0o077)
        mode = sys.argv[1]
        selected(ROOT, sys.argv[2], mode, sys.stdin.buffer, sys.stdout.buffer)
    except (OSError, ValueError, UnicodeError):
        sys.exit("OpenCode selected file projection refused")
