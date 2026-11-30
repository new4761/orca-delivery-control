import copy
import unittest

from delivery_control.policy import defaults, bind_fixture, route, validate


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self.policy = bind_fixture(defaults())
        self.now = 1000

    def observation(self, row, status="ready", **extra):
        return dict(provider=row["provider_hint"], account=row["account_ref"], host=row["host_ref"],
                    model=row["provider_model_id"], status=status, observed=self.now-10,
                    expires=self.now+100, source="fixture", **extra)

    def test_P01_P02_order_and_each_fallback(self):
        for role, names in {
            "leader": ["Astra 6.2", "Sol 6.2", "Wonder 1.0", "Opus 5.5"],
            "worker": ["Terra 6.1", "Muse Spark 1.3", "Sonnet 5.5"],
        }.items():
            rows = self.policy["roles"][role]["models"]
            self.assertEqual([r["alias"] for r in rows], names)
            self.assertTrue(all(r["effort"] == "high" for r in rows))
            for idx, name in enumerate(names):
                with self.subTest(role=role, rank=idx):
                    seen = [self.observation(r, "exhausted" if i < idx else "ready")
                            for i, r in enumerate(rows)]
                    self.assertEqual(route(self.policy, role, seen, self.now)["selected"], name)

    def test_P03_shared_quota_is_scoped(self):
        astra, sol, wonder, _ = self.policy["roles"]["leader"]["models"]
        shared = self.observation(astra, "exhausted", bucket="fixture-codex")
        shared["model"] = None
        seen = [shared, self.observation(wonder)]
        self.assertEqual(route(self.policy, "leader", seen, self.now)["selected"], wonder["alias"])
        for field in ("account", "host", "provider", "bucket"):
            with self.subTest(field=field):
                foreign = dict(shared, **{field: "foreign"})
                self.assertEqual(route(self.policy, "leader", [foreign, *seen[1:]], self.now)["status"], "HELD")

    def test_P04_P05_specific_exhaustion_and_unknown(self):
        astra, sol, *_ = self.policy["roles"]["leader"]["models"]
        fallback = [self.observation(sol)]
        self.assertEqual(route(self.policy, "leader", fallback, self.now)["status"], "HELD")
        hit = self.observation(astra, "exhausted")
        self.assertEqual(route(self.policy, "leader", [hit, *fallback], self.now)["selected"], sol["alias"])
        hit["expires"] = self.now
        self.assertIsNone(route(self.policy, "leader", [hit, *fallback], self.now)["selected"])

    def test_P06_retry_after_and_P07_all_exhausted(self):
        rows = self.policy["roles"]["worker"]["models"]
        retry = self.now + 1800
        seen = [self.observation(rows[0], "cooldown", retry_at=retry), self.observation(rows[1])]
        self.assertEqual(route(self.policy, "worker", seen, self.now)["next_due"], retry)
        seen = [self.observation(r, "exhausted", retry_at=retry+i) for i, r in enumerate(rows)]
        decision = route(self.policy, "worker", seen, self.now)
        self.assertEqual(decision["status"], "WAIT_ALL_UNAVAILABLE")
        self.assertEqual(decision["next_due"], retry)

    def test_P08_no_work_does_not_consume_observations(self):
        self.assertEqual(route(self.policy, "leader", None, self.now, runnable=False)["status"], "NO_WORK")

    def test_U03_invalid_rows_and_unverified_mapping(self):
        validate(defaults())
        with self.assertRaises(ValueError):
            validate(defaults(), require_mappings=True)
        draft = copy.deepcopy(self.policy)
        draft["roles"]["leader"]["models"][1]["alias"] = "Astra 6.2"
        with self.assertRaises(ValueError):
            validate(draft)
        draft = copy.deepcopy(self.policy)
        draft["routing"]["auto_spend_credits"] = True
        with self.assertRaises(ValueError):
            validate(draft)

    def test_muse_quota_policy_requires_both_supported_actions(self):
        routing = self.policy["routing"]
        routing["muse_quota"] = {"five_hour": "failover", "weekly": "wait"}
        validate(self.policy)
        for invalid in (None, [], {"five_hour": "wait"}, {"five_hour": "failover", "weekly": "launch"}):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "Muse quota"):
                routing["muse_quota"] = invalid
                validate(self.policy)

    def test_malformed_or_conflicting_support_cannot_select(self):
        row, *_ = self.policy["roles"]["leader"]["models"]
        ready = self.observation(row)
        exhausted = self.observation(row, "exhausted")
        self.assertEqual(route(self.policy, "leader", [ready, exhausted], self.now)["status"], "HELD")
        invalid = dict(ready, expires=float("inf"))
        self.assertEqual(route(self.policy, "leader", [invalid], self.now)["status"], "HELD")
