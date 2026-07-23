---
name: new-doc
description: Scaffold a new numbered design doc in docs/internal/ in the FlowWright house style and update the README doc index. Use when adding a FlowWright design/spec document (e.g. "add a doc on the plugin lifecycle").
---

# new-doc

Create a new design doc consistent with the existing `docs/internal/` set.

## Steps

1. **Pick the number.** List `docs/internal/NN-*.md`, take the next free two-digit number
   (zero-padded). Slugify the title to kebab-case → `docs/internal/NN-title-slug.md`.

2. **Write the doc** in the house style (study any existing doc first):
   - `# NN — Title Case Heading` as the first line.
   - Short, focused `##` sections; prose kept tight; liberal fenced code blocks
     (```ts / ```text / ```bash / ```json).
   - Cross-reference other docs by filename, e.g. `` `05-system-architecture.md` ``.
   - Uphold `CLAUDE.md` conventions: IR is the definition→execution boundary;
     safe-`sh` forms (tagged/array/`sh.raw`); `onBranch`/`onTag` over `when`
     closures; event bus as the single state seam; `Executor` is an interface.
   - Don't invent commands or status that doesn't exist; this is a spec repo.

3. **Update the index** — add a row to the table in `docs/internal/README.md`:
   `` | `NN-title-slug.md` | <one-line purpose> | ``
   (and, if the README has a prose document index, add it there too).

4. Report the created path and the index row added.

Ask the user for the title/purpose if not provided. Keep the first draft
skeletal but well-structured — sections + intent — rather than padded.
