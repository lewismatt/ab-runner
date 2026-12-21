<!--
Title: <type>(ABR-NN): <what changed>, e.g. fix(ABR-03): check's fix text. These are the board
handoff's headings: the handoff reply carries the same fields in at most 350 words; the detail
goes here.
-->

## Summary

At most 120 words: **Stands:** where the task stands **Waiting on:** what it waits on
**Next:** the next step.

## PR / branch

Task (ABR-NN), branch. If the board app's protocol copy or design needs a change too, name the
paired task.

## Files

Key changed files, each with a few words on why, at most 8.

## Tests

Focused commands that cover the change (`pnpm vitest run runner/test/<file>.test.ts`). CI runs
the full suite, so the reviewer doesn't rerun it.

## Checks

One line: what ran and its result (typecheck, related tests, `pnpm build` if packaging changed).

## AC

Criterion numbers only, e.g. `1-4 verified; 5 not verified: <why>`.

## Risks

At most 5 bullets. Protocol changes: how the older app or runner reads the new shape.

## Next

At most 5 numbered steps for the reviewer.
