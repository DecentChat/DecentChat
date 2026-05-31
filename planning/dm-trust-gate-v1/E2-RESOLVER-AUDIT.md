# E2 Audit — Canonical target resolution

Started: 2026-03-29
Status: started / audit in progress

## Early findings

1. Resolver foundation exists in `decent-openclaw/src/channel.ts`
   - canonical peer/channel normalization exists
   - alias resolution exists
   - uniqueness scoring exists via `pickUniqueDecentChatCandidate`

2. Early incompatibility signal
   - ambiguous and unresolved outcomes currently collapse to `null`
   - current resolver path does not yet emit a required failure class such as:
     - `resolution_ambiguous`
     - `resolution_failed`
     - `resolution_invalid`
   - this is a likely blocker for checklist-grade evidence and explicit hard-fail behavior before queueing

3. Audit focus
   - verify whether invalid/ambiguous target can create any queued/send-looking lifecycle upstream
   - verify exact logging/debug surfaces for requested target vs canonical resolved peer id
   - verify alias/display-name path under multi-match directory conditions
