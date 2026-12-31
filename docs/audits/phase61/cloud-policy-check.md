# Can a cloud-managed Codex policy be seen before a sandbox grant?

Phase 61, decision D-09, checked on 2026-12-31 on macOS. Following D-15, nothing was signed in: `CODEX_HOME`
was a new empty folder, never the operator's.

## Codex version

`codex-cli 0.180.0`

## Commands run

Placeholders stand for local folders.

1. `codex --version`. It also warned that PATH aliases could not be created (operation not permitted).
2. `CODEX_HOME=<new empty folder> codex app-server generate-json-schema --experimental --out <scratch folder>`
3. The host's own settings read, called from a scratch script with `CODEX_HOME=<new empty folder>` and no API key
   variable. It starts `codex app-server --config features.network_proxy.enabled=true` and sends, in order:
   `initialize` (`experimentalApi: true`), `initialized`, `config/read` (`includeLayers: true`,
   `cwd: <worktree>`) and `configRequirements/read`.

## Shape of a layer source in the generated schema

From `v2/ConfigReadResponse.json`:

- The response requires `config` and `origins`. `layers` is optional and is an array or `null`.
- Each layer requires `name`, `version` and `config`. `disabledReason` is optional (string or `null`).
- A layer's `name` is its source (`ConfigLayerSource`), told apart by `type`. The source type is therefore
  `layers[].name.type`.

The enterprise-managed source requires all three of these fields:

```json
{ "type": "enterpriseManaged", "id": "<string>", "name": "<string>" }
```

The schema describes it as "Enterprise-managed config layer delivered by the cloud config bundle." and its `name`
as the admin-facing name of the delivered layer.

The other source types are `packagedDefaults`, `mdm`, `system`, `user`, `project`, `sessionFlags`,
`legacyManagedConfigTomlFromFile` and `legacyManagedConfigTomlFromMdm`.

A case-insensitive search of `v2/ConfigRequirementsReadResponse.json` for `cloud`, `enterprise` and `"source"`
found nothing, so managed requirements do not say where they came from.

## What `config/read` answered

The call succeeded with no sign-in.

- The answer had `config`, `layers` and `origins`.
- The layers, in the order returned, were `sessionFlags`, `user` and `system`. None was disabled.
- There was no `enterpriseManaged` layer.
- `configRequirements/read` answered `requirements: null`.

## What could not be tried

- A signed-in app-server: D-15 forbids using the operator's sign-in.
- An enterprise-managed account: none was used, so an `enterpriseManaged` layer was never observed. The refusal is
  tested only against the schema shape above.
- Whether an app-server without a sign-in fetches the cloud config bundle at all is unknown.
- The check ran inside a filesystem and network sandbox. Its filtered network could itself have stopped a fetch.
- Other Codex versions, Linux and a layer delivered by MDM.

## What the host does with this

- A missing `enterpriseManaged` layer is not proof that no cloud policy applies.
- The rule covers granted launches only (macOS, `workspace-write`). Other launches are unchanged.
- If the settings answer shows an `enterpriseManaged` layer, disabled or not, the grant is refused with
  `SANDBOX_OUTBOUND_UNVERIFIED` before any model process starts. The message names the cause and the layer name,
  cleaned and cut to 80 characters.
- Otherwise the grant applies, the host writes one warning line to stderr, and the launch evidence records
  `cloud_policy: "not-detectable"`.
- A receipt may omit `cloud_policy`. Any other value, or the field on a launch without a grant, is refused.
