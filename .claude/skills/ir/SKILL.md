---
name: ir
description: Validate or pretty-print a FlowWright execution-plan IR document against the versioned schema in docs/internal/14-execution-plan-ir.md. Use when inspecting an IR JSON, checking it conforms, or visualizing its DAG.
---

# ir

Validate and explain an execution-plan IR against its contract in
`docs/internal/14-execution-plan-ir.md` (the JSON Schema + validation rules there are the
source of truth).

## Input

An IR JSON — a file path, an argument, or pasted content. If none is given, ask
for one (or, once code exists, suggest `flow explain --json`).

## What to check (beyond raw schema shape)

1. **Version** — `version` is supported (currently `1`); reject a newer version
   with a clear "produced by a newer FlowWright" message.
2. **Stage ids** — unique across the plan; match `^[a-z0-9][a-z0-9-]*$`.
3. **`needs`** — every entry references an existing stage id, and the graph is
   **acyclic** (report any cycle as an ordered path).
4. **Steps** — each step id unique within its stage; `shell`/`cmd`/`raw` are
   mutually consistent (`shell:false` ⇒ `cmd` set, `raw` null; `shell:true` ⇒
   `raw` set, `cmd` null).
5. **`when`** — matches the tagged-union variants (`always`/`branch`/`tag`/
   `dynamic`).
6. **Secrets** — flag any literal that looks like a secret value (secrets must
   never be serialized into the IR).

## Output

- A PASS/FAIL verdict with each violation as a precise message.
- A pretty-printed **DAG** (ASCII or Mermaid) derived from `needs`, marking any
  `dynamic: true` stages and `when` conditions so the reader sees what `explain`
  would show.

If the schema in `docs/internal/14` and a referenced TypeScript type disagree, treat it
as a finding and flag it for the ir-architect.
