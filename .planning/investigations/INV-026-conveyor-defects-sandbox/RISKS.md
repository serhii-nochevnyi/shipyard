# Risks

## A fix lands in one sandbox only
severity: high
mitigation: specify the opt-in for every launch path or name the paths it does not cover; accept on the real host.

## Loopback access reaches other local services
severity: high
mitigation: off by default, per repository, recorded in the verification record, documented.

## A cache-read grant exposes credentials
severity: high
mitigation: named entries only; refuse the home directory, cache roots and known credential files.

## Retained output leaks secrets or identity
severity: high
mitigation: private files (0600) outside the 1 MiB record; never copied to public surfaces; extend redaction.

## A new config field changes the allow-list digest and stops in-flight runs
severity: medium
mitigation: omit unset fields; upgrade between epics.

## macOS behaviour is not covered by CI
severity: medium
mitigation: a probe the operator runs on the host before release.

## Relaxing the two review refusals lets a real gap pass
severity: medium
mitigation: keep refusing a missing governing record; digest-check omitted plan files.

## The installed plugin delivers this phase with these defects
severity: medium
mitigation: keep the phase small; order tickets around shared files; do not update the plugin mid-phase.

## Codex network opt-in without the proxy feature opens outbound network
severity: high
mitigation: set both together; probe the effective sandbox before launch and refuse on outbound access.

## Linux needs a different grant for unix sockets
severity: medium
mitigation: the opt-in covers sockets on macOS; on Linux refuse a socket grant or decide it separately, since the only Claude setting opens every socket.
