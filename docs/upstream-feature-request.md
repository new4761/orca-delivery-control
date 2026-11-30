# Upstream feature request — Orca plugin/CLI launch parity

Context: Delivery Control (plugin 0.8.0) routes work across native agents via
Orca. Verified against Orca 1.4.282 on 2026-11-30. Each item names the exact
missing API; workarounds in use are noted and none silently substitute settings.

1. **Host API launch parity.** Worker `agent.launch` accepts only
   `{workspaceId, agent, prompt}`. Request: `model`, `effort`, `surface`
   (chat|terminal) parameters matching `orca agent launch`, plus a typed
   receipt reporting the effective model/effort/surface and any fallback
   reason (CLI already reports `receipt.preferred` vs `receipt.mode`).
   Workaround: worker shells to the CLI.

2. **Per-launch account/provider selection.** `orca account select` is global.
   Request: `--account <id>` on `agent launch` / `worktree create`, so a route
   can pin the account Orca launches under. Currently Orca picks the account
   and the plugin can only display that fact.

3. **Per-launch Fast mode and permission mode.** Both are per-agent settings
   today. Request: launch-time overrides reported back in the receipt.

4. **Per-agent model/effort catalog API.** When harnesses use native auth,
   `orca account list` reports no managed accounts and no models. Request:
   `orca agent models --agent <id> --json` (or equivalent) listing models and
   supported efforts/Fast per installed agent, so UIs need no hardcoded catalog.

5. **Muse transcript reads.** `orca agent read <muse session>` returns
   `agent_no_transcript`. Request: transcript support for muse terminals, or a
   documented `lastAssistantMessage` guarantee on `agent list`.

6. **Typed quota-exhaustion event.** Failover triggers today require scraping
   terminal text ("You've hit your usage limit"). Request: an
   `agent.status.changed` payload (or hook) with a typed
   `reason: quota_exhausted | rate_limited` plus reset time, per agent/session.

7. **Non-interactive trust handling for terminal launches.** A Codex terminal
   launch can block on a hooks-trust prompt with no API signal. Request: launch
   receipt/hook surfacing "action required" state so controllers can hold
   instead of appearing hung.
