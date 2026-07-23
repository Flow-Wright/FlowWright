/**
 * The `sh` shell primitive — safe by default.
 *
 *  - Tagged template ``sh`pnpm test ${x}` `` → argv, no shell; interpolations are
 *    atomic tokens (never word-split), so injection is impossible.
 *  - Array `sh(["pnpm","test"], opts?)` → argv, no shell.
 *  - String `sh("a | b", opts?)` and `sh.raw("a | b", opts?)` → opt-in shell.
 *
 * During the recording pass `sh` does not execute — it records the command into
 * the active stage recorder (see ./recorder.ts).
 */
import { requireRecorder, type StepRecord } from "./recorder.js";

/** Result of a shell step (placeholder values during recording). */
export interface ShResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Options for the array and string forms of `sh`. */
export interface ShOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeout?: string;
}

/** A value interpolated into a tagged-template `sh` call. */
export type ShValue = string | number | ReadonlyArray<string | number>;

/** The callable `sh` surface. */
export interface Sh {
  (strings: TemplateStringsArray, ...values: ShValue[]): Promise<ShResult>;
  (argv: readonly string[], opts?: ShOptions): Promise<ShResult>;
  (command: string, opts?: ShOptions): Promise<ShResult>;
  /** Run a raw command through a shell (`shell: true`). No auto-escaping. */
  raw(command: string, opts?: ShOptions): Promise<ShResult>;
}

const RECORD_RESULT: ShResult = { exitCode: 0, stdout: "", stderr: "" };

function isTemplateStringsArray(v: unknown): v is TemplateStringsArray {
  return Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, "raw");
}

function mkExec(cmd: string[], opts: ShOptions): StepRecord {
  return { shell: false, cmd, raw: null, cwd: opts.cwd ?? ".", env: { ...(opts.env ?? {}) }, timeout: opts.timeout ?? null };
}

function mkShell(raw: string, opts: ShOptions): StepRecord {
  return { shell: true, cmd: null, raw, cwd: opts.cwd ?? ".", env: { ...(opts.env ?? {}) }, timeout: opts.timeout ?? null };
}

/**
 * Tokenize a tagged template into argv. Static text is split on whitespace;
 * interpolations attach atomically to the current token (scalars) or expand to
 * one token per element (arrays).
 */
export function tokenizeTemplate(strings: TemplateStringsArray, values: readonly ShValue[]): string[] {
  const tokens: string[] = [];
  let current = "";
  let open = false; // a token is being built (even if currently empty)
  const flush = (): void => {
    if (open) {
      tokens.push(current);
      current = "";
      open = false;
    }
  };

  for (let i = 0; i < strings.length; i++) {
    const piece = strings[i] ?? "";
    for (let j = 0; j < piece.length; j++) {
      const ch = piece[j]!;
      if (/\s/.test(ch)) {
        flush();
      } else {
        current += ch;
        open = true;
      }
    }
    if (i < values.length) {
      const val = values[i]!;
      if (Array.isArray(val)) {
        flush();
        for (const el of val) tokens.push(String(el));
      } else {
        current += String(val);
        open = true;
      }
    }
  }
  flush();
  return tokens;
}

function shImpl(first: TemplateStringsArray | readonly string[] | string, ...rest: unknown[]): Promise<ShResult> {
  const rec = requireRecorder("sh");
  let step: StepRecord;
  if (isTemplateStringsArray(first)) {
    step = mkExec(tokenizeTemplate(first, rest as ShValue[]), {});
  } else if (Array.isArray(first)) {
    step = mkExec([...first], (rest[0] as ShOptions | undefined) ?? {});
  } else {
    step = mkShell(first as string, (rest[0] as ShOptions | undefined) ?? {});
  }
  rec.steps.push(step);
  return Promise.resolve(RECORD_RESULT);
}

function shRaw(command: string, opts: ShOptions = {}): Promise<ShResult> {
  requireRecorder("sh.raw").steps.push(mkShell(command, opts));
  return Promise.resolve(RECORD_RESULT);
}

export const sh: Sh = Object.assign(shImpl, { raw: shRaw }) as Sh;
