/**
 * A tiny dependency-free structured logger (CP-0012).
 *
 * Emits one JSON object per line — `{ time, level, msg, ...bindings, ...fields }`
 * — so server output is machine-parseable and correlatable. `child(bindings)`
 * returns a logger that stamps the same fields on every line (used to bind a
 * request id, and a run id once a request triggers a run), which is how a single
 * request can be traced through to the run it started.
 *
 * Levels filter by rank; the default `silentLogger` drops everything so tests
 * and embedders stay quiet unless they opt in.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Record<string, unknown>;

export interface Logger {
  readonly level: LogLevel;
  /** Change the verbosity at runtime when the editable log-level setting changes.
   * Shared with every `child()` of this logger, so one call affects them all. */
  setLevel(level: LogLevel): void;
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that prepends `bindings` (e.g. `{ reqId }`) to every line. */
  child(bindings: LogFields): Logger;
}

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level?: LogLevel;
  /** Sink for a finished JSON line (with trailing newline). Default: stderr. */
  write?: (line: string) => void;
  /** ISO timestamp source (injectable for tests). */
  now?: () => string;
  bindings?: LogFields;
}

interface LevelState {
  level: LogLevel;
  threshold: number;
}

function makeLogger(state: LevelState, write: (line: string) => void, now: () => string, bindings: LogFields): Logger {
  function emit(lvl: LogLevel, msg: string, fields?: LogFields): void {
    if (RANK[lvl] < state.threshold) return;
    const record: LogFields = { time: now(), level: lvl, msg, ...bindings, ...fields };
    write(`${JSON.stringify(record)}\n`);
  }
  return {
    get level() {
      return state.level;
    },
    setLevel(level) {
      state.level = level;
      state.threshold = RANK[level];
    },
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    // Children share the parent's level state, so setLevel() reaches them too.
    child: (extra) => makeLogger(state, write, now, { ...bindings, ...extra }),
  };
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? "info";
  return makeLogger(
    { level, threshold: RANK[level] },
    opts.write ?? ((line) => process.stderr.write(line)),
    opts.now ?? (() => new Date().toISOString()),
    opts.bindings ?? {},
  );
}

/** A logger that discards everything — the default when none is supplied. */
export const silentLogger: Logger = {
  level: "error",
  setLevel: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

/** Parse an untrusted level string, falling back to `fallback`. */
export function parseLogLevel(value: string | undefined, fallback: LogLevel = "info"): LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error" ? value : fallback;
}
