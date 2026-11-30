"""Policy validation and side-effect-free routing."""
import copy
import hashlib
import json
import math
from pathlib import Path

ROLES = ("leader", "worker")
SKIP = {"exhausted", "outage", "unsupported", "fallback_eligible_cooldown"}
SIGNALS = SKIP | {"ready", "cooldown", "auth_failure", "unknown", "stale"}
BASELINE = json.loads(Path(__file__).with_name("default-policy.json").read_text())
MUSE_QUOTA_DEFAULTS = {"five_hour": "wait", "weekly": "failover"}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def defaults():
    return copy.deepcopy(BASELINE)


def finite(value):
    if type(value) is int:
        return abs(value) < 2**53
    return type(value) is float and math.isfinite(value) and abs(value) < 2**53


def mark_error(condition, reason):
    if condition:
        raise ValueError(reason)


def validate(policy, *, require_mappings=False):
    mark_error(not isinstance(policy, dict) or set(policy) != set(BASELINE),
               "Policy fields must match schema 1")
    for key in ("schema_version", "mode", "live_activation_approved", "context", "polling", "safety"):
        mark_error(canonical(policy[key]) != canonical(BASELINE[key]), f"{key} must match the offline baseline")
    mark_error(type(policy["revision"]) is not int or policy["revision"] < 1, "Invalid policy revision")
    mark_error(not isinstance(policy["description"], str), "Invalid policy description")
    routing = policy["routing"]
    required_routing = set(BASELINE["routing"]) - {"single_worker_fallback"}
    allowed_routing = set(BASELINE["routing"]) | {"muse_quota"}
    mark_error(not isinstance(routing, dict) or not required_routing <= set(routing) <= allowed_routing,
               "Routing fields must match schema 1")
    for key, expected in BASELINE["routing"].items():
        if key in ("fallback_enabled", "single_worker_fallback"):
            mark_error(type(routing.get(key, expected)) is not bool, f"Invalid {key} flag")
        else:
            mark_error(canonical(routing[key]) != canonical(expected), f"Unsupported routing option: {key}")
    muse_quota = routing.get("muse_quota", MUSE_QUOTA_DEFAULTS)
    mark_error(not isinstance(muse_quota, dict) or muse_quota.keys() != MUSE_QUOTA_DEFAULTS.keys()
               or any(action not in ("wait", "failover") for action in muse_quota.values()),
               "Muse quota requires wait or failover for both the five-hour and weekly windows")
    roles = policy["roles"]
    mark_error(not isinstance(roles, dict) or set(roles) != set(ROLES), "Invalid role list")
    for role in ROLES:
        section = roles[role]
        mark_error(not isinstance(section, dict) or set(section) != {"models", "max_active_per_goal"},
                   f"{role}: invalid role fields")
        mark_error(type(section["max_active_per_goal"]) is not int or section["max_active_per_goal"] != 1,
                   f"{role}: concurrency must be one")
        rows = section["models"]
        allowed = {r["alias"]: r for r in BASELINE["roles"][role]["models"]}
        mark_error(not isinstance(rows, list) or len(rows) != len(allowed), f"{role}: wrong model count")
        seen, bindings = set(), set()
        for rank, row in enumerate(rows, 1):
            mark_error(not isinstance(row, dict) or set(row) != set(next(iter(allowed.values()))),
                       f"{role}: invalid model fields")
            alias = row["alias"]
            mark_error(not isinstance(alias, str) or alias not in allowed or alias in seen,
                       f"{role}: invalid or duplicate model")
            seen.add(alias)
            mark_error(type(row["rank"]) is not int or row["rank"] != rank, f"{alias}: invalid rank")
            mark_error(row["effort"] != "high" or row["provider_hint"] != allowed[alias]["provider_hint"],
                       f"{alias}: provider and High effort are fixed")
            mark_error(type(row["enabled"]) is not bool or type(row["mapping_verified"]) is not bool,
                       f"{alias}: invalid flags")
            scope = [row[k] for k in ("provider_model_id", "account_ref", "host_ref")]
            mark_error(any(v is not None and (not isinstance(v, str) or not v.strip()) for v in scope),
                       f"{alias}: malformed mapping")
            buckets = row["quota_bucket_ids"]
            mark_error(not isinstance(buckets, list) or any(not isinstance(v, str) or not v.strip() for v in buckets)
                       or len(buckets) != len(set(buckets)), f"{alias}: invalid quota buckets")
            if row["mapping_verified"]:
                mark_error(not all(scope) or not buckets, f"{alias}: mapping lacks scope")
                binding = (row["provider_hint"], *scope)
                mark_error(binding in bindings, f"{alias}: duplicate model binding")
                bindings.add(binding)
            mark_error(require_mappings and row["enabled"] and not row["mapping_verified"],
                       f"{alias}: mapping is unverified")
    return policy


def bind_fixture(policy):
    policy = copy.deepcopy(validate(policy))
    for role in ROLES:
        for row in policy["roles"][role]["models"]:
            provider = row["provider_hint"]
            row.update(mapping_verified=True, provider_model_id="fixture-" + row["alias"].lower().replace(" ", "-"),
                       account_ref="fixture-account", host_ref="fixture-host",
                       quota_bucket_ids=["fixture-" + provider])
    return validate(policy, require_mappings=True)


def baseline_observation(row, now, status="ready", **details):
    return dict(provider=row["provider_hint"], account=row["account_ref"], host=row["host_ref"],
                model=row["provider_model_id"], observed=now, expires=now+300,
                status=status, source="fixture", **details)


def valid_observation(observation, now):
    return (isinstance(observation, dict) and isinstance(observation.get("status"), str)
            and observation["status"] in SIGNALS and isinstance(observation.get("source"), str)
            and bool(observation["source"].strip())
            and all(isinstance(observation.get(key), str) and observation[key].strip()
                    for key in ("provider", "account", "host"))
            and all(observation.get(key) is None or isinstance(observation[key], str) and observation[key].strip()
                    for key in ("model", "bucket"))
            and bool(observation.get("model") or observation.get("bucket"))
            and finite(observation.get("observed")) and finite(observation.get("expires"))
            and observation["observed"] <= now < observation["expires"]
            and (observation.get("retry_at") is None or finite(observation["retry_at"])))


def signal_for(row, observations):
    matches = [o for o in observations if
               (o["provider"], o["account"], o["host"]) ==
               (row["provider_hint"], row["account_ref"], row["host_ref"])
               and o.get("model") in (None, row["provider_model_id"])
               and (o.get("bucket") is None or o["bucket"] in row["quota_bucket_ids"])]
    # The most recent observation wins within each exact model/bucket scope.
    scopes = {}
    for o in matches:
        key = (o.get("model"), o.get("bucket"))
        scopes.setdefault(key, []).append(o)
    latest = [o for group in scopes.values() for o in group if o["observed"] == max(g["observed"] for g in group)]
    ambiguous = any(len({o["status"] for o in group if o["observed"] == max(g["observed"] for g in group)}) > 1
                    for group in scopes.values())
    if ambiguous or not latest:
        return "unknown", None
    holds = [o for o in latest if o["status"] not in SKIP | {"ready"}]
    candidates = holds or [o for o in latest if o["status"] in SKIP] or latest
    reason = candidates[0]["status"]
    deadlines = [o["retry_at"] for o in candidates if o.get("retry_at") is not None]
    return reason, max(deadlines) if deadlines else None


def routing_observations(observations, now):
    # An expired newer observation must still shadow older readiness in the same scope.
    valid = []
    for item in observations:
        if valid_observation(item, now):
            valid.append(item)
        elif isinstance(item, dict) and finite(item.get("expires")) and item["expires"] <= now:
            stale = dict(item, status="stale", expires=now+1, retry_at=None)
            if valid_observation(stale, now):
                valid.append(stale)
    return valid


def route(policy, role, observations, now, *, runnable=True, preferred=None):
    trace = []

    def result(status, selected=None, next_due=None):
        return dict(status=status, selected=selected, trace=trace, next_due=next_due)

    if not runnable:
        return result("NO_WORK")
    validate(policy)
    if role not in ROLES or not finite(now):
        raise ValueError("Invalid role or clock")
    rows = policy["roles"][role]["models"]
    if preferred:
        rows = [r for r in rows if r["alias"] == preferred]
    valid = routing_observations(observations, now)
    rechecks = []
    for row in rows:
        alias = row["alias"]
        if not row["enabled"]:
            trace.append(dict(alias=alias, signal="disabled"))
            continue
        if not row["mapping_verified"]:
            trace.append(dict(alias=alias, signal="mapping_unverified"))
            return result("HELD")
        signal, due = signal_for(row, valid)
        trace.append(dict(alias=alias, signal=signal))
        if signal == "ready":
            return result("SELECTED", alias)
        if signal not in SKIP or not policy["routing"]["fallback_enabled"]:
            return result("HELD", next_due=due if due is not None and due > now else None)
        if due is not None and due > now:
            rechecks.append(due)
    return result("WAIT_ALL_UNAVAILABLE", next_due=min(rechecks) if rechecks else None)
