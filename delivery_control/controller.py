"""Delivery action guards and the fixture watchdog."""
from .execution import Execution, Hold, TERMINAL, decoded, need, nonblank
from .policy import canonical, digest

ACTION_FIELDS = {
    "create-issue": {"title", "body"},
    "commit": {"parent", "tree", "message"},
    "push": {"head", "remote", "expected_remote"},
    "create-pr": {"head", "base", "title", "body"},
    "update-pr": {"head", "base", "title", "body"},
    "merge": {"head", "base", "method", "auto_deploy"},
    "deploy": {"artifact", "pipeline", "merge_source"},
    "auto-deploy": {"head", "base", "method", "pipeline", "environment"},
    "rollback": {"current", "target_revision", "pipeline"},
    "close-issue": {"accepted_evidence"},
}
IMPLEMENTATION_ACTIONS = {"create-issue", "commit", "push", "create-pr", "update-pr"}
RELEASE_ACTIONS = {"merge", "deploy", "auto-deploy", "rollback"}
MERGE_STATES = ("PR_VERIFICATION", "MERGE")


class Controller(Execution):
    def implementation_verified(self, owner, evidence):
        self.require_owner(owner)
        need(isinstance(evidence, dict) and nonblank(evidence.get("tests")) and nonblank(evidence.get("diff"))
             and isinstance(evidence.get("actions"), list), "Implementation needs tests and diff evidence")
        with self.store.transaction():
            goal = self.goal(active=True)
            need(goal["phase"] == "IMPLEMENTATION", "Implementation is not pending")
            declared = set(evidence["actions"])
            expected = self.store.rows("SELECT id,state FROM action WHERE kind IN "
                                       "('create-issue','commit','push','create-pr','update-pr')")
            need(all(row["state"] == "verified" for row in expected)
                 and declared == {row["id"] for row in expected}, "Implementation actions are not reconciled")
            self.db.execute("UPDATE goal SET phase='PR_VERIFICATION',implementation=?", (canonical(evidence),))
            self.audit("implementation_verified", goal["id"])

    def set_pr(self, target, head, base, required_checks):
        need(all(nonblank(value) for value in (target, head, base)) and isinstance(required_checks, list)
             and all(nonblank(value) for value in required_checks)
             and len(required_checks) == len(set(required_checks)), "Invalid PR identity or required checks")
        pr = dict(target=target, head=head, base=base, checks=sorted(required_checks))
        with self.store.transaction():
            goal = self.goal(active=True)
            need(goal["phase"] in MERGE_STATES, "PR verification is not active")
            if pr == goal["pr"]:
                return
            previous = goal["pr"]
            if previous:
                need(previous["target"] == target, "A different PR needs another authorized slice")
                need(not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"),
                     "Reconcile pending release operations before updating PR")
                self.db.execute("UPDATE approval SET state='revoked' WHERE state='approved'"
                                " AND action_id IN (SELECT id FROM action WHERE kind IN ('merge','auto-deploy'))")
                self.db.execute("UPDATE action SET state='invalidated' WHERE state IN ('prepared','approved')"
                                " AND kind IN ('merge','auto-deploy')")
            else:
                self.db.execute("INSERT INTO reservation VALUES(?,?,NULL)", ("pr:"+target, goal["id"]))
            self.db.execute("UPDATE goal SET phase='PR_VERIFICATION',pr=?,verification=NULL", (canonical(pr),))
            self.audit("pr_target_changed" if previous else "pr_linked", target, head=head, base=base)

    def observe_review(self, target, head, base, reviewer, *, check_ids, review_id):
        with self.store.transaction():
            goal = self.goal(active=True)
            pr = goal["pr"]
            worker = self.store.one("SELECT assignee FROM task WHERE role='worker' ORDER BY rowid LIMIT 1")
            valid = (goal["phase"] in MERGE_STATES and pr and
                     (target, head, base) == (pr["target"], pr["head"], pr["base"]) and
                     reviewer == "ITU" and reviewer != worker["assignee"] and nonblank(review_id) and
                     isinstance(check_ids, dict) and set(check_ids) == set(pr["checks"])
                     and all(nonblank(value) for value in check_ids.values()))
            self.audit("review_matched" if valid else "review_ignored", target, head=head, base=base)
            if not valid:
                return False
            record = dict(target=target, head=head, base=base, check_ids=check_ids,
                          review_id=review_id, reviewer=reviewer)
            if goal["verification"] and record != goal["verification"]:
                self.invalidate_release_approval()
            self.db.execute("UPDATE goal SET phase='MERGE',verification=?", (canonical(record),))
            return True

    def invalidate_release_approval(self):
        self.db.execute("UPDATE approval SET state='revoked' WHERE state='approved'"
                        " AND action_id IN (SELECT id FROM action WHERE kind IN ('merge','auto-deploy'))")
        self.db.execute("UPDATE action SET state='invalidated' WHERE state IN ('prepared','approved')"
                        " AND kind IN ('merge','auto-deploy')")

    def assign_release(self, owner, worker_id):
        self.require_owner(owner)
        with self.store.transaction():
            goal = self.goal(active=True)
            worker = self.dispatch(worker_id)
            need(goal["phase"] == "MERGE" and worker and worker["state"] == "live", "Release requires verified PR")
            task = self.task(worker["task_id"])
            need(task["active"] and task["role"] == "worker" and task["assignee"] != "ISUB",
                 "Assignment is not the current implementation worker")
            need(not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"),
                 "Reconcile uncertain actions before granting the release slot")
            self.save_checkpoint(worker_id, {"handoff": "release", "verification": goal["verification"]}, goal)
            self.db.execute("UPDATE dispatch SET state='fence_pending' WHERE id=?", (worker_id,))
        if not self.fence(worker_id):
            raise Hold("Implementation worker quiescence is unverified")
        return self.claim_release(owner, worker_id)

    def claim_release(self, owner, worker_id):
        self.require_owner(owner)
        with self.store.transaction():
            goal = self.goal(active=True)
            worker = self.dispatch(worker_id)
            need(worker and worker["state"] == "fenced" and goal["phase"] == "MERGE",
                 "Confirm worker settlement before release assignment")
            task = self.task(worker["task_id"])
            need(task["active"] and task["role"] == "worker" and task["assignee"] != "ISUB",
                 "Release was already assigned")
            release_id = goal["slice"] + ":release"
            self.session_policy(task["id"], worker)
            self.db.execute("UPDATE task SET active=0 WHERE id=?", (task["id"],))
            self.db.execute("UPDATE dispatch SET state='settled' WHERE id=?", (worker_id,))
            self.db.execute("INSERT INTO task(id,goal_id,slice,role,assignee,worktree,branch,environment)"
                            " VALUES(?,?,?,'worker','ISUB',?,?,?)",
                            (release_id, goal["id"], goal["slice"], task["worktree"], task["branch"], task["environment"]))
            self.inherit_preset(task["id"], release_id, worker)
            self.db.execute("UPDATE reservation SET task_id=? WHERE task_id=?", (release_id, task["id"]))
            self.audit("release_slot_assigned", release_id, bot="ISUB", handoff=worker_id)
        return self.launch(release_id)

    def action(self, action_id):
        return decoded(self.store.one("SELECT * FROM action WHERE id=?", action_id))

    def authority(self, dispatch_id, goal):
        record = self.dispatch(dispatch_id)
        need(record and record["state"] == "live" and goal["status"] == "WORKING" and not goal["paused"]
             and not self.gate_wait(), "No runnable delivery authority")
        need(not self.clock_due(record, self.clock()), "Execution context needs handoff")
        task = self.task(record["task_id"])
        need(task["active"] and task["goal_id"] == goal["id"] and task["slice"] == goal["slice"],
             "Stale or unrelated execution epoch")
        policy = self.session_policy(task["id"], record)["body"]
        mode = self.worker_mode(task, policy, self.fx.read_observations) if task["role"] == "worker" else self.live_leader()
        need(mode, "No runnable delivery authority")
        return task

    def validate_action(self, goal, task, kind, target, args):
        need(isinstance(kind, str) and kind in ACTION_FIELDS and nonblank(target) and isinstance(args, dict),
             "Unsupported fixture action")
        required = ACTION_FIELDS[kind]
        allowed = required | ({"pipeline", "environment"} if kind == "merge" else set())
        need(required <= set(args) <= allowed, "Missing or unexpected exact action argument")
        need(all(type(value) is bool if key == "auto_deploy" else nonblank(value)
                 for key, value in args.items()), "Action argument type mismatch")
        if kind in IMPLEMENTATION_ACTIONS:
            need(goal["phase"] == "IMPLEMENTATION", "Implementation mutation is outside phase")
            need((kind == "create-issue" and task["assignee"] == "ISUS") or
                 (task["role"] == "worker" and task["assignee"] != "ISUB"), "Wrong implementation action owner")
        if kind in RELEASE_ACTIONS:
            need(task["assignee"] == "ISUB", "ISUB owns fixture release actions")
        if kind in ("merge", "auto-deploy"):
            pr = goal["pr"]
            need(goal["phase"] == "MERGE" and goal["verification"] and pr and
                 (target, args["head"], args["base"]) == (pr["target"], pr["head"], pr["base"]),
                 "Exact-head and base verification required")
            need(args["method"] in ("merge", "squash", "rebase"), "Unknown merge method")
            if kind == "auto-deploy" or args.get("auto_deploy"):
                need(nonblank(args.get("pipeline")) and args.get("environment") == task["environment"],
                     "Auto-deploy needs the exact pipeline and reserved environment")
            elif set(args) != required:
                raise Hold("Unexpected side-effect arguments for merge")
        if kind == "deploy":
            merge = self.action(args["merge_source"])
            need(goal["phase"] == "DEPLOYMENT" and target == task["environment"] and merge and
                 merge["kind"] == "merge" and merge["state"] == "verified" and
                 not merge["arguments"]["auto_deploy"], "Deploy requires a verified non-auto-deploy merge")
        if kind == "rollback":
            running = self.fx.read_release(target)
            need(goal["phase"] == "RELEASE_VERIFICATION" and target == task["environment"] and
                 running and running["revision"] == args["current"], "Rollback source revision changed")
        if kind == "close-issue":
            need(task["assignee"] == "ISUS" and goal["phase"] == "GOAL_EVALUATION" and
                 args["accepted_evidence"] == (goal["verification"] or {}).get("acceptance"),
                 "Issue closure requires verified acceptance evidence and goal owner")

    def prepare_action(self, dispatch_id, kind, target, arguments):
        with self.store.transaction():
            goal = self.goal(active=True)
            task = self.authority(dispatch_id, goal)
            self.validate_action(goal, task, kind, target, arguments)
            need(not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"),
                 "An action still requires reconciliation")
            verified = self.store.one(
                "SELECT id FROM action WHERE goal_id=? AND slice=? AND kind=? AND target=?"
                " AND arguments=? AND state='verified'",
                goal["id"], goal["slice"], kind, target, canonical(arguments))
            need(not verified, "This exact logical action has already been verified")
            body = dict(goal=goal["id"], slice=goal["slice"], kind=kind, target=target, arguments=arguments,
                        dispatch=dispatch_id, item_version=goal["item_version"])
            sha = digest(body)
            key = "action:" + sha
            self.db.execute("INSERT INTO action VALUES(?,?,?,?,?,?,?,?,?,'prepared',NULL)"
                            " ON CONFLICT(id) DO NOTHING",
                            (key, goal["id"], dispatch_id, goal["slice"], kind, target,
                             canonical(arguments), sha, goal["item_version"]))
            row = self.action(key)
            need(row["state"] == "prepared", "Same exact action is already recorded")
            self.audit("action_prepared", key, kind=kind)
            return row

    def approve_action(self, owner, action_id, act_hash, expected_item_version, *, ttl=900):
        self.require_owner(owner)
        need(type(ttl) is int and 0 < ttl <= 3600, "Approval needs a bounded expiry")
        with self.store.transaction():
            goal = self.goal(active=True)
            row = self.action(action_id)
            need(row and row["state"] == "prepared" and row["hash"] == act_hash and
                 expected_item_version == row["item_version"] == goal["item_version"],
                 "Approval mismatches the current exact action")
            task = self.authority(row["dispatch_id"], goal)
            self.validate_action(goal, task, row["kind"], row["target"], row["arguments"])
            now = self.clock()
            self.db.execute("INSERT INTO approval VALUES(?,?,?,?,?,?,'approved')",
                            (action_id, goal["owner"], act_hash, expected_item_version, now, now+ttl))
            self.db.execute("UPDATE action SET state='approved' WHERE id=?", (action_id,))
            self.audit("fixture_approval", action_id, expires=now+ttl)

    def valid_approval(self, action, goal):
        receipt = self.store.one("SELECT * FROM approval WHERE action_id=?", action["id"])
        return (action["state"] == "approved" and receipt and receipt["state"] == "approved" and
                receipt["owner"] == goal["owner"] and receipt["hash"] == action["hash"] and
                receipt["item_version"] == action["item_version"] == goal["item_version"] and
                receipt["decided"] <= self.clock() < receipt["expires"])

    def related_deploy(self, merge, goal):
        args = dict(merge["arguments"])
        args.pop("auto_deploy")
        approved = decoded(self.store.one("SELECT * FROM action WHERE kind='auto-deploy'"
                                          " AND dispatch_id=? AND target=? AND arguments=? AND state='approved'",
                                          merge["dispatch_id"], merge["target"], canonical(args)))
        need(approved and self.valid_approval(approved, goal), "Auto-deploy merge needs both exact approvals")
        return approved

    def execute_action(self, action_id, dispatch_id):
        with self.store.transaction():
            goal = self.goal(active=True)
            task = self.authority(dispatch_id, goal)
            action = self.action(action_id)
            need(action and action["dispatch_id"] == dispatch_id and self.valid_approval(action, goal),
                 "No current single-use approval")
            kind, args = action["kind"], action["arguments"]
            self.validate_action(goal, task, kind, action["target"], args)
            need(kind != "auto-deploy", "Pipeline effects are reconciled from the merge")
            need(not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"),
                 "Reconcile uncertain operations before continuing")
            need(self.fx.item_version == goal["item_version"], "Authoritative item version changed")
            # This check and the intent write precede the fake adapter invocation.
            auto = self.related_deploy(action, goal) if kind == "merge" and args["auto_deploy"] else None
            for row in [action] + ([auto] if auto else []):
                state = "unknown" if row is auto else "dispatching"
                self.db.execute("UPDATE approval SET state='consumed' WHERE action_id=?", (row["id"],))
                self.db.execute("UPDATE action SET state=? WHERE id=?", (state, row["id"]))
                self.audit("action_intent", row["id"], kind=row["kind"])
        try:
            receipt = self.fx.mutate(action, auto)
        except TimeoutError:
            receipt = None
        return self.settle_action(action_id, receipt)

    def settle_action(self, action_id, receipt):
        with self.store.transaction():
            action = self.action(action_id)
            need(action and action["state"] in ("unknown", "dispatching"), "No pending action to reconcile")
            goal = self.goal()
            kind, args = action["kind"], action["arguments"]
            valid = (isinstance(receipt, dict) and receipt.get("applied") is True and
                     (receipt.get("operation"), receipt.get("target"), receipt.get("hash")) ==
                     (action["id"], action["target"], action["hash"]) and nonblank(receipt.get("revision")))
            if valid and kind in ("deploy", "auto-deploy"):
                environment = args["environment"] if kind == "auto-deploy" else action["target"]
                running = self.fx.read_release(environment)
                expected = receipt["revision"] if kind == "auto-deploy" else args["artifact"]
                valid = (running and running.get("complete") is True and running.get("artifact") == expected
                         and running.get("revision") == receipt["revision"])
            state = "verified" if valid else "unknown"
            self.db.execute("UPDATE action SET state=?,receipt=? WHERE id=?",
                            (state, canonical(receipt) if valid else None, action_id))
            self.audit("action_verified" if valid else "action_unknown", action_id, kind=kind)
            if valid and goal and goal["status"] not in TERMINAL:
                if kind == "merge":
                    self.db.execute("UPDATE goal SET phase='DEPLOYMENT' WHERE phase='MERGE'")
                elif kind in ("deploy", "auto-deploy"):
                    self.db.execute("UPDATE goal SET phase='RELEASE_VERIFICATION' WHERE phase='DEPLOYMENT'")
            return bool(valid)

    def reconcile_action(self, action_id):
        return self.settle_action(action_id, self.fx.read_action(action_id))

    def verify_release(self, deployment_id, verifier, acceptance):
        with self.store.transaction():
            goal = self.goal(active=True)
            action = self.action(deployment_id)
            need(goal["phase"] == "RELEASE_VERIFICATION" and verifier == "IJU" and nonblank(acceptance)
                 and action and action["state"] == "verified" and action["kind"] in ("deploy", "auto-deploy"),
                 "Independent deployment verification required")
            env = action["arguments"].get("environment", action["target"])
            artifact = action["arguments"].get("artifact", action["receipt"]["revision"])
            running = self.fx.read_release(env)
            need(running and running.get("complete") is True and running.get("artifact") == artifact and
                 running["revision"] == action["receipt"]["revision"],
                 "Current running revision and rollout do not match")
            verification = dict(goal["verification"], release=running["revision"], acceptance=acceptance)
            self.db.execute("UPDATE goal SET phase='GOAL_EVALUATION',verification=?", (canonical(verification),))
            self.audit("running_release_verified", deployment_id, verifier=verifier)

    def evaluate(self, owner, evidence_by_condition):
        self.require_owner(owner)
        with self.store.transaction():
            goal = self.goal(active=True)
            need(goal["phase"] == "GOAL_EVALUATION" and isinstance(evidence_by_condition, dict)
                 and set(evidence_by_condition) == set(goal["done_means"]) and
                 all(nonblank(v) for v in evidence_by_condition.values()) and
                 not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"),
                 "All done-means need reconciled evidence")
            self.audit("goal_evaluated", goal["id"], evidence_hash=digest(evidence_by_condition))
            self.terminate("COMPLETED", goal["id"])

    def sync_item(self, state, *, expected_version):
        need(state in ("planned", "in-progress", "waiting", "needs-you", "done", "canceled"),
             "Unknown native item status")
        with self.store.transaction():
            goal = self.goal(active=True)
            need(expected_version == goal["item_version"], "Local item version changed")
            self.audit("item_sync_intent", goal["item"], version=expected_version)
        updated, current = self.fx.item_cas(expected_version, state)
        with self.store.transaction():
            self.db.execute("UPDATE goal SET item_version=? WHERE item_version=?", (current, expected_version))
            self.audit("item_updated" if updated else "item_conflict", goal["item"], version=current)
        return updated

    def check_once(self):
        now = self.clock()
        goal = self.goal()
        pending = self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching') LIMIT 1")
        if not goal or goal["status"] in TERMINAL and not pending:
            return dict(status="idle")
        poll = self.store.one("SELECT * FROM poll WHERE name='fixture'")
        if poll and now < poll["due"]:
            return dict(status="waiting", next_due=poll["due"])
        try:
            observations = self.fx.poll()
        except TimeoutError:
            failures = 1 + (poll["failures"] if poll else 0)
            due = now+min(900, 15*2**min(failures-1, 6))
            with self.store.transaction():
                self.persist_poll(failures, due, poll["last_success"] if poll else None, "timeout")
                self.audit("poll_timeout", goal["id"], next_due=due)
            return dict(status="backoff", next_due=due)
        due = now+15
        with self.store.transaction():
            self.store_observations(observations)
            self.persist_poll(0, due, now, None)
        self.advance_quota_failover(observations)
        for record in self.store.rows("SELECT id FROM dispatch WHERE state IN ('live','suspended')"):
            if goal["status"] not in TERMINAL and self.context_due(record["id"]):
                self.hold_context(record["id"], "deadline")
        return dict(status="observed", next_due=due, observations=len(observations))

    def persist_poll(self, failures, due, last_success, reason):
        self.db.execute("INSERT INTO poll VALUES('fixture',?,?,?,?) ON CONFLICT(name) DO UPDATE SET"
                        " failures=excluded.failures,due=excluded.due,last_success=excluded.last_success,"
                        " reason=excluded.reason", (failures, due, last_success, reason))

    def status(self):
        goal = self.goal()
        wait = self.gate_wait() or self.store.one("SELECT * FROM wait WHERE active=1 ORDER BY rowid DESC LIMIT 1")
        return dict(mode="dry_run", goal=goal, wait=wait, active_revision=self.pointer("active"),
                    draft_revision=self.pointer("draft"), poll=self.store.one("SELECT * FROM poll WHERE name='fixture'"))
