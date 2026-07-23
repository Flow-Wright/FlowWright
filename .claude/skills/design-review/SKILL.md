---
name: design-review
description: Run the FlowWright expert panel over a doc, design proposal, or diff and synthesize their findings. Use to review a change across separated concerns (SDK, runtime, executor, IR, CLI/DX, state, plugins, CI, security, product) before committing to it.
---

# design-review

Dispatch the relevant domain-expert agents (in `.claude/agents/`) over a target
and synthesize a single prioritized report. This operationalizes the
separation-of-concern panel.

## Steps

1. **Identify the target** — a doc, a proposed design, a diff, or a question.
   If unclear, ask what to review and at what depth.

2. **Select reviewers by concern touched** (don't run all ten blindly):
   - API / types → `sdk-engineer`
   - loading / recording / validation → `runtime-engineer`
   - execution / process lifecycle / events → `executor-engineer`
   - IR shape / the definition→execution boundary → `ir-architect`
   - CLI / DX / output → `cli-dx-engineer`
   - SQLite / logs / artifacts / cache → `state-storage-engineer`
   - shared libraries / plugins → `plugins-engineer`
   - CI portability / observability → `ci-integration-engineer`
   - code-exec / secrets / sandboxing → `security-engineer`
   - positioning / scope / roadmap → `product-strategist`

   **Always include `ir-architect`** when the change touches the IR shape, and
   **`security-engineer`** when it touches execution, plugins, or remote/server.

3. **Run selected agents in parallel** (one message, multiple Agent calls), each
   with the target and a brief asking for: findings, risks, concrete proposals,
   and a 1–10 verdict in their domain.

4. **Synthesize** — merge into one report: cross-cutting agreements first, then
   per-concern findings, then a prioritized action list and an overall
   recommendation. Surface any *conflicts between agents* explicitly rather than
   averaging them away.

Keep the synthesis decisive: recommend, don't just survey.
