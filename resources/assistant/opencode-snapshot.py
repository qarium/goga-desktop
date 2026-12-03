"""SQLite snapshot of one pinned OpenCode 2.4.1 ACP session in an owned guest."""
from contextlib import closing
from pathlib import Path
import os
import re
import resource
import sqlite3
import stat
import sys
import tempfile
import time

LAB = Path("/lab")
DB = "opencode.db"
CWD = "/lab/project"
UID = 65532
LIMIT = 32 * 1024 ** 2
WAL_LIMIT = 4 * LIMIT
SESSION = re.compile(r"ses_[A-Za-z0-9_-]{8,128}", re.ASCII)

# Fresh bootstrap schema plus migration ledger, not a V1/import profile.
REQUIRED = {"session_v2", "session_message", "session_part", "project", "migration",
            "account", "control_account", "credential"}
KNOWN = REQUIRED | {
    "account_state", "automation", "event_sequence", "event", "job", "kv", "machine",
    "permission", "project_directory", "blob_ref", "blob", "instruction_blob",
    "instruction_entry", "instruction_state", "session_inbox", "workspace", "worktree",
    "sqlite_stat1", "sqlite_stat4",
}
# Work is captured only between turns; never copy credentials or pending jobs.
MUST_BE_EMPTY = {"account", "control_account", "credential", "automation", "job",
                 "session_inbox", "workspace"}
DISCARD = {"account_state", "kv", "machine", "permission", "sqlite_stat1", "sqlite_stat4"}
ACTIVITY = {"event", "event_sequence"}


def reject():
    raise ValueError("invalid native session store")


def directory(path, uid):
    s = path.lstat()
    if (not stat.S_ISDIR(s.st_mode) or s.st_uid != uid or s.st_mode & 0o022 or
            path.resolve(strict=True) != path):
        reject()


def file(path, uid, limit, optional=False):
    try:
        s = path.lstat()
    except FileNotFoundError:
        if optional:
            return
        raise
    if (not stat.S_ISREG(s.st_mode) or s.st_uid != uid or s.st_mode & 0o022 or
            s.st_nlink != 1 or s.st_size > limit):
        reject()
    return s.st_size


def guest_root():
    if sys.platform != "linux" or os.getuid() != UID or os.geteuid() != UID:
        reject()
    directory(LAB, UID)
    mounted = any(row.split(" - ", 1)[0].split()[4] == "/lab" and
                  row.split(" - ", 1)[1].split()[0] == "tmpfs"
                  for row in Path("/proc/self/mountinfo").read_text().splitlines())
    if not mounted:
        reject()


def connect(path, deadline, mode="rw", immutable=False):
    uri = path.as_uri() + "?mode=" + mode + ("&immutable=1" if immutable else "")
    db = sqlite3.connect(uri, uri=True, timeout=1)
    db.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA foreign_keys=ON")
    return db


def no_rows(db, sql, args=()):
    if db.execute(sql, args).fetchone() is not None:
        reject()


def inspect(db, session, clean):
    if db.execute("PRAGMA quick_check(1)").fetchone() != ("ok",):
        reject()
    tables = set()
    for kind, name, sql in db.execute("SELECT type,name,sql FROM sqlite_schema"):
        if kind == "table":
            if name not in KNOWN or not (sql or "").lstrip().upper().startswith("CREATE TABLE"):
                reject()
            tables.add(name)
        elif kind != "index":
            reject()
    if not REQUIRED <= tables:
        reject()
    row = db.execute("""
        SELECT id,directory,parent_id,fork_session_id,workspace_id,share_url,project_id,permission
          FROM session_v2 LIMIT 2
    """).fetchall()
    if (len(row) != 1 or row[0][:6] != (session, CWD, None, None, None, None) or
            (clean and row[0][7] is not None)):
        reject()
    project = row[0][6]
    if project is None or not db.execute("SELECT 1 FROM project WHERE id=?", (project,)).fetchone():
        reject()
    for table in tables:
        cols = {col[1] for col in db.execute(f'PRAGMA table_info("{table}")')}
        if "session_id" in cols:
            no_rows(db, f'SELECT 1 FROM "{table}" WHERE session_id IS NOT ? LIMIT 1', (session,))
        if table in MUST_BE_EMPTY or (clean and table in DISCARD):
            no_rows(db, f'SELECT 1 FROM "{table}" LIMIT 1')
        if clean and table in ACTIVITY:
            no_rows(db, f'SELECT 1 FROM "{table}" WHERE aggregate_id IS NOT ? LIMIT 1', (session,))
    if clean:
        no_rows(db, "SELECT 1 FROM project WHERE id IS NOT ? LIMIT 1", (project,))
        for table in {"project_directory", "worktree"} & tables:
            no_rows(db, f'SELECT 1 FROM "{table}" WHERE project_id IS NOT ? OR directory IS NOT ? LIMIT 1',
                    (project, CWD))
        if db.execute("PRAGMA freelist_count").fetchone() != (0,):
            reject()
    no_rows(db, "PRAGMA foreign_key_check")
    return tables, project


def clean_snapshot(db, session):
    tables, project = inspect(db, session, False)
    with db:
        for table in DISCARD & tables:
            db.execute(f'DELETE FROM "{table}"')
        for table in ("event", "event_sequence"):
            if table in tables:
                db.execute(f'DELETE FROM "{table}" WHERE aggregate_id IS NOT ?', (session,))
        for table in {"project_directory", "worktree"} & tables:
            db.execute(f'DELETE FROM "{table}" WHERE project_id IS NOT ? OR directory IS NOT ?',
                       (project, CWD))
        db.execute("DELETE FROM project WHERE id IS NOT ?", (project,))
        db.execute("UPDATE session_v2 SET permission=NULL")
        if {"blob", "blob_ref"} <= tables:
            db.execute("DELETE FROM blob WHERE NOT EXISTS (SELECT 1 FROM blob_ref WHERE blob_ref.hash=blob.hash)")
    # Rebuild instead of exporting free pages that can contain deleted rows.
    if db.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
        reject()
    db.execute("VACUUM")
    inspect(db, session, True)


def stream(source, target):
    total = 0
    while data := source.read(65536):
        total += len(data)
        if total > LIMIT:
            reject()
        target.write(data)
    if total < 512:
        reject()


def capture(root, session, output):
    uid = os.getuid()
    directory(root / "data", uid)
    directory(root / "data" / "opencode", uid)
    original = root / "data" / "opencode" / DB
    file(original, uid, LIMIT)
    for suffix in ("-wal", "-shm", "-journal"):
        file(original.with_name(DB + suffix), uid, WAL_LIMIT, optional=True)
    deadline = time.monotonic() + 18

    def progress(_status, _remaining, pages):
        if time.monotonic() > deadline or pages * page_size > LIMIT:
            reject()

    with tempfile.TemporaryDirectory(prefix=".oc-snapshot-", dir=root) as scratch:
        snapshot = Path(scratch) / DB
        with closing(connect(original, deadline, "ro")) as source, \
                closing(connect(snapshot, deadline, "rwc")) as target:
            page_size = source.execute("PRAGMA page_size").fetchone()[0]
            source.backup(target, pages=128, progress=progress, sleep=.05)
            clean_snapshot(target, session)
        file(snapshot, uid, LIMIT)
        with snapshot.open("rb") as result:
            stream(result, output)


def restore(root, session, source):
    uid = os.getuid()
    directory(root / "data", uid)
    target = root / "data" / "opencode"
    target.mkdir(mode=0o700, exist_ok=True)
    directory(target, uid)
    if any(target.iterdir()):
        reject()
    deadline = time.monotonic() + 18
    with tempfile.TemporaryDirectory(prefix=".oc-restore-", dir=root) as scratch:
        snapshot = Path(scratch) / DB
        with snapshot.open("xb") as staged:
            os.fchmod(staged.fileno(), 0o600)
            stream(source, staged)
            staged.flush()
            os.fsync(staged.fileno())
        with snapshot.open("rb") as staged:
            header = staged.read(100)
        if header[:16] != b"SQLite format 3\x00" or header[18:20] != b"\x01\x01":
            reject()
        raw_page_size = int.from_bytes(header[16:18], "big")
        page_size = 65536 if raw_page_size == 1 else raw_page_size
        if (not 512 <= page_size <= 65536 or page_size & (page_size - 1) or
                int.from_bytes(header[28:32], "big") * page_size != snapshot.stat().st_size):
            reject()
        with closing(connect(snapshot, deadline, "ro", immutable=True)) as db:
            inspect(db, session, True)
        directory(target, uid)
        if any(target.iterdir()):
            reject()
        os.link(snapshot, target / DB, follow_symlinks=False)


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("capture", "restore") or not SESSION.fullmatch(sys.argv[2]):
        return 1
    try:
        os.umask(0o077)
        guest_root()
        resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, LIMIT))
        if sys.argv[1] == "capture":
            capture(LAB, sys.argv[2], sys.stdout.buffer)
        else:
            restore(LAB, sys.argv[2], sys.stdin.buffer)
        return 0
    except (ValueError, sqlite3.Error, OSError):
        # Not even a database table name or guest path is exposed on failure.
        return 1


if __name__ == "__main__":
    sys.exit(main())
