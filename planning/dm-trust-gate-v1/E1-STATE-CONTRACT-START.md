# E1 Start — External DM state contract

Started: 2026-03-29
Status: started / implementation design in progress

## Goal

Replace the current externally visible DM lifecycle (`pending` / `sent` / `delivered` / `read`) with the canonical contract required by DM Trust Gate v1.

## Current shipped mismatch

Current user-visible / UI-wired states still include:
- `pending`
- `sent`
- `delivered`
- `read`

Primary mismatch against the normative state definition:
- product-visible `sent` still exists
- local dispatch / queue progression can still promote the product view beyond the allowed contract boundary

## Initial touched surfaces

- `decent-client-web/src/app/ChatController.ts`
- `decent-client-web/src/ui/uiService.ts`
- `decent-client-web/src/ui/uiService.types.ts`
- `decent-client-web/src/lib/components/messages/MessageItem.svelte`
- receipt / replay / restore tests that currently assert `sent|delivered|read`

## First implementation batch

1. define canonical external enum + mapping
2. isolate internal-only stages from external labels
3. update UI label rendering + status helpers
4. update tests to assert canonical external states
5. prepare label-evidence manifest rows from actual displayed strings

## Not yet done

- no code-path rewrite yet
- no release evidence bundle yet
- no READY claim
