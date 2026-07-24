/** The execution context passed to a stage body. */
export interface FlowContext {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly git: {
    readonly branch?: string;
    readonly sha?: string;
    readonly tag?: string;
  };
  readonly run: {
    readonly id: string;
    readonly startedAt: Date;
  };
}

/**
 * A neutral context used while recording. Stage bodies that branch on context
 * values are inherently non-statically-recordable; they still run, but the plan
 * reflects only the path taken under these placeholder values.
 */
export function recordContext(): FlowContext {
  return { cwd: ".", env: {}, git: {}, run: { id: "record", startedAt: new Date(0) } };
}
