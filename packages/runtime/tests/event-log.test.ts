import { describe, it, expect } from "vitest";
import { createEventLogSubscriber } from "../src/event-log.js";
import type { ExecEvent } from "@flowwright/core";

/**
 * The subscriber must serialize its appends. `appendRunEvent` derives the next
 * sequence as `MAX(sequence)+1`, so on an ASYNC store two appends started in the
 * same tick would both read the same MAX and collide on the `(run_id, sequence)`
 * PK. This mirrors the Postgres store's async behaviour with an artificial delay
 * and asserts the writes never overlap and stay in emission order.
 */
describe("event-log subscriber serializes appends (async store safety)", () => {
  it("never overlaps writes and preserves order under an async store", async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const order: string[] = [];
    const store = {
      appendRunEvent: async (e: { type: string }) => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        // Yield across ticks — an unserialized subscriber would let the next
        // append start here, driving inFlight > 1.
        await new Promise((r) => setTimeout(r, 5));
        order.push(e.type);
        inFlight -= 1;
      },
    };
    const sub = createEventLogSubscriber({ store: store as never, runId: "r1" });

    // Emit a burst synchronously, as run.started + stage.started do at t=0.
    const types = ["run.started", "stage.started", "step.started", "step.finished", "stage.finished", "run.finished"];
    for (const type of types) sub({ type } as ExecEvent);

    // Drain the chain (one extra append to await the tail behind the burst).
    await new Promise((r) => setTimeout(r, 100));

    expect(maxConcurrent).toBe(1); // strictly serialized
    expect(order).toEqual(types); // emission order preserved
  });

  it("swallows a write error without throwing (best-effort log)", async () => {
    const store = { appendRunEvent: async () => { throw new Error("db down"); } };
    const sub = createEventLogSubscriber({ store: store as never, runId: "r1" });
    expect(() => sub({ type: "run.started" } as ExecEvent)).not.toThrow();
    await new Promise((r) => setTimeout(r, 20)); // let the rejected append settle
  });
});
