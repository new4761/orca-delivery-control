"""Verify a supervised source on this Mac using Orca's public CLI."""

import json
import re
import subprocess

from .store import Hold


# Orca adds this exact warning to every nonfinal worker-list page. It is the only
# warning a history reader may accept, and only on a page that reports more history.
PAGINATION_WARNING = re.compile(r"Showing \d+ of \d+ Dispatches, newest first; more are on later pages\. "
                                r"Follow page\.nextCursor with --cursor\.")


def read(*args):
    command = ["orca", "orchestration", *args, "--environment", "local", "--json", "--full"]
    try:
        reply = subprocess.run(command, capture_output=True, text=True, check=True, timeout=12)
        envelope = json.loads(reply.stdout)
        result = envelope["result"]
        runtime = envelope["_meta"]["runtimeId"]
        if envelope.get("ok") is True and isinstance(result, dict) and isinstance(runtime, str) and runtime:
            return result, runtime
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        pass
    raise Hold("Local Orca did not return a verified worker record")


def only_agent_terminal(worker, resource):
    rows = worker.get("residualResources")
    if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
        return False
    row = rows[0]
    return (row.get("kind") == "terminal" and row.get("role") == "agent" and row.get("action") == "created"
            and row.get("id") is not None and row["id"] == worker.get("agentTerminalHandle")
            and row["id"] == resource.get("terminalHandle"))


def verify_exit(source, dispatch_id, provider, *, allow_released_terminal_record=False):
    dispatch = source.get("dispatch") or {}
    worker = source.get("worker") or {}
    observation = source.get("observation") or {}
    resource = source.get("terminalResource") or {}
    launch = (worker.get("startOptions") or {}).get("launch") or {}
    effective = launch.get("effective") or {}
    run_id, task_id = dispatch.get("runId"), dispatch.get("taskId")
    if (dispatch.get("id") != dispatch_id or worker.get("dispatchId") != dispatch_id
            or not run_id or not task_id or dispatch.get("hostScope") != {"kind": "local", "hostId": "local"}
            or effective.get("agent") != provider):
        raise Hold("The dispatch does not identify the requested local provider")
    if (dispatch.get("status") != "failed" or not dispatch.get("capabilityRevokedAt")
            or worker.get("state") not in ("failed", "stopped")
            or (worker.get("residualResources") != [] and not
                (allow_released_terminal_record and only_agent_terminal(worker, resource)))
            or observation.get("status") != "exited" or observation.get("exactWorker") is not True
            or observation.get("addressable") is not False or source.get("handedOnTo") is not None
            or resource.get("ownerDispatchId") != dispatch_id or resource.get("ownershipState") != "released"
            or resource.get("releaseState") != "released"):
        raise Hold("Orca has not proved the exact worker exited and released its resources")
    return run_id, task_id


def verify(dispatch_id, provider):
    source, runtime = read("worker-show", "--dispatch", dispatch_id)
    run_id, task_id = verify_exit(source, dispatch_id, provider)

    tasks, task_runtime = read("task-list", "--run", run_id, "--status", "failed")
    if task_runtime != runtime or not any(task.get("id") == task_id and task.get("run_id") == run_id
                                          and task.get("status") == "failed" for task in tasks.get("tasks", [])):
        raise Hold("The exact Orca task is no longer failed in its original run")

    matched = False
    for row in worker_history(read, run_id, runtime):
        if row.get("runId") != run_id or row.get("taskId") != task_id:
            continue
        if row.get("dispatchId") == dispatch_id:
            if matched or row.get("dispatchStatus") != "failed" or row.get("terminalState") != "released":
                raise Hold("The source dispatch changed during verification")
            matched = True
        elif (not matched or row.get("dispatchStatus") not in ("failed", "completed")
              or row.get("terminalState") != "released"):
            raise Hold("The Orca task has another dispatch that could own its work")
    if not matched:
        raise Hold("Orca could not locate the dispatch in the complete worker history")
    return {"status": "source_exited", "provider": provider}


def worker_history(reader, run, runtime):
    """Yield every worker row of one run, reading each worker-list page exactly once.

    A page is accepted only from the same runtime and run scope. Its warnings must be
    empty, or Orca's fixed pagination warning on a page that reports more history with a
    new cursor. Any other warning, a repeated or missing cursor, or a malformed page holds.
    """
    cursor, seen = None, set()
    while True:
        options = ["--cursor", cursor] if cursor else []
        listing, page_runtime = reader("worker-list", "--run", run, "--include-remote", *options)
        listing = listing if isinstance(listing, dict) else {}
        page = listing.get("page")
        workers = listing.get("workers")
        warnings = listing.get("warnings")
        warnings = [] if warnings is None else warnings
        if (page_runtime != runtime or (listing.get("scope") or {}).get("run") != run
                or not isinstance(page, dict) or type(page.get("hasMore")) is not bool
                or not isinstance(workers, list) or not isinstance(warnings, list)):
            raise Hold("Orca could not verify the complete worker history")
        more = page["hasMore"]
        if warnings and not (more and all(isinstance(text, str) and PAGINATION_WARNING.fullmatch(text)
                                          for text in warnings)):
            raise Hold("Orca could not verify the complete worker history")
        following = page.get("nextCursor")
        if more and (not isinstance(following, str) or not following or following in seen):
            raise Hold("Orca returned an incomplete worker history")
        for row in workers:
            if not isinstance(row, dict):
                raise Hold("Orca could not verify the complete worker history")
            yield row
        if not more:
            return
        seen.add(following)
        cursor = following
