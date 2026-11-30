"""Native Muse CLI allowance and isolated MSP turns."""

import json
from pathlib import Path
import secrets
import subprocess
import time
from uuid import UUID

from . import __version__
from .stdio import connect
from .store import Hold


def command_id():
    # MSP idempotency keys must be UUIDv7. Python 3.9 has no UUIDv7 generator.
    raw = bytearray(secrets.token_bytes(16))
    raw[:6] = (time.time_ns() // 1_000_000).to_bytes(6, "big")
    raw[6] = raw[6] & 0x0f | 0x70
    raw[8] = raw[8] & 0x3f | 0x80
    return str(UUID(bytes=bytes(raw)))


def launcher_env(env):
    env = dict(env, MUSE_NO_AUTO_UPDATE="1")
    env.pop("MUSE_LAUNCHER_INSTALL", None)
    return env


def read_allowance(cwd, env):
    result = subprocess.run(["muse", "usage", "--json"], cwd=cwd, env=launcher_env(env),
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=12, check=True)
    return json.loads(result.stdout)


def subscription_catalog(cwd, env):
    command = ["muse", "serve", "--provider", "meta", "--preset", "empty", "--no-session-log"]
    with connect(command, cwd, launcher_env(env), 12, jsonrpc=True) as rpc:
        rpc.call("initialize", {"clientInfo": {"name": "delivery_control", "version": __version__}})
        rpc.notify("initialized")
        catalog = rpc.call("model/list", {})
    if catalog.get("source") != "providerCatalog" or catalog.get("providerId") != "meta":
        return []
    return [row for row in catalog.get("models", []) if row.get("providerId") == "meta"
            and row.get("profileId") == catalog.get("profileId")]


def supports_subscription_profile(cwd, env, model, effort):
    return any(row.get("modelId") == model and effort in (row.get("variants") or [])
               for row in subscription_catalog(cwd, env))


def run_turn(cwd, prompt, model, env, valid_text, *, provider="meta"):
    command = ["muse", "serve", "--provider", provider, "--preset", "empty", "--no-session-log",
               "--disable-write", "--disable-shell", "--disable-request-user-input",
               "--sandbox-network", "restricted", "-c", "run.reminder_roster=[]",
               "-c", "context.foreign_personal_rules=false", "-c", "context.foreign_personal_skills=false",
               "-c", 'tools.web_search.mode="off"', "-c", "tools.web_fetch.enabled=false"]
    with connect(command, cwd, launcher_env(env), 90, jsonrpc=True) as rpc:
        rpc.call("initialize", {"clientInfo": {"name": "delivery_control", "version": __version__}})
        rpc.notify("initialized")
        session = rpc.call("session/start", {"commandId": command_id(), "modelId": model,
                           "workspaceRoot": str(Path(cwd).resolve()), "approvalMode": "denyUnmatched",
                           "config": {"developerPrompt": "", "mcpServers": {}}})["session"]
        session_id = session["sessionId"]
        if session.get("path") != "" or session.get("activeTurnId") is not None:
            raise Hold("Muse did not open a fresh ephemeral session")
        submission = command_id()
        ack = rpc.call("turn/start", {"commandId": submission, "sessionId": session_id,
                       "input": [{"type": "text", "text": prompt}], "reasoningEffort": "high"})
        if ack.get("commandId") != submission or ack.get("disposition") != "started" or not ack.get("turnId"):
            raise Hold("Muse did not acknowledge a fresh turn")
        turn_id = ack["turnId"]
        answer = None
        for _ in range(10000):
            message = rpc.next_notification()
            params = message.get("params") or {}
            if "id" in message or params.get("sessionId") != session_id:
                continue
            if message.get("method") == "item/completed":
                item = params["item"]
                if (item.get("kind") == "agentMessage" and item.get("turnId") == turn_id
                        and item.get("messagePhase") != "commentary"):
                    answer = item.get("text")
            if message.get("method") == "turn/completed" and params.get("turnId") == turn_id:
                if params.get("terminal") == "completed" and valid_text(answer):
                    return {"status": "completed", "text": answer}
                if params.get("terminal") == "failed":
                    error = params.get("error") or {}
                    quota = error.get("quota")
                    if isinstance(quota, dict):
                        result = {"status": "quota_denied"}
                        reset = quota.get("resetsAtMs")
                        if type(reset) is int and reset / 1000 > time.time():
                            result["retry_at"] = (reset + 999) // 1000
                        try:
                            result["usage"] = rpc.call("usage/read").get("usage")
                        except (OSError, Hold, ValueError, TimeoutError):
                            pass  # The typed terminal result survives a failed usage read.
                        return result
                    if error.get("kind") == "contextOverflow":
                        return {"status": "context_exhausted"}
                break
        return {"status": "unverified"}
