"""Read-only native discovery. Emit allowlisted catalog and allowance metadata only."""
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import sqlite3
import subprocess
import tempfile
import time

from . import __version__, claude, live, muse
from .stdio import connect
from .store import Hold


POLICY = {"five_hour": "limited", "weekly": "limited"}
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}")
READ_ERRORS = (ValueError, KeyError, TypeError, AttributeError, OSError, Hold, subprocess.SubprocessError, sqlite3.Error)


def model_row(model, efforts):
    if isinstance(model, str) and IDENTIFIER.fullmatch(model):
        return {"id": model, "efforts": [e for e in efforts if isinstance(e, str) and IDENTIFIER.fullmatch(e)]}


def pi_models(cwd, env):
    # Pi exposes provider-qualified model IDs offline. Its table has no per-model effort list.
    output = subprocess.run(["pi", "--offline", "--no-extensions", "--no-skills", "--list-models"],
                            cwd=cwd, env=env, capture_output=True, text=True, check=True, timeout=5)
    rows = [line.split() for line in output.stdout.splitlines()]
    if not rows or rows[0] != ["provider", "model", "context", "max-out", "thinking", "images"]:
        return []
    return [model_row(row[0] + "/" + row[1], []) for row in rows[1:] if len(row) == 6]


def antigravity_models(env):
    # Read Orca's cached native model catalog for Antigravity (read-only).
    db_path = os.path.expanduser("~/Library/Application Support/orca/agent-model-catalog.db")
    if not os.path.isfile(db_path):
        return []
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2)
    try:
        row = conn.execute("SELECT value FROM rows WHERE key LIKE 'antigravity%' ORDER BY seq DESC LIMIT 1").fetchone()
    finally:
        conn.close()
    if not row or not isinstance(row[0], str) or not row[0].startswith("z1:"):
        return []
    raw = base64.b64decode(row[0].split("z1:", 1)[1])
    out = subprocess.run(["zstd", "-dc"], input=raw, env=env, capture_output=True, check=True, timeout=5)
    payload = json.loads(out.stdout.decode("utf-8"))
    models = (payload.get("live") or payload.get("discovered") or {}).get("models") or []
    return [
        model_row(m.get("id"), [e.get("value") for e in (m.get("efforts") or []) if isinstance(e, dict)])
        for m in models if isinstance(m, dict)
    ]


def read_provider(agent, cwd):
    env = live.subscription_env()
    result = {"agent": agent, "auth": "Unverified", "models": [], "windows": {}, "status": "unknown",
              "observedAt": None}
    try:
        if agent == "muse":
            result.update(source="Muse Code · usage", group="local/muse/system/subscription")
            allowance = muse.read_allowance(cwd, env)
            body = allowance.get("allowance") or {}
            if body.get("source") == "mint" and body.get("tier"):
                result.update(auth="Native subscription", observedAt=body.get("asOfMs"))
                result.update(live.muse_cli_quota(allowance, POLICY, time.time()))
            catalog = muse.subscription_catalog(cwd, env)
            result["models"] = [model_row(r.get("modelId"), r.get("variants") or []) for r in catalog]
        elif agent == "codex":
            result.update(source="Codex app-server · account/rateLimits/read", group="local/codex/default/base",
                          watchedModel=live.MODELS["codex"], watchedEffort=live.CODEX_EFFORT)
            with connect(["codex", "app-server", "--stdio", *live.CODEX_ROUTE], cwd, env, 12) as rpc:
                rpc.call("initialize", {"clientInfo": {"name": "delivery_control", "version": __version__}})
                rpc.notify("initialized")
                account = rpc.call("account/read", {"refreshToken": False}).get("account") or {}
                if account.get("type") != "chatgpt":
                    result["status"] = "auth_required" if not account else "unknown"
                    return result
                result["auth"] = "Native subscription"
                decision = live.codex_quota(rpc.call("account/rateLimits/read"), POLICY, time.time())
                result.update(decision, observedAt=int(time.time() * 1000))
                cursor = None
                seen = set()
                while True:
                    page = rpc.call("model/list", {"limit": 100, "includeHidden": False,
                                                   **({"cursor": cursor} if cursor else {})})
                    for r in page["data"]:
                        if r.get("hidden") is False:
                            result["models"].append(model_row(r.get("model"), [
                                e.get("reasoningEffort") for e in r.get("supportedReasoningEfforts", [])]))
                    cursor = page.get("nextCursor")
                    if not cursor or cursor in seen:
                        break
                    seen.add(cursor)
        elif agent == "claude":
            result.update(source="Claude Code · /usage", group="Claude CLI · all-model windows")
            report = claude.observe(cwd)
            result.update(windows=report.get("windows", {}), reason=report.get("reason"),
                          observedAt=int(time.time() * 1000) if report.get("windows") else None)
            # Display the windows; this reader cannot certify per-model included capacity.
            if any(w["used_percent"] >= 100 for w in result["windows"].values()):
                result["status"] = "limited"
            elif all(isinstance(result["windows"].get(key, {}).get("used_percent"), (int, float))
                     for key in POLICY):
                result["status"] = "ready"
        else:
            result.update(status="unsupported", reason="no_native_quota_reader")
            if agent == "pi":
                result["models"] = pi_models(cwd, env)
            elif agent == "antigravity":
                result["models"] = antigravity_models(env)
    except READ_ERRORS:
        result["reason"] = "native_read_incomplete"
    result["models"] = [r for r in result["models"] if r]
    return result


if __name__ == "__main__":
    import sys
    agents = list(dict.fromkeys(a for a in sys.argv[1:] if IDENTIFIER.fullmatch(a)))
    with tempfile.TemporaryDirectory() as cwd, ThreadPoolExecutor(max_workers=3) as pool:
        print(json.dumps(list(pool.map(lambda agent: read_provider(agent, cwd), agents)), allow_nan=False))
