"""Repeatable end-to-end acceptance scenario with counted fake side effects."""
import time

from .controller import Controller
from .execution import need
from .fakes import FixtureAdapters, ManualClock
from .policy import bind_fixture, defaults


def exercise(directory, *, overview_only=False):
    adapters = FixtureAdapters()
    clock = ManualClock(time.time())
    dc = Controller(directory, adapters, clock)
    policy = bind_fixture(defaults())

    def rotate(dispatch, role, reason):
        continuation = dc.hold_context(dispatch["id"], reason)
        need(dc.fence(dispatch["id"]), "Fixture did not prove stop")
        proof = adapters.clear_proof(dispatch, continuation, "fresh-context:"+role)
        return dc.claim_clear(continuation, proof)

    def approve(dispatch, kind, target, args):
        action = dc.prepare_action(dispatch["id"], kind, target, args)
        dc.approve_action(adapters.owner, action["id"], action["hash"], action["item_version"])
        return action["id"]

    try:
        dc.install_policy(policy)
        adapters.mark_ready(policy, clock())
        target = "fixture/pos#101"
        dc.admit(adapters.owner, "fixture-pos-101", "fixture-item-101", "fixture/pos",
                 ["Release acceptance", "Running revision verified"])
        dc.prepare_slice(adapters.owner, "slice-101", "issue draft 101", "ID", "fixture/checkout",
                         "fixture-feature", "fixture-staging", preset_assignments={"leader": ("fixture-default", 1), "worker": ("fixture-default", 1)})
        leader = dc.launch("slice-101:leader")
        worker = dc.launch("slice-101:worker")
        dc.checkpoint(leader["id"], {"worktree": "fixture checkout", "evidence": ["slice scope verified"]})
        dc.record_inbox(leader["task_id"], "fixture-worker-receipt", {"task": worker["task_id"]})
        dc.wait("owner", "Approve checkout scope")
        dc.launch(leader["task_id"])
        dc.clear_owner_wait(adapters.owner, "Approve checkout scope")
        clock.advance(1)
        for dispatch in [leader, worker]:
            adapters.update_alias(dispatch["model"], clock(), "exhausted", retry_at=clock()+7200)
        dc.check_once()
        leader = dc.last_dispatch(leader["task_id"])
        worker = dc.last_dispatch(worker["task_id"])
        need(leader["state"] == worker["state"] == "live" and leader["epoch"] == worker["epoch"] == 2,
             "Fixture quota failover did not resume both tasks")
        replacement = [leader["model"], worker["model"]]
        if overview_only:
            dc.hold_context(worker["id"], "early")
            dc.fence(worker["id"])
            dc.implementation_verified(adapters.owner, {"tests": "passed", "diff": "fixture-diff-b", "actions": []})
            dc.set_pr(target, "head-b", "base", ["required-build"])
            dc.wait("ci", "PR #101 · head-b")
            return {"goal": "WAITING_EXTERNAL", "counts": dict(adapters.counts)}
        leader = rotate(leader, "leader", "early")
        worker = rotate(worker, "worker", "context")
        dc.implementation_verified(adapters.owner, {"tests": "passed", "diff": "fixture-diff-a", "actions": []})
        dc.set_pr(target, "head-a", "base", ["required-build"])
        dc.wait("ci", target+"@head-a")
        need(dc.wake("fixture-ci-1", target+"@head-a", True), "Fixture CI wake failed")
        dc.observe_review(target, "head-a", "base", "ITU", check_ids={"required-build": "build-a"}, review_id="review-a")
        release = dc.assign_release(adapters.owner, worker["id"])
        old_merge = approve(release, "merge", target, {
            "head": "head-a", "base": "base", "method": "squash", "auto_deploy": False})
        dc.set_pr(target, "head-b", "base", ["required-build"])
        need(dc.action(old_merge)["state"] == "invalidated", "Changed PR head must revoke approval")
        dc.observe_review(target, "head-b", "base", "ITU", check_ids={"required-build": "build-b"}, review_id="review-b")
        merge = approve(release, "merge", target, {
            "head": "head-b", "base": "base", "method": "squash", "auto_deploy": False})
        need(dc.execute_action(merge, release["id"]), "Fixture merge not verified")
        deploy = approve(release, "deploy", "fixture-staging", {
            "artifact": "fixture-artifact-b", "pipeline": "fixture-pipeline", "merge_source": merge})
        adapters.lose_action = True
        need(not dc.execute_action(deploy, release["id"]), "Fixture must lose deploy response")
        dc.close()
        dc = Controller(directory, adapters, clock)
        need(dc.reconcile_action(deploy), "Fixture deploy readback failed")
        dc.verify_release(deploy, "IJU", "fixture-smoke-check")
        dc.evaluate(adapters.owner, {"Release acceptance": "fixture-smoke-check",
                                     "Running revision verified": deploy})
        return {"goal": dc.goal()["status"], "replacement_models": replacement,
                "rotations": 2, "restarts": 1, "counts": dict(adapters.counts)}
    finally:
        dc.close()
