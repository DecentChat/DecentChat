# DM Trust Gate v1 — ENG Artifact Skeleton

Status: planning scaffold only. Not a release claim.

## Purpose

This directory holds the ENG-side artifacts needed to support `DM Trust Gate v1` work and eventual release evidence packaging.

## Path / name convention

Per-build evidence should live under:

- `planning/dm-trust-gate-v1/builds/<build-id>/bundle.md`
- `planning/dm-trust-gate-v1/builds/<build-id>/label-evidence-manifest.csv`
- `planning/dm-trust-gate-v1/builds/<build-id>/gate-proof.json`

Where `<build-id>` should be stable and include at minimum one immutable build identifier. Preferred format:

- `<yyyy-mm-dd>--<shortsha>--<env>`

Example:

- `planning/dm-trust-gate-v1/builds/2026-04-13--abc1234--rc1/bundle.md`
- `planning/dm-trust-gate-v1/builds/2026-04-13--abc1234--rc1/label-evidence-manifest.csv`
- `planning/dm-trust-gate-v1/builds/2026-04-13--abc1234--rc1/gate-proof.json`

## Working artifacts

- `E1-STATE-CONTRACT-START.md` — ENG start artifact for E1
- `E2-RESOLVER-AUDIT.md` — ongoing audit log for E2
- `templates/evidence-bundle.template.md` — evidence bundle template
- `templates/label-evidence-manifest.template.csv` — manifest template
- `templates/gate-proof.template.json` — machine-readable gate proof template

## Normative refs

- `planning/DM-STATE-DEFINITIONS.md`
- `planning/DM-TRUST-RELEASE-CHECKLIST.md`
