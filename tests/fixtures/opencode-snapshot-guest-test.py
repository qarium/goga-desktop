"""Offline SQLite inputs for the guest snapshot helper; never launch Docker."""
from contextlib import closing
import importlib.util
import io
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("guest_snapshot", sys.argv.pop())
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)

SESSION = "ses_abcdefgh12345678"
OTHER = "ses_other567890abcd"
WAL_ONLY = b"SYNTHETIC_WAL_ONLY_MESSAGE"
PRIVATE = b"SYNTHETIC_NON_SESSION_DATA_DO_NOT_EXPORT"


class Snapshot(unittest.TestCase):
    def database(self, root):
        db_path = root / "data" / "opencode" / "opencode.db"
        db_path.parent.mkdir(parents=True, mode=0o700)
        db = sqlite3.connect(db_path)
        self.addCleanup(db.close)
        db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA wal_autocheckpoint=0;
            CREATE TABLE session_v2 (
                id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT,
                fork_session_id TEXT, workspace_id TEXT, share_url TEXT,
                project_id TEXT, permission TEXT
            );
            CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, body BLOB);
            CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, body BLOB);
            CREATE TABLE project (id TEXT PRIMARY KEY);
            CREATE TABLE migration (id TEXT PRIMARY KEY);
            CREATE TABLE credential (key TEXT PRIMARY KEY);
            CREATE TABLE account (key TEXT PRIMARY KEY);
            CREATE TABLE control_account (key TEXT PRIMARY KEY);
            CREATE TABLE session_inbox (session_id TEXT, body BLOB);
            CREATE TABLE event (aggregate_id TEXT, body BLOB);
            CREATE TABLE kv (key TEXT PRIMARY KEY, value BLOB);
            INSERT INTO project VALUES ('global');
            INSERT INTO migration VALUES ('fixture');
        """)
        db.execute("INSERT INTO session_v2 VALUES (?, '/lab/project', NULL, NULL, NULL, NULL, 'global', 'discard')", (SESSION,))
        db.commit()
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        return db, db_path

    def capture(self, root):
        output = io.BytesIO()
        guest.capture(root, SESSION, output)
        return output.getvalue()

    def test_wal_contents_survive_and_unrelated_values_are_removed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            db, original = self.database(root / "source")
            db.execute("INSERT INTO session_message VALUES ('m1', ?, ?)", (SESSION, WAL_ONLY))
            db.execute("INSERT INTO kv VALUES ('private-key', ?)", (PRIVATE,))
            db.execute("INSERT INTO event VALUES ('unrelated', ?)", (PRIVATE,))
            db.execute("INSERT INTO event VALUES (?, ?)", (SESSION, WAL_ONLY))
            db.commit()
            self.assertNotIn(WAL_ONLY, original.read_bytes())
            result = self.capture(root / "source")
            self.assertIn(WAL_ONLY, result)
            self.assertNotIn(PRIVATE, result)
            self.assertTrue(original.with_name("opencode.db-wal").exists())
            new = root / "destination"
            (new / "data").mkdir(parents=True, mode=0o700)
            guest.restore(new, SESSION, io.BytesIO(result))
            target = new / "data" / "opencode" / "opencode.db"
            with closing(sqlite3.connect(target)) as live:
                self.assertEqual(live.execute("SELECT body FROM session_message").fetchone(), (WAL_ONLY,))
                self.assertEqual(live.execute("SELECT permission FROM session_v2").fetchone(), (None,))
                self.assertEqual(live.execute("SELECT aggregate_id FROM event").fetchall(), [(SESSION,)])
            with self.assertRaises(ValueError):
                guest.restore(new, SESSION, io.BytesIO(result))
            self.assertEqual(target.read_bytes(), result)

    def test_foreign_sessions_pending_work_and_credentials_fail_closed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            db, _ = self.database(root)
            for table, values in [
                ("control_account", (PRIVATE,)),
                ("credential", (PRIVATE,)),
                ("session_message", ("alien", OTHER, PRIVATE)),
                ("session_inbox", (SESSION, PRIVATE)),
                ("session_v2", (OTHER, "/lab/project", None, None, None, None, "global", None)),
            ]:
                db.execute(f"INSERT INTO {table} VALUES ({','.join('?' for _ in values)})", values)
                db.commit()
                output = io.BytesIO()
                with self.assertRaises(ValueError):
                    guest.capture(root, SESSION, output)
                self.assertEqual(output.getvalue(), b"")
                db.execute(f"DELETE FROM {table} WHERE rowid=(SELECT MAX(rowid) FROM {table})")
                db.commit()

    def test_rejects_wrong_session_and_wal_sibling_before_publication(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            self.database(root / "source")
            result = self.capture(root / "source")
            new = root / "destination"
            directory = new / "data" / "opencode"
            directory.mkdir(parents=True, mode=0o700)
            with self.assertRaises(ValueError):
                guest.restore(new, OTHER, io.BytesIO(result))
            self.assertEqual(list(directory.iterdir()), [])
            sidecar = directory / "opencode.db-wal"
            sidecar.write_bytes(PRIVATE)
            with self.assertRaises(ValueError):
                guest.restore(new, SESSION, io.BytesIO(result))
            self.assertEqual(sidecar.read_bytes(), PRIVATE)
            self.assertFalse((directory / "opencode.db").exists())


if __name__ == "__main__":
    unittest.main()
