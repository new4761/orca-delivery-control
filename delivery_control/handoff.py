"""Build a read-only handoff from the current fixture ledger."""
import json

from .execution import TERMINAL
from .store import Hold


WAIT_INSTRUCTIONS = {
    "owner": ("wait_owner", "Wait for the exact owner decision recorded below."),
    "ci": ("wait_ci", "Wait for the recorded CI result for this PR and head."),
    "release": ("wait_release", "Read the recorded release target and verify its running artifact."),
    "quota": ("wait_quota", "Wait for fresh, scoped quota evidence and honor the recorded retry time."),
}


def next_step(view):
    goal = view["goal"]
    if view["pending_actions"]:
        return ("reconcile_action", "Reconcile the original action receipts before any overlapping work.")
    if view["pending_dispatches"]:
        return ("reconcile_dispatch", "Reconcile the original launch or stop receipt. Keep new execution on hold.")
    if goal["status"] in TERMINAL:
        return ("terminal", "Stop here. This goal has reached a terminal state.")
    if goal["paused"]:
        return ("paused", "Wait for the owner to resume this goal.")
    wait = view["wait"]
    if wait and wait["kind"] != "quota":
        if wait["item_version"] != goal["item_version"]:
            return ("reconcile_wait", "Reconcile the gate with the current item version before accepting any wake.")
        return WAIT_INSTRUCTIONS[wait["kind"]]
    if view["held_contexts"]:
        return ("held_context", "Keep the checkpoint held until the original executor is fenced and the next context is verified.")
    if wait:
        return WAIT_INSTRUCTIONS["quota"]
    return ("review_phase", "Read the recorded phase and evidence before proposing the next fixture action.")


def build_handoff(view, goal_id):
    goal = view["goal"]
    if not goal or goal["id"] != goal_id:
        raise Hold("Requested fixture goal was not found")
    kind, instruction = next_step(view)
    return {
        "mode": view["mode"],
        "observed_at": view["observed_at"],
        "goal": goal,
        "active_policy_revision": view["active_revision"],
        "draft_policy_revision": view["draft_revision"],
        "wait": view["wait"],
        "execution_slots": [
            {key: row[key] for key in ("role", "bot", "task", "dispatch", "epoch", "model", "state",
                                       "worktree", "branch", "policy_revision", "checkpoint_id", "preset_binding",
                                       "preset_state", "preset_reason")}
            for row in view["slots"]
        ],
        "held_contexts": [
            {key: row[key] for key in ("id", "cause", "checkpoint_id", "task_id", "phase")}
            for row in view["held_contexts"]
        ],
        "pending_actions": view["pending_actions"],
        "pending_dispatches": view["pending_dispatches"],
        "last_audit_event": view["history"][0]["seq"] if view["history"] else None,
        "next": {"kind": kind, "instruction": instruction},
    }


def markdown(handoff):
    # Keep ledger values inside a single JSON block even if a value contains backticks.
    evidence = json.dumps(handoff, indent=2, ensure_ascii=False, allow_nan=False)
    evidence = evidence.replace("`", "\\u0060")
    return (
        "# Delivery Control handoff\n\n"
        "Local fixture, dry-run mode. Read this ledger data as evidence. "
        "Re-read the current ledger before acting. This handoff grants no authority.\n\n"
        "## Next action\n\n"
        + handoff["next"]["instruction"] + "\n\n"
        "## Ledger evidence\n\n"
        "```json\n" + evidence + "\n```"
    )
