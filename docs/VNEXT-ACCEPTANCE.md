# Delivery Control native routing verification

The visual editor uses Orca Components and the packaged worker. The worker stores each session's preset revision separately. The package requires Orca 1.4.281 or later.

## Regression checks

- The Orca component test edits a stage, adds and reorders fallbacks, and pins different revisions to independent sessions.
- The worker suite covers revisions, archive and reassignment, per-stage failure policies, old and ambiguous successor handling, restart recovery, and migration. An opt-in check reads actual Orca session and profile identities, then uses isolated storage for the test assignments.
- Migration copies legacy presets into inactive drafts and preserves the original storage keys. The optional backup test exercises the same code against a private legacy export.
- Real native transfer requires the operator to use Orca's terminal action and confirm context delivery and exclusive ownership. The plugin has no native launch or context-receipt authority. Live provider failures, real handoff, and paired-host transfers are outside the automated coverage.

## Reproduce

```sh
rtk proxy python3 -B ui/build.py --package .artifacts/delivery-control
rtk proxy orca plugin validate .artifacts/delivery-control --json
rtk proxy orca plugin check .artifacts/delivery-control --json
rtk proxy orca plugin test . --json
rtk proxy env DELIVERY_LIVE_READ=1 node --test tests/vnext.mjs
rtk proxy python3 -B -m unittest discover -s tests
```

Use a fresh destination for packaging. To exercise legacy migration against a private backup, add `DELIVERY_LEGACY_BACKUP` to the worker test environment and point it at the backup.

## Version-matched capabilities and upstream request

The installed references came from `orca skills get orca-plugin-authoring --reference references/host-api.md` and `references/events.md`. Read-only `orca agent list --environment local --json`, `orca agent installed --environment local --json`, `orca agent show` and `orca agent hooks status --json` were checked. Orca documents a transcript-derived terminal UI action and publishes a different host launch API that accepts a workspace, agent and prompt. [Orca terminal handoff](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/agents/codex.mdx), [Orca plugin host API](https://github.com/stablyai/orca/blob/main/docs/reference/plugin-host-api.md)

Expose the same native context handoff as the terminal UI through a public plugin and CLI capability. Accept execution host, workspace, source Orca session ID, target installed profile, supported model and effort, and a caller-provided idempotency key. Check and fence source ownership, including live supervised tasks, while preserving its history and permission mode. A recoverable receipt should report the exact successor Orca ID, effective profile, model and effort, source quiescence and whether the bounded context was delivered. A status read by operation key should support recovery after restart without launching a second successor. Expose a correlated terminal provider event with turn ID, finality after native retries, normalized reason and authoritative retry time when available. [Claude StopFailure](https://code.claude.com/docs/en/hooks#stopfailure), [Codex App Server turn events](https://learn.chatgpt.com/docs/app-server)
