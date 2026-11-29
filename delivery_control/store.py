"""Private local ledger and migration."""
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import sqlite3
import stat
import uuid


class Hold(RuntimeError):
    """The guard lacks evidence or authority for the requested transition."""


def private_file(path):
    fd = os.open(path, os.O_CREAT | os.O_NOFOLLOW | os.O_RDWR, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        os.close(fd)
        raise Hold("Fixture state files must be private regular files")
    return fd


class Store:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = self.directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise Hold("Use a new private fixture state directory")
        self.lock = private_file(self.directory / "controller.lock")
        self.db = None
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            path = self.directory / "fixture-ledger.sqlite3"
            os.close(private_file(path))
            self.db = sqlite3.connect(path, isolation_level=None)
            self.db.row_factory = sqlite3.Row
            self.db.execute("PRAGMA foreign_keys=ON")
            self.db.execute("PRAGMA synchronous=FULL")
            self.db.execute("PRAGMA journal_mode=WAL")
            version = self.db.execute("PRAGMA user_version").fetchone()[0]
            if version == 0:
                schema = Path(__file__).with_name("001-ledger.sql").read_text()
                self.db.executescript("BEGIN IMMEDIATE;\n" + schema + "\nPRAGMA user_version=1; COMMIT;")
                version = 1
            if version == 1:
                schema = Path(__file__).with_name("002-presets.sql").read_text()
                # v1 has one global policy. Preserve existing dispatch pins, not the
                # current global pointer, when migrating an already-started task.
                self.db.executescript("BEGIN IMMEDIATE;\n" + schema)
                try:
                    self.db.execute("INSERT INTO ledger_identity VALUES(?)", (uuid.uuid4().hex,))
                    active = self.one("SELECT value FROM pointer WHERE name='active'")
                    if active:
                        revision = active["value"]
                        self.db.execute("INSERT INTO preset VALUES('fixture-default','Default fixture','default fixture',?,0)",
                                        (revision,))
                        self.db.execute("INSERT INTO preset_version SELECT 'fixture-default',revision,revision"
                                        " FROM policy WHERE approved_at IS NOT NULL")
                        self.db.execute("INSERT INTO session_binding SELECT t.id,'fixture-default',d.policy_revision,p.hash"
                                        " FROM task t JOIN dispatch d ON d.id=(SELECT x.id FROM dispatch x"
                                        " WHERE x.task_id=t.id ORDER BY x.epoch DESC LIMIT 1)"
                                        " JOIN policy p ON p.revision=d.policy_revision")
                    self.db.execute("PRAGMA user_version=2")
                    self.db.commit()
                except BaseException:
                    self.db.rollback()
                    raise
            elif version != 2:
                raise Hold("Unsupported fixture ledger version")
        except BlockingIOError as exc:
            self.close()
            raise Hold("Another fixture controller owns this state directory") from exc
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.db is not None:
            self.db.close()
            self.db = None
        if self.lock is not None:
            os.close(self.lock)
            self.lock = None

    @contextmanager
    def transaction(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            self.db.rollback()
            raise
        else:
            self.db.commit()

    def one(self, sql, *arguments):
        row = self.db.execute(sql, arguments).fetchone()
        return dict(row) if row else None

    def rows(self, sql, *arguments):
        return [dict(row) for row in self.db.execute(sql, arguments)]
