/**
 * `matrix` — expand a set of dimensions into one stage per combination. Because
 * the generated stages share `needs` (no inter-dependency), the DAG scheduler
 * runs them in parallel under `-j`.
 *
 *   matrix("Test", { node: ["20", "22"] }, async ({ node }) => {
 *     await sh`pnpm test --node ${node}`;
 *   })
 *
 * It is generic over the dimensions, so the combination is typed with known keys
 * and clean string values (no `undefined`).
 */
import { stage, type StageDefinition } from "./pipeline.js";
import type { FlowContext } from "./context.js";
import type { WhenDescriptor } from "./ir.js";

export type MatrixDimensions = Record<string, readonly string[]>;

/** The combination object for a given dimension set: `{ [K]: one of D[K] }`. */
export type MatrixCombination<D extends MatrixDimensions = MatrixDimensions> = { [K in keyof D]: D[K][number] };

export type MatrixRun<D extends MatrixDimensions = MatrixDimensions> = (
  combination: MatrixCombination<D>,
  ctx: FlowContext,
) => void | Promise<void>;

export interface MatrixOptions<D extends MatrixDimensions = MatrixDimensions> {
  needs?: string[];
  container?: string;
  when?: WhenDescriptor;
  timeout?: string | null;
  continueOnError?: boolean;
  retries?: number;
  run: MatrixRun<D>;
}

export function matrix<D extends MatrixDimensions>(
  name: string,
  dimensions: D,
  runOrOptions: MatrixRun<D> | MatrixOptions<D>,
): StageDefinition[] {
  const opts: MatrixOptions<D> = typeof runOrOptions === "function" ? { run: runOrOptions } : runOrOptions;

  return combinations(dimensions).map((combination) => {
    const label = Object.entries(combination)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    const stageName = label.length > 0 ? `${name} (${label})` : name;

    return stage(stageName, {
      ...(opts.needs !== undefined ? { needs: opts.needs } : {}),
      ...(opts.container !== undefined ? { container: opts.container } : {}),
      ...(opts.when !== undefined ? { when: opts.when } : {}),
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts.continueOnError !== undefined ? { continueOnError: opts.continueOnError } : {}),
      ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
      run: (ctx) => opts.run(combination as MatrixCombination<D>, ctx),
    });
  });
}

/** Cartesian product of the dimension values, in declaration order. */
function combinations(dimensions: MatrixDimensions): Record<string, string>[] {
  let result: Record<string, string>[] = [{}];
  for (const key of Object.keys(dimensions)) {
    const values = dimensions[key] ?? [];
    const next: Record<string, string>[] = [];
    for (const combo of result) {
      for (const value of values) next.push({ ...combo, [key]: value });
    }
    result = next;
  }
  return result;
}
