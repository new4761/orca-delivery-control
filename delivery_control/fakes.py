"""Safe in-memory adapters. They cannot launch a process or make a network request."""
from collections import Counter

from .policy import ROLES, baseline_observation, digest


class ManualClock:
    def __init__(self, initial=1_800_000_000):
        self.wall = initial
        self.elapsed = 0

    def __call__(self):
        return self.wall

    def advance(self, seconds):
        self.wall += seconds
        self.elapsed += abs(seconds)


class FixtureAdapters:
    def __init__(self):
        self.owner = object()
        self.counts = Counter()
        self.observations = {}
        self.rows = {}
        self.starts = {}
        self.stops = set()
        self.actions = {}
        self.running = {}
        self.clears = {}
        self.adoptions = []
        self.wrong_effort = self.lose_start = self.lose_action = self.poll_timeout = False
        self.inbox_ready = self.stop_confirmed = self.reconcile_known = True
        self.item_version = 1
        self.item_state = "planned"
        self.on_start = None

    def mark_ready(self, policy, now):
        for role in ROLES:
            for row in policy["roles"][role]["models"]:
                self.rows[row["alias"]] = row
                self.update_alias(row["alias"], now, "ready")

    def update_alias(self, alias, now, status, **details):
        self.observations[alias] = baseline_observation(self.rows[alias], now, status, **details)

    def read_observations(self):
        self.counts["quota_read"] += 1
        return list(self.observations.values())

    def poll(self):
        self.counts["poll"] += 1
        if self.poll_timeout:
            raise TimeoutError("Fixture observation timed out")
        return self.read_observations()

    def adopt(self, tasks, messages):
        self.counts["adopt"] += 1
        if not self.inbox_ready:
            return False
        self.adoptions.append({"tasks": tasks, "messages": messages})
        return True

    def start(self, intent, binding, *, resume=None):
        self.counts["start"] += 1
        receipt = {
            "dispatch": intent["id"], "task": intent["task_id"], "epoch": intent["epoch"],
            "policy_revision": intent["policy_revision"],
            "model": binding["provider_model_id"], "provider": binding["provider_hint"],
            "effort": "medium" if self.wrong_effort else binding["effort"],
            "account": binding["account_ref"], "host": binding["host_ref"],
            "worktree": intent["worktree"], "context": "context:" + intent["id"],
        }
        if resume:
            receipt["resume_checkpoint"] = resume["checkpoint_id"]
        self.starts[intent["id"]] = receipt
        if self.on_start:
            self.on_start(intent)
        if self.lose_start:
            raise TimeoutError("Fixture start accepted, response lost")
        return receipt

    def read_start(self, dispatch_id):
        self.counts["start_read"] += 1
        return self.starts.get(dispatch_id)

    def owns_context(self, dispatch):
        receipt = dispatch["receipt"]
        return bool(receipt and (self.starts.get(dispatch["id"]) == receipt
                                 or any(proof == receipt for proof in self.clears.values())))

    def stop(self, dispatch_id):
        self.counts["stop"] += 1
        if self.stop_confirmed:
            self.stops.add(dispatch_id)
        return dispatch_id in self.stops

    def clear_proof(self, old, continuation, fresh_context):
        proof = {
            "old_dispatch": old["id"], "old_context": old["context"], "context": fresh_context,
            "policy_revision": old["policy_revision"],
            "worktree": old["worktree"], "boundary": "clear:" + continuation,
            "turn": "turn:" + fresh_context, "host": old["binding"]["host_ref"],
            "account": old["binding"]["account_ref"], "model": old["binding"]["provider_model_id"],
            "effort": old["binding"]["effort"],
        }
        self.clears[continuation] = proof
        return dict(proof)

    def verify_clear(self, continuation, proof):
        return self.clears.get(continuation) == proof

    def mutate(self, action, auto_deploy=None):
        kind = action["kind"]
        self.counts[kind] += 1
        receipt = {"operation": action["id"], "target": action["target"], "hash": action["hash"],
                   "applied": True, "revision": "fixture:" + digest(action["id"])[:16]}
        self.actions[action["id"]] = receipt
        if kind == "deploy":
            self.running[action["target"]] = {"revision": receipt["revision"],
                                              "artifact": action["arguments"]["artifact"], "complete": True}
        if auto_deploy:
            deployment = dict(receipt, operation=auto_deploy["id"], hash=auto_deploy["hash"])
            self.actions[auto_deploy["id"]] = deployment
            self.running[auto_deploy["arguments"]["environment"]] = {
                "revision": receipt["revision"], "artifact": receipt["revision"], "complete": True}
        if self.lose_action:
            raise TimeoutError("Fixture mutation accepted, response lost")
        return receipt

    def read_action(self, action_id):
        self.counts["reconcile"] += 1
        return self.actions.get(action_id) if self.reconcile_known else None

    def read_release(self, environment):
        self.counts["release_read"] += 1
        return self.running.get(environment) if self.reconcile_known else None

    def item_cas(self, expected_version, state):
        self.counts["item_cas"] += 1
        if self.item_version != expected_version:
            return False, self.item_version
        self.item_version += 1
        self.item_state = state
        return True, self.item_version
