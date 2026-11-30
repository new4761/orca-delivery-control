"""Read subscription usage from the native Claude Code CLI."""

import json
import os
import re
import subprocess


WINDOWS = {"Current session": "five_hour", "Current week (all models)": "weekly"}
USAGE_ROW = re.compile(r"\s*([0-9]{1,3}(?:\.[0-9]+)?)% used(?: · resets ([^\r\n]+))?\s*")
SUBSCRIPTION_OVERRIDES = (
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
)


def usage_windows(payload):
    if (not isinstance(payload, dict) or payload.get("type") != "result"
            or payload.get("subtype") != "success" or payload.get("is_error") is not False
            or type(payload.get("num_turns")) is not int or payload["num_turns"] != 0
            or payload.get("total_cost_usd") != 0 or not isinstance(payload.get("result"), str)):
        return {}

    windows = {}
    seen = set()
    for line in payload["result"].splitlines():
        heading, _, value = line.strip().partition(":")
        window = WINDOWS.get(heading)
        if window is None:
            continue
        if window in seen:
            return {}
        seen.add(window)
        match = USAGE_ROW.fullmatch(value)
        if match is None:
            continue
        used = float(match[1])
        if used > 100:
            continue
        windows[window] = {"used_percent": used}
        if match[2]:
            windows[window]["reset_label"] = match[2].strip()
    return windows


def observe(cwd):
    env = {key: value for key, value in os.environ.items() if key not in SUBSCRIPTION_OVERRIDES}
    env.update(CLAUDE_CODE_SKIP_PROMPT_HISTORY="1", DISABLE_AUTOUPDATER="1")
    command = ["claude", "--print", "--output-format", "json", "--setting-sources", "user",
               "--strict-mcp-config", "--settings", '{"disableAllHooks":true,"disableDeepLinkRegistration":true}',
               "--tools", "", "--no-session-persistence", "/usage"]
    try:
        launcher = subprocess.run(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=15, check=True)
        windows = usage_windows(json.loads(launcher.stdout))
    except (OSError, ValueError, subprocess.SubprocessError):
        return {"status": "hold", "source": "claude_cli", "reason": "quota_read_unavailable"}
    if not windows:
        return {"status": "hold", "source": "claude_cli", "reason": "unknown_quota"}
    return {"status": "observed", "source": "claude_cli", "windows": windows}
