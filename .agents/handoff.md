# Handoff: fal bill cut (2026-12-01, Claude Code)

- **Branch:** `claude/fal-bill-cut`, off main 47c00a2. PR #76 (open, not merged). Sparse worktree `~/Code/.worktrees/studio-fal-bill`.
- **Earlier handoff** (Photoshoot Studio on Kobra, 2026-11-27): `git show 47c00a2:.agents/handoff.md`. Its next steps still stand.

## Done
- Face check no longer pays for a second render. A failed check is only reported, and Redo renders on purpose.
  `retryOnFaceFail:true` keeps the old render-twice path.
- `lib/spend.ts` counts paid renders: one blob per render under `spend/<Pacific day>/`, counted with `list()`.
  `GET /api/model-shots?spend=1` returns the totals, and each render reply has `spend`. The ~$0.11/render figure is an estimate.
- `FAL_DAILY_RENDER_CAP` env: at the cap, POST answers 429 `capReached` until Pacific midnight. Heal is never capped.
- Tests: `lib/spend.test.ts` (4) and route tests (cap 429, face check one render): 7 passed under `-t "daily render cap|face check|simple front"`.

## Real numbers (fal request history, 2026-12-01)
- GPT Image 2.5 renders Oct 3-Nov 30: 2,581 OK. 1,684 of them were ONE overnight batch (Oct 31 5 PM-Nov 1 7 AM PT),
  the Chloe recast script `faire-management thumbnail-optimizer/chloe_recast/fal_batch.mjs`, not Model Studio clicks.
- Steady state Nov 2-30: 698 renders (~24/day, ~$77/month est.). Everything else is small: vision reads 23 in the last week,
  gpt-image-2 14, nano-banana-pro 17, upscaler 8. SAM 3 and LaMa only ran in the recast.
- The vision-read cache (cut 4) was NOT built: about 23 reads a week costs pennies.

## Next steps
1. David reviews and merges PR #76. **No cap for now** (David, 2026-12-01): leave `FAL_DAILY_RENDER_CAP` unset; the meter still counts.
2. Optional: show the meter (`spend` from each reply) in Faire Model Studio's owner view (faire-management `model_shots.js`,
   owner only, version bump; Korean in `team-ko.js` if the team sees the cap error).

## Gotchas
- In this worktree `node_modules` is a symlink to the T5 copy with skip-worktree set. Never `git add -A`.
- fal request history: about 21 s per page, newest first. Script: `requests/by-endpoint` with `FAL_KEY` from `.env.local`.
