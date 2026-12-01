# Handoff: Image studio runs several at once (2026-12-01, Claude Code)

- **Branch:** `claude/image-studio-multi-run`, off main 47c00a2. PR: "Image studio: start the next garment while one renders".
- **Earlier handoff** (Photoshoot Studio on Kobra): `git show 47c00a2:.agents/handoff.md`.

## Done
- David asked (2026-12-01) why Generate stayed locked for a whole run. Cause: one page-wide `loading` flag in `app/page.tsx`.
- Replaced it with `inFlightIds`: Generate stays live, the composer shows "N rendering", and only an upload locks the button.
- Runs never take the stage from each other (`stageAfterLanding`, `stageAfterRefresh` in `lib/run-pipeline.ts`).
- A run's analyze no longer rewrites the composer once you have loaded the next garment (`composerOnThisRun`).
- New run (+) keeps placeholders that are still rendering (`dropAbandonedRuns`). A double click starts one run (`isDoubleStart`, 1.5 s).
- Finished runs keep their place in the rail (`landRun`). The job store does this only when `keepPlace: true`, so Model Studio is unchanged.
- The Image studio no longer passes `currentIdKey` to the job store; the page keeps the saved current run itself.
- Errors from a background run name its style number.

## Checked
- vitest: 144 files, 1,774 tests. `npm run build` passes. tsc: only the 11 older errors in untouched test files.
- Browser check on a local production build with every image API mocked (no fal, ERP or Blob): two overlapping runs, then a double click.
  Script: in the session scratchpad (`qa_multirun.py`), not in the repo.

## Not checked
- A real fal render on the live site, or Safari on David's MacBook Pro or iPhone.

## Next
- Once David approves, merge (main deploys to production). Then run two garments back to back on the live site.
