"""Fixture goal, policy, dispatch and recovery transitions."""
import json

from .fakes import FixtureAdapters
from .policy import bind_fixture, canonical, digest, route, routing_observations, signal_for, valid_observation, validate
from .store import Hold, Store
from .presets import Presets, DEFAULT_PRESET

TERMINAL = ("CANCELLED", "COMPLETED")
OPEN = ("pending", "unknown", "live", "fence_pending", "suspended")
JSON_FIELDS = ("done_means", "pr", "verification", "implementation", "body",
               "binding", "receipt", "arguments", "evidence", "proof", "detail")


def decoded(row):
    if row is not None:
        for key in JSON_FIELDS:
            if row.get(key) is not None:
                row[key] = json.loads(row[key])
    return row


def need(condition, reason):
    if not condition:
        raise Hold(reason)


def nonblank(value):
    return isinstance(value, str) and bool(value.strip())


class Execution(Presets):
    def __init__(self, directory, adapters, clock):
        if type(adapters) is not FixtureAdapters:
            raise Hold("Only the in-memory fixture adapters are available")
        self.store = Store(directory)
        self.db = self.store.db
        self.fx = adapters
        self.clock = clock
        self.runtime_clocks = {}
        try:
            with self.store.transaction():
                self.db.execute("UPDATE dispatch SET state='unknown' WHERE state='pending'")
                self.db.execute("UPDATE action SET state='unknown' WHERE state='dispatching'")
        except BaseException:
            self.store.close()
            raise

    def close(self):
        self.store.close()

    def require_owner(self, owner):
        need(owner is self.fx.owner, "Fixture owner decision required")

    def goal(self, *, active=False):
        goal = decoded(self.store.one("SELECT * FROM goal"))
        if active:
            need(goal and goal["status"] not in TERMINAL, "No active fixture goal")
        return goal

    def audit(self, event, target, **details):
        timestamp = self.clock()
        payload = dict(event=event, target=target, ts=timestamp, detail=details)
        self.db.execute("INSERT INTO history(ts,event,target,detail,digest) VALUES(?,?,?,?,?)",
                        (timestamp, event, target, canonical(details), digest(payload)))

    def admit(self, owner, goal_id, item, scope, done_means, *, inventory_complete=True):
        self.require_owner(owner)
        need(inventory_complete, "Fixture inventory has unresolved reservations")
        need(all(nonblank(v) for v in (goal_id, item, scope)) and isinstance(done_means, list)
             and bool(done_means) and all(nonblank(v) for v in done_means) and len(set(done_means)) == len(done_means),
             "Goal needs an item, scope and distinct measurable done-means")
        with self.store.transaction():
            need(self.goal() is None, "This ledger accepts one fixture goal")
            self.db.execute("INSERT INTO goal(id,singleton,item,owner,scope,done_means,phase,status,item_version)"
                            " VALUES(?,1,?,'ISUS',?,?, 'GOAL_ACCEPTED','WORKING',?)",
                            (goal_id, item, scope, canonical(done_means), self.fx.item_version))
            self.audit("goal_admitted", goal_id)

    def prepare_slice(self, owner, slice_id, issue, worker, worktree, branch, environment, *,
                      preset_assignments=None, single_worker=False):
        self.require_owner(owner)
        need(all(nonblank(v) for v in (slice_id, issue, worker, worktree, branch, environment)),
             "Slice needs issue linkage, worker and reserved resources")
        need(worker not in {"ISUS", "ISUB", "ITU", "IJU"}, "Worker must be separately assigned")
        with self.store.transaction():
            goal = self.goal(active=True)
            need(goal["phase"] == "GOAL_ACCEPTED", "One authorized slice per fixture goal")
            self.db.execute("UPDATE goal SET slice=?,phase='IMPLEMENTATION'", (slice_id,))
            slots = [("worker", worker, worktree, branch)]
            if not single_worker:
                slots.insert(0, ("leader", "ISUS", worktree + ":leader", branch + ":leader"))
            tasks = [(slice_id + ":" + role, goal["id"], slice_id, role, who, tree, ref, environment)
                     for role, who, tree, ref in slots]
            self.db.executemany("INSERT INTO task(id,goal_id,slice,role,assignee,worktree,branch,environment)"
                                " VALUES(?,?,?,?,?,?,?,?)", tasks)
            for task in tasks:
                for kind, value in (("worktree", task[5]), ("branch", task[6]), ("task", task[0])):
                    self.db.execute("INSERT INTO reservation VALUES(?,?,?)", (kind+":"+value, goal["id"], task[0]))
            for kind, value in (("issue", issue), ("repo", goal["scope"]), ("environment", environment)):
                self.db.execute("INSERT INTO reservation VALUES(?,?,NULL)", (kind+":"+value, goal["id"]))
            if preset_assignments is not None:
                need(isinstance(preset_assignments, dict) and set(preset_assignments) == {slot[0] for slot in slots},
                     "Explicit assignments must identify all prepared sessions")
                for role, (preset_id, version) in preset_assignments.items():
                    self._assign_preset(slice_id + ":" + role, preset_id, version, None)
            self.audit("slice_prepared", slice_id, issue=issue, mode="single_worker" if single_worker else "paired")

    def pointer(self, name):
        row = self.store.one("SELECT value FROM pointer WHERE name=?", name)
        return row["value"] if row else None

    def point(self, name, revision):
        self.db.execute("INSERT INTO pointer VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
                        (name, revision))

    def policy(self, revision=None):
        return decoded(self.store.one("SELECT * FROM policy WHERE revision=?",
                                     self.pointer("active") if revision is None else revision))

    def install_policy(self, fixture):
        # Initialization only. Synthetic bindings are generated here, never trusted from JSON.
        policy = bind_fixture(fixture)
        policy["revision"] = 1
        with self.store.transaction():
            need(self.pointer("active") is None and self.goal() is None, "Fixture policy was already initialized")
            self.db.execute("INSERT INTO policy VALUES(1,?,?,?)",
                            (canonical(policy), digest(policy), self.clock()))
            self.point("active", 1)
            self.point("draft", 1)
            self.db.execute("INSERT INTO preset VALUES(?, 'Default fixture', 'default fixture',1,0)", (DEFAULT_PRESET,))
            self.db.execute("INSERT INTO preset_version VALUES(?,1,1)", (DEFAULT_PRESET,))

    def save_draft(self, candidate, expected_revision):
        validate(candidate)
        with self.store.transaction():
            revision = self.pointer("draft")
            need(type(expected_revision) is int and revision == expected_revision, "Draft revision conflict")
            saved = dict(candidate, revision=self.next_policy_revision())
            self.db.execute("INSERT INTO policy VALUES(?,?,?,NULL)",
                            (saved["revision"], canonical(saved), digest(saved)))
            self.point("draft", saved["revision"])
            self.audit("draft_saved", str(saved["revision"]))
            return self.policy(saved["revision"])

    def activate_fixture(self, owner, revision, draft_hash, expected_active):
        self.require_owner(owner)
        with self.store.transaction():
            need(self.pointer("active") == expected_active and self.pointer("draft") == revision
                 and revision != expected_active, "Policy revision conflict")
            record = self.policy(revision)
            need(record["hash"] == draft_hash, "Draft hash changed")
            try:
                validate(record["body"], require_mappings=True)
            except ValueError as exc:
                raise Hold(str(exc)) from exc
            need(bind_fixture(record["body"]) == record["body"],
                 "Only canonical fixture bindings can be activated")
            self.db.execute("UPDATE policy SET approved_at=? WHERE revision=?", (self.clock(), revision))
            self.point("active", revision)
            self.db.execute("INSERT INTO preset_version VALUES(?,?,?)", (DEFAULT_PRESET, revision, revision))
            self.db.execute("UPDATE preset SET latest_version=? WHERE id=?", (revision, DEFAULT_PRESET))
            self.audit("fixture_policy_activated", str(revision), approved_draft=draft_hash)
            return self.policy(revision)

    def pause(self, owner, paused):
        self.require_owner(owner)
        with self.store.transaction():
            goal = self.goal(active=True)
            if not paused:
                need(not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"),
                     "Reconcile uncertain actions before resuming")
            self.db.execute("UPDATE goal SET paused=?", (bool(paused),))
            self.audit("paused" if paused else "resumed", goal["id"])

    def task(self, task_id):
        return self.store.one("SELECT * FROM task WHERE id=?", task_id)

    def dispatch(self, dispatch_id):
        return decoded(self.store.one("SELECT * FROM dispatch WHERE id=?", dispatch_id))

    def last_dispatch(self, task_id):
        return decoded(self.store.one("SELECT * FROM dispatch WHERE task_id=? ORDER BY epoch DESC LIMIT 1", task_id))

    def gate_wait(self):
        return self.store.one("SELECT * FROM wait WHERE active=1 AND kind <> 'quota' ORDER BY rowid DESC LIMIT 1")

    def add_wait(self, goal, kind, target, reason, due=None, deadline=None):
        existing = self.store.one("SELECT id FROM wait WHERE active=1 AND kind=? AND target=?", kind, target)
        if existing:
            self.db.execute("UPDATE wait SET reason=?,next_due=?,deadline=?,item_version=? WHERE id=?",
                            (reason, due, deadline, goal["item_version"], existing["id"]))
        else:
            seed = self.store.one("SELECT COUNT(*) AS n FROM wait")["n"]
            self.db.execute("INSERT INTO wait VALUES(?,?,?,?,?,?,1,?,?)",
                            (f"wait:{seed+1}", goal["id"], kind, target, reason, due, goal["item_version"], deadline))

    def wait(self, kind, target, *, reason=None, due=None, deadline=None):
        need(kind in ("owner", "ci", "release") and nonblank(target), "Invalid external wait")
        with self.store.transaction():
            goal = self.goal(active=True)
            need(self.gate_wait() is None, "A delivery gate is already waiting")
            self.add_wait(goal, kind, target, reason or target, due, deadline)
            self.db.execute("UPDATE goal SET status=?", ("NEEDS_OWNER" if kind == "owner" else "WAITING_EXTERNAL",))
            self.audit("wait_started", target, kind=kind)

    def release_wait(self, wait):
        self.db.execute("UPDATE wait SET active=0 WHERE id=?", (wait["id"],))
        self.db.execute("UPDATE goal SET status='WORKING'")
        for record in self.store.rows("SELECT id FROM dispatch WHERE state='suspended'"):
            dispatch = self.dispatch(record["id"])
            try:
                self.session_policy(dispatch["task_id"], dispatch)
            except Hold as exc:
                self.audit("session_binding_held", dispatch["task_id"], reason=str(exc))
                continue
            self.db.execute("UPDATE dispatch SET state='live' WHERE id=?", (dispatch["id"],))

    def clear_owner_wait(self, owner, target):
        self.require_owner(owner)
        with self.store.transaction():
            self.goal(active=True)
            pending = self.gate_wait()
            need(pending and pending["kind"] == "owner" and pending["target"] == target, "Owner wait changed")
            self.release_wait(pending)
            self.audit("owner_wait_cleared", target)

    def wake(self, event_id, target, condition_met):
        with self.store.transaction():
            goal = self.goal()
            if not goal or goal["status"] in TERMINAL or self.store.one("SELECT id FROM wake WHERE id=?", event_id):
                return False
            pending = self.gate_wait()
            accepted = bool(pending and pending["kind"] != "owner" and pending["target"] == target
                            and pending["item_version"] == goal["item_version"] and condition_met is True)
            self.db.execute("INSERT INTO wake VALUES(?,?,?,?)", (event_id, target, accepted, self.clock()))
            if accepted:
                self.release_wait(pending)
            self.audit("wake_accepted" if accepted else "wake_ignored", target)
            return accepted

    def record_inbox(self, task_id, event_id, body):
        with self.store.transaction():
            return self.db.execute("INSERT INTO inbox(task_id,event_id,body) VALUES(?,?,?)"
                                   " ON CONFLICT(event_id) DO NOTHING", (task_id, event_id, canonical(body))).rowcount == 1

    def adopt(self, task_id):
        tasks = self.store.rows("SELECT id FROM task WHERE active=1 AND role='worker' ORDER BY id")
        messages = self.store.rows("SELECT event_id FROM inbox WHERE task_id=? ORDER BY seq", task_id)
        return self.fx.adopt([row["id"] for row in tasks], [row["event_id"] for row in messages])

    def live_leader(self):
        record = self.store.one("SELECT d.* FROM dispatch d JOIN task t ON t.id=d.task_id"
                                " WHERE t.role='leader' AND t.active=1 AND d.state='live'")
        if record and not self.clock_due(record, self.clock()):
            try:
                self.session_policy(record["task_id"], self.dispatch(record["id"]))
                return record
            except Hold:
                pass
        return None

    def execution_allowed(self, goal):
        return (goal and goal["status"] == "WORKING" and not goal["paused"] and not self.gate_wait()
                and not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"))

    def runnable(self, goal, task, last):
        return (self.execution_allowed(goal) and task and task["active"]
                and (not last or last["state"] not in OPEN))

    def worker_mode(self, task, policy, observations):
        leader = self.store.one("SELECT id FROM task WHERE goal_id=? AND role='leader' AND active=1", task["goal_id"])
        if not leader:
            return "single_worker"
        if self.live_leader():
            return "paired"
        routing = policy["routing"]
        if not (routing["fallback_enabled"] and routing.get("single_worker_fallback", False)):
            return None
        last = self.last_dispatch(leader["id"])
        if last:
            continuation = self.continuation_for(last["id"])
            if last["state"] != "fenced" or not continuation or continuation["cause"] != "quota":
                return None
        try:
            pinned = self.session_policy(leader["id"], last)["body"]
        except Hold:
            return None
        decision = route(pinned, "leader", observations(), self.clock())
        signals = {row["signal"] for row in decision["trace"]} - {"disabled"}
        if decision["status"] == "WAIT_ALL_UNAVAILABLE" and signals == {"exhausted"}:
            return "single_worker_fallback"
        return None

    def launch_detail(self, dispatch_id):
        event = decoded(self.store.one("SELECT detail FROM history WHERE event='launch_intent' AND target=?",
                                       dispatch_id))
        return event["detail"] if event else {}

    def worker_started(self, goal_id):
        return self.store.one("SELECT d.id FROM dispatch d JOIN task t ON t.id=d.task_id"
                              " WHERE t.goal_id=? AND t.role='worker' LIMIT 1", goal_id) is not None

    def store_observations(self, observations):
        for item in observations:
            if valid_observation(item, self.clock()):
                self.db.execute("INSERT INTO observation VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
                                (digest(item), canonical(item), item["observed"], item["expires"]))

    def advance_quota_failover(self, observations):
        signals = routing_observations(observations, self.clock())
        for task in self.store.rows("SELECT id,role,goal_id FROM task WHERE active=1 ORDER BY role,id"):
            if not self.execution_allowed(self.goal()):
                return
            record = self.last_dispatch(task["id"])
            if not record:
                if task["role"] == "worker":
                    self.launch(task["id"], observations=observations, quota_fallback_only=True)
                elif self.worker_started(task["goal_id"]):
                    # An explicit solo slice has no leader task. In a paired slice this
                    # path restores the first leader after the worker started on quota fallback.
                    self.launch(task["id"], observations=observations)
                continue
            try:
                policy = self.session_policy(task["id"], record)
            except Hold:
                continue
            if not policy["body"]["routing"]["fallback_enabled"]:
                continue
            if record["state"] == "unknown":
                previous = self.dispatch(f"{task['id']}:{record['epoch']-1}")
                continuation = self.continuation_for(previous["id"]) if previous else None
                if (self.launch_detail(record["id"]).get("mode") == "single_worker_fallback"
                        or task["role"] == "leader" and not previous and self.worker_started(task["goal_id"])
                        or continuation and continuation["cause"] == "quota" and self.fx.owns_context(previous)):
                    self.reconcile_launch(record["id"])
                continue
            if not self.fx.owns_context(record):
                continue
            if record["state"] == "live" and signal_for(record["binding"], signals)[0] == "exhausted":
                self.hold_context(record["id"], "quota")
            continuation = self.continuation_for(record["id"])
            if (continuation and continuation["state"] == "held" and continuation["cause"] == "quota"
                    and self.fence(record["id"])):
                self.launch(task["id"], observations=observations)

    def launch(self, task_id, *, observations=None, quota_fallback_only=False):
        no_work = dict(status="NO_WORK", selected=None)

        def read_observations():
            nonlocal observations
            if observations is None:
                observations = self.fx.read_observations()
                self.store_observations(observations)
            return observations

        with self.store.transaction():
            goal, task, last = self.goal(), self.task(task_id), self.last_dispatch(task_id)
            if not self.runnable(goal, task, last):
                return no_work
            try:
                current = self.session_policy(task_id, last)
            except Hold as exc:
                if quota_fallback_only:
                    return no_work
                self.audit("session_binding_held", task_id, reason=str(exc))
                return dict(status="HELD", selected=None, reason=str(exc))
            quota_wait = self.store.one(
                "SELECT * FROM wait WHERE kind='quota' AND target=? AND active=1", task_id)
            if (observations is None and quota_wait and quota_wait["next_due"] is not None
                    and self.clock() < quota_wait["next_due"]):
                return dict(status=quota_wait["reason"], selected=None, next_due=quota_wait["next_due"])
            continuation = self.continuation_for(last["id"]) if last else None
            if last and (not continuation or continuation["state"] != "held"):
                return no_work
            if continuation and continuation["cause"] in ("context", "deadline", "early"):
                self.audit("manual_clear_required", task_id)
                return dict(status="HELD", selected=None, reason="verified_manual_clear_required")
            mode = self.worker_mode(task, current["body"], read_observations) if task["role"] == "worker" else "paired"
            if not mode or quota_fallback_only and mode != "single_worker_fallback":
                return no_work
            decision = route(current["body"], task["role"], read_observations(), self.clock())
            if decision["status"] != "SELECTED":
                if not quota_wait or (quota_wait["reason"], quota_wait["next_due"]) != (
                        decision["status"], decision["next_due"]):
                    self.add_wait(goal, "quota", task_id, decision["status"], decision["next_due"])
                    self.audit("route_held", task_id, trace=decision["trace"], next_due=decision["next_due"])
                return decision
            if task["role"] == "leader" and (last or self.worker_started(goal["id"])) and not self.adopt(task_id):
                self.audit("inbox_adoption_held", task_id)
                return no_work
            self.db.execute("UPDATE wait SET active=0 WHERE active=1 AND kind='quota' AND target=?", (task_id,))
            binding = next(row for row in current["body"]["roles"][task["role"]]["models"]
                           if row["alias"] == decision["selected"])
            intent = self.insert_dispatch(task, binding, current["policy_revision"], 1 if not last else last["epoch"]+1)
            resume = self.continuation(continuation["id"]) if continuation else None
            self.audit("launch_intent", intent["id"], role=task["role"], bot=task["assignee"],
                       model=intent["model"], previous=last["model"] if last else None, trace=decision["trace"],
                       task=task_id, host=binding["host_ref"], reason=continuation["cause"] if continuation else "initial",
                       resume_checkpoint=resume["checkpoint_id"] if resume else None,
                       preset=current["preset_id"], version=str(current["version"]), mode=mode)
        try:
            receipt = self.fx.start(intent, binding, resume=resume)
        except TimeoutError:
            receipt = None
        return self.settle_launch(intent["id"], receipt)

    def insert_dispatch(self, task, binding, revision, epoch):
        key = f"{task['id']}:{epoch}"
        self.db.execute("INSERT INTO dispatch(id,task_id,epoch,model,binding,policy_revision,worktree,state)"
                        " VALUES(?,?,?,?,?,?,?,'pending')",
                        (key, task["id"], epoch, binding["alias"], canonical(binding), revision, task["worktree"]))
        return self.dispatch(key)

    def settle_launch(self, dispatch_id, receipt):
        with self.store.transaction():
            record = self.dispatch(dispatch_id)
            need(record and record["state"] in ("pending", "unknown"), "Launch no longer pending")
            previous = self.store.one("SELECT id FROM dispatch WHERE task_id=? AND epoch=?",
                                      record["task_id"], record["epoch"]-1)
            previous_continuation = self.continuation_for(previous["id"]) if previous else None
            continuation = self.continuation(previous_continuation["id"]) if previous_continuation else None
            goal = self.goal()
            binding = record["binding"]
            expected = dict(dispatch=dispatch_id, task=record["task_id"], epoch=record["epoch"],
                            model=binding["provider_model_id"], provider=binding["provider_hint"],
                            effort=binding["effort"], account=binding["account_ref"], host=binding["host_ref"],
                            worktree=record["worktree"], policy_revision=record["policy_revision"])
            checkpoint = self.launch_detail(dispatch_id).get("resume_checkpoint")
            if checkpoint:
                expected["resume_checkpoint"] = checkpoint
            context = receipt.get("context") if isinstance(receipt, dict) else None
            try:
                self.session_policy(record["task_id"], record)
                valid_pin = True
            except Hold:
                valid_pin = False
            verified = (valid_pin and goal and goal["status"] not in TERMINAL and not goal["paused"] and not self.gate_wait()
                        and not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')")
                        and receipt and all(receipt.get(k) == v for k, v in expected.items()) and nonblank(context)
                        and not self.store.one("SELECT id FROM dispatch WHERE context=?", context)
                        and (not previous or continuation and continuation["state"] == "held"))
            if verified:
                self.own(record, context, receipt, "live", evidence=continuation["evidence"] if continuation else None)
                if continuation:
                    self.consume(continuation, dispatch_id, receipt)
            else:
                self.db.execute("UPDATE dispatch SET state='unknown' WHERE id=?", (dispatch_id,))
            self.audit("launch_claimed" if verified else "launch_held", dispatch_id, model=record["model"])
            return self.dispatch(dispatch_id)

    def own(self, record, context, receipt, state, *, evidence=None):
        now = self.clock()
        self.runtime_clocks[record["id"]] = (now, getattr(self.clock, "elapsed", None))
        self.db.execute("UPDATE dispatch SET context=?,acquired=?,clock_basis=?,state=?,receipt=? WHERE id=?",
                        (context, now, now, state, canonical(receipt), record["id"]))
        self.save_checkpoint(record["id"], {} if evidence is None else evidence, self.goal(active=True))

    def reconcile_launch(self, dispatch_id):
        return self.settle_launch(dispatch_id, self.fx.read_start(dispatch_id))

    def save_checkpoint(self, dispatch_id, evidence, goal):
        cursor = self.store.one("SELECT COALESCE(MAX(seq),0) AS last FROM inbox")["last"]
        count = self.store.one("SELECT COUNT(*) AS n FROM checkpoint WHERE dispatch_id=?", dispatch_id)["n"]
        key = f"{dispatch_id}:checkpoint:{count+1}"
        self.db.execute("INSERT INTO checkpoint VALUES(?,?,?,?,?,?,?)",
                        (key, dispatch_id, self.clock(), goal["phase"], canonical(evidence),
                         goal["item_version"], cursor))
        return key

    def checkpoint(self, dispatch_id, evidence):
        with self.store.transaction():
            goal = self.goal(active=True)
            record = self.dispatch(dispatch_id)
            need(record and record["state"] == "live", "Current execution required for checkpoint")
            self.db.execute("UPDATE dispatch SET clock_basis=max(clock_basis,?) WHERE id=?",
                            (self.clock(), dispatch_id))
            return self.save_checkpoint(dispatch_id, evidence, goal)

    def continuation(self, continuation_id):
        return decoded(self.store.one("SELECT c.*,k.evidence,k.phase,k.item_version,k.inbox_cursor"
                                      " FROM continuation c JOIN checkpoint k ON k.id=c.checkpoint_id WHERE c.id=?",
                                      continuation_id))

    def continuation_for(self, dispatch_id):
        return self.store.one("SELECT * FROM continuation WHERE dispatch_id=?", dispatch_id)

    def hold_context(self, dispatch_id, cause):
        need(cause in ("quota", "context", "deadline", "early", "abrupt", "safe-boundary"), "Invalid hold cause")
        with self.store.transaction():
            goal = self.goal(active=True)
            previous = self.continuation_for(dispatch_id)
            if previous:
                return previous["id"]
            record = self.dispatch(dispatch_id)
            need(record and record["state"] in ("live", "unknown", "suspended"), "No context to hold")
            last = self.store.one("SELECT id FROM checkpoint WHERE dispatch_id=? ORDER BY rowid DESC LIMIT 1",
                                  dispatch_id)
            if not last:
                # Acknowledges lack of a prior checkpoint or observed ownership.
                last = {"id": self.save_checkpoint(dispatch_id, {"prior_checkpoint": "unavailable"}, goal)}
            key = dispatch_id + ":continue"
            self.db.execute("INSERT INTO continuation VALUES(?,?,?,?,'held',NULL,NULL)",
                            (key, last["id"], dispatch_id, cause))
            self.db.execute("UPDATE dispatch SET state='fence_pending' WHERE id=?", (dispatch_id,))
            self.audit("continuation_held", dispatch_id, reason=cause, checkpoint=last["id"])
            return key

    def fence(self, dispatch_id):
        record = self.dispatch(dispatch_id)
        need(record and record["state"] in ("fence_pending", "fenced"), "Stage a checkpoint before fencing")
        if record["state"] == "fenced":
            return True
        stopped = self.fx.stop(dispatch_id)
        with self.store.transaction():
            if stopped:
                self.db.execute("UPDATE dispatch SET state='fenced' WHERE id=? AND state='fence_pending'", (dispatch_id,))
            self.audit("fence_verified" if stopped else "fence_pending", dispatch_id)
        return stopped

    def consume(self, continuation, dispatch_id, proof):
        chosen = self.db.execute("UPDATE continuation SET state='claimed',claimed_by=?,proof=?"
                                 " WHERE id=? AND state='held'",
                                 (dispatch_id, canonical(proof), continuation["id"])).rowcount
        need(chosen == 1, "Continuation already claimed")
        self.audit("continuation_claimed", continuation["id"], dispatch=dispatch_id)

    def claim_clear(self, continuation_id, proof):
        with self.store.transaction():
            goal = self.goal(active=True)
            cont = self.continuation(continuation_id)
            need(cont and cont["state"] == "held", "Continuation is unavailable")
            old = self.dispatch(cont["dispatch_id"])
            need(old["state"] == "fenced" and cont["cause"] in ("context", "deadline", "early"),
                 "Old context has not been fenced for manual clear")
            task = self.task(old["task_id"])
            need(task["active"] and self.last_dispatch(task["id"])["id"] == old["id"],
                 "Task was replaced")
            need(not goal["paused"] and not self.store.one("SELECT id FROM action WHERE state IN ('unknown','dispatching')"),
                 "Reconcile before claim")
            need(isinstance(proof, dict), "No fresh-context proof")
            context = proof.get("context")
            need(nonblank(context) and context != old["context"] and
                 not self.store.one("SELECT id FROM dispatch WHERE context=?", context)
                 and self.fx.verify_clear(continuation_id, proof), "No matching fresh-context proof")
            if task["role"] == "leader":
                need(self.adopt(task["id"]), "Inbox adoption still pending")
            current = self.session_policy(task["id"], old)
            if task["role"] == "worker":
                need(self.worker_mode(task, current["body"], self.fx.read_observations),
                     "Leader or single-worker routing is required before worker resumes")
            need(proof.get("policy_revision") == current["policy_revision"], "Fresh-context proof has wrong policy revision")
            pending_wait = self.gate_wait()
            if not pending_wait:
                decision = route(current["body"], task["role"], self.fx.read_observations(),
                                 self.clock(), preferred=old["model"])
                need(decision["status"] == "SELECTED", "Pinned policy or quota holds same-model continuation")
            new = self.insert_dispatch(task, old["binding"], current["policy_revision"], old["epoch"]+1)
            self.own(new, context, proof, "suspended" if pending_wait else "live", evidence=cont["evidence"])
            self.consume(cont, new["id"], proof)
            return self.dispatch(new["id"])

    def accept_result(self, dispatch_id, evidence):
        with self.store.transaction():
            record = self.dispatch(dispatch_id)
            goal = self.goal()
            accepted = bool(goal and goal["status"] not in TERMINAL and record and record["state"] == "live"
                            and self.task(record["task_id"])["active"])
            if accepted:
                try:
                    self.session_policy(record["task_id"], record)
                except Hold:
                    accepted = False
            if accepted:
                self.save_checkpoint(dispatch_id, evidence, goal)
            self.audit("result_accepted" if accepted else "stale_result", dispatch_id)
            return accepted

    def clock_due(self, record, wall):
        since = wall - record["acquired"]
        anchor = self.runtime_clocks.get(record["id"])
        elapsed = getattr(self.clock, "elapsed", None)
        if anchor and elapsed is not None and anchor[1] is not None and abs((elapsed - anchor[1]) - since) > 2:
            return True
        return wall < record["clock_basis"] or since >= 14400

    def context_due(self, dispatch_id, *, early=False):
        record = self.dispatch(dispatch_id)
        if not record or record["acquired"] is None or record["state"] not in ("live", "suspended"):
            return False
        wall = self.clock()
        if self.clock_due(record, wall):
            return True
        with self.store.transaction():
            self.db.execute("UPDATE dispatch SET clock_basis=? WHERE id=?", (wall, dispatch_id))
        return early

    def terminate(self, state, goal_id):
        self.db.execute("UPDATE goal SET status=?", (state,))
        self.db.execute("UPDATE wait SET active=0")
        self.db.execute("UPDATE continuation SET state='revoked' WHERE state='held'")
        self.db.execute("UPDATE approval SET state='revoked' WHERE state='approved'")
        self.audit(state.lower(), goal_id)

    def cancel(self, owner):
        self.require_owner(owner)
        with self.store.transaction():
            goal = self.goal(active=True)
            self.terminate("CANCELLED", goal["id"])
