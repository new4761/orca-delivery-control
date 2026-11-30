"""Verify a supervised source on this Mac using Orca's public CLI."""

import json
import subprocess

from .store import Hold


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

    cursor = None
    seen = set()
    matched = False
    while True:
        options = ["--cursor", cursor] if cursor else []
        listing, listing_runtime = read("worker-list", "--run", run_id, "--include-remote", *options)
        if (listing_runtime != runtime or listing.get("warnings") not in (None, [])
                or (listing.get("scope") or {}).get("run") != run_id):
            raise Hold("Orca could not verify the complete worker history for this task")
        for row in listing["workers"]:
            if row.get("runId") != run_id or row.get("taskId") != task_id:
                continue
            if row.get("dispatchId") == dispatch_id:
                if matched or row.get("dispatchStatus") != "failed" or row.get("terminalState") != "released":
                    raise Hold("The source dispatch changed during verification")
                matched = True
            elif (not matched or row.get("dispatchStatus") not in ("failed", "completed")
                  or row.get("terminalState") != "released"):
                raise Hold("The Orca task has another dispatch that could own its work")
        page = listing["page"]
        if page.get("hasMore") is False and matched:
            return {"status": "source_exited", "provider": provider}
        cursor = page.get("nextCursor")
        if page.get("hasMore") is not True or not cursor or cursor in seen:
            raise Hold("Orca could not locate the dispatch in the complete worker history")
        seen.add(cursor)
