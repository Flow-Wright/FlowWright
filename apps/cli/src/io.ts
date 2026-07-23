/** Side-effect surface for commands, so they are testable without real stdio. */
export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  cwd: string;
  color: boolean;
  json: boolean;
  /** Environment (for CI provider detection); typically `process.env`. */
  env: Record<string, string | undefined>;
}
