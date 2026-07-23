---
name: spec-check
description: Run a cross-doc consistency audit on the FlowWright design docs — safe-`sh` form usage, IR/event-bus/executor terminology, dead doc links, and roadmap differentiator-ordering. Use after editing docs, before treating the spec as stable, or whenever asked to "check the docs are consistent."
---

# spec-check

Audit `docs/internal/*.md` (and `CLAUDE.md`) for the conventions established in the spec.
Run these checks from the repo root, report findings grouped by severity, then
offer to fix (don't auto-fix without confirmation).

## Checks

1. **Unsafe `sh` forms** (should be tagged ``sh`…` ``, array `sh([…])`, or
   `sh.raw(…)`):
   - `grep -rn 'sh("' docs/internal/*.md` — bare string form, disallowed.
   - `grep -rn 'sh(\`' docs/internal/*.md` — parenthesized-backtick form, disallowed
     (it interpolates then passes a string). Exception: `sh(options.x ?? …)`
     dynamic-config form is allowed (see `docs/internal/06`).

2. **IR-seam terminology present** where expected — confirm `execution-plan IR`,
   `recording dry-run`, `event bus`, and `Executor` appear in the docs that
   describe the model (`03`, `05`, `06`, `08`, `14`):
   - `for t in "execution-plan IR" "recording dry-run" "event bus" "Executor"; do echo "$t:"; grep -rli "$t" docs/internal/*.md; done`

3. **Stale concepts gone:**
   - `grep -rn 'when()' docs/internal/*.md` — should be empty (replaced by
     `onBranch`/`onTag`). Confirm both helpers appear in `docs/internal/06`.
   - Names-only / "linear list" execution-plan claims should only survive as the
     labeled *Bad approach* contrast in `docs/internal/08`.

4. **Doc links resolve** — every `NN-name.md` reference points to a real file:
   - `for ref in $(grep -rhoE '[0-9]{2}-[a-z-]+\.md' docs/internal/*.md | sort -u); do [ -f "docs/internal/$ref" ] && echo "OK $ref" || echo "MISSING $ref"; done`

5. **Roadmap ordering** — differentiators front-loaded in `docs/internal/11`: confirm
   Phase 2 is caching and Phase 3 is CI observability, both *before* Docker:
   - `grep -nE '^## Phase' docs/internal/11-roadmap.md`

## Output

Report each check as PASS / FINDINGS, quote offending `file:line`, and end with a
short prioritized fix list. If asked to fix, prefer the tagged-template form for
static `sh` strings and keep edits minimal.
