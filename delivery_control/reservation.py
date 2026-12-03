"""Reserve each enrolled worktree for one unresolved writer on this host.

Every supervisor ledger (standalone, resident Bot and resident supervised) checks the
same marker before it inspects or changes a task. The marker lives in the worktree's
own Git directory, so it is shared by any ledger that enrolls that worktree and it is
outside the working tree that checkpoints fingerprint.

A reservation is released only after the owning ledger records native completion. A
stale handle, unresolved mutation or failed readback keeps it in place.
"""

import json
import os
from pathlib import Path

from .native_reconciler import git
from .store import Hold
from .supervised import read_private, write_new

MARKER = "delivery-control-writer.json"


def marker_path(worktree):
    raw = git(worktree, "rev-parse", "--absolute-git-dir").rstrip(b"\n")
    directory = Path(os.fsdecode(raw))
    if not directory.is_absolute() or not directory.is_dir():
        raise Hold("Could not locate the enrolled worktree's Git directory")
    return directory / MARKER


def claim_record(binding, ledger):
    return {"schema": 1, "ledger": str(Path(ledger).resolve()), "task": binding.task.key,
            "worktree_id": binding.worktree_id, "worktree": str(binding.worktree)}


def _current(path):
    try:
        return json.loads(read_private(path, 8192))
    except FileNotFoundError:
        return None
    except (OSError, ValueError, Hold):
        raise Hold("The enrolled worktree has an unreadable writer reservation") from None


def _same(current, record):
    return isinstance(current, dict) and all(current.get(key) == record[key]
                                             for key in ("ledger", "task", "worktree_id", "worktree"))


def claim(binding, ledger):
    """Create or confirm this ledger's reservation. Hold if another writer has it."""
    path = marker_path(binding.worktree)
    record = claim_record(binding, ledger)
    try:
        write_new(path, json.dumps(record, sort_keys=True) + "\n")
    except FileExistsError:
        current = _current(path)
        if _same(current, record):
            return record
        raise Hold("The enrolled worktree is reserved by another unresolved writer") from None
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return record


def holder(binding):
    """Return the current reservation for a worktree, or None. Read-only."""
    return _current(marker_path(binding.worktree))


def release(binding, ledger):
    """Remove this ledger's own reservation. Another writer's marker is left untouched."""
    path = marker_path(binding.worktree)
    if _same(_current(path), claim_record(binding, ledger)):
        path.unlink()
        return True
    return False


def worktree_conflicts(bindings):
    """Task keys whose canonical worktree path or Orca worktree ID is enrolled more than once."""
    seen = {}
    for binding in bindings:
        for identity in (("path", str(binding.worktree)), ("id", binding.worktree_id)):
            seen.setdefault(identity, []).append(binding.task.key)
    return {key for keys in seen.values() if len(keys) > 1 for key in keys}
