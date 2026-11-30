# Delivery Control 0.9.1

Delivery Control now runs the existing Python Bot supervisor as its only production worker controller. Preset revisions, native authentication, checkpoints and exclusive execution ownership are preserved.

* Providers discovers installed ADEs through Orca. Compact cards show subscription windows. Provider health and supervised stage eligibility are evaluated separately. Unsupported quota readers are labeled.
* Presets supports dedicated instructions and any number of sequential stages. Edit a stage to reorder or remove it. Model and effort choices come from native readers.
* Workers lets you search local Bots and work items. It shows the verified execution owner, assigned preset, next eligible stage and protection status. Its timeline reads persisted SQLite transitions.
* Native stop and retry intents have durable operation identities. A restart checks the recorded request and native dispatch. An ambiguous stop stays pending until fencing and release can be verified.

## Verification

Tested in the embedded sidebar of Orca 1.4.284 on macOS. A standard installation returned the matching worker and panel fingerprint. A separate resident test held an unverified enrollment with its panel closed, retained the hold through a restart and created zero dispatches. Registry coverage included 100 stages and immutable revisions. Eight Node and 53 selected Python checks passed for the candidate.

Earlier native trials demonstrated pre-start fallback after genuine quota exhaustion and an assisted same-task transfer with source fencing and checkpoint adoption. Unattended transfer after a genuine failure remains unverified. Orca requires the owning Bot coordinator for native stop and retry. Failback was not tested.

## Installation

Install the tagged release with Orca.

```sh
orca plugin install new4761/orca-delivery-control@v0.9.1 --json
```

For a local-folder installation unzip the plugin asset, then pass the folder containing `orca-plugin.json` to `orca plugin install`. Orca shows the requested access before enabling the trusted worker. A development load with the same plugin key can take precedence over an installed copy. Use `orca plugin list --json` to verify the effective version and installation type.
