/**
 * A tiny dependency-free structured logger. Emits either human-readable colored
 * lines (for a TTY) or one JSON object per line (for log aggregation). Level
 * filtering is applied before any string work so disabled levels are cheap.
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const COLORS = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
} as const;

const LEVEL_COLOR: Record<Exclude<LogLevel, "silent">, string> = {
  debug: COLORS.gray,
  info: COLORS.cyan,
  warn: COLORS.yellow,
  error: COLORS.red,
};

export interface LoggerOptions {
  level?: LogLevel;
  /** "pretty" for colored lines, "json" for structured logs. */
  format?: "pretty" | "json";
  /** Static fields merged into every log line (e.g. service name). */
  base?: Record<string, unknown>;
  /** Sink; defaults to process.stdout/stderr. Useful for tests. */
  write?: (line: string, level: Exclude<LogLevel, "silent">) => void;
}

export class Logger {
  private level: LogLevel;
  private format: "pretty" | "json";
  private base: Record<string, unknown>;
  private sink: (line: string, level: Exclude<LogLevel, "silent">) => void;

  constructor(opts: LoggerOptions = {}) {
    this.level = opts.level ?? "info";
    this.format = opts.format ?? (process.stdout.isTTY ? "pretty" : "json");
    this.base = opts.base ?? {};
    this.sink =
      opts.write ??
      ((line, lvl) => {
        const stream = lvl === "error" || lvl === "warn" ? process.stderr : process.stdout;
        stream.write(line + "\n");
      });
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  /** Derive a child logger carrying extra static fields (e.g. requestId). */
  child(fields: Record<string, unknown>): Logger {
    return new Logger({
      level: this.level,
      format: this.format,
      base: { ...this.base, ...fields },
      write: this.sink,
    });
  }

  private enabled(level: Exclude<LogLevel, "silent">): boolean {
    return LEVEL_WEIGHT[level] >= LEVEL_WEIGHT[this.level];
  }

  private emit(level: Exclude<LogLevel, "silent">, msg: string, fields?: Record<string, unknown>): void {
    if (!this.enabled(level)) return;
    const time = new Date().toISOString();
    const merged = { ...this.base, ...fields };

    if (this.format === "json") {
      this.sink(JSON.stringify({ time, level, msg, ...merged }), level);
      return;
    }

    const color = LEVEL_COLOR[level];
    const tag = `${color}${level.toUpperCase().padEnd(5)}${COLORS.reset}`;
    let line = `${COLORS.dim}${time}${COLORS.reset} ${tag} ${msg}`;
    const extra = Object.entries(merged);
    if (extra.length) {
      const kv = extra
        .map(([k, v]) => `${COLORS.gray}${k}${COLORS.reset}=${formatValue(v)}`)
        .join(" ");
      line += `  ${kv}`;
    }
    this.sink(line, level);
  }

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.emit("debug", msg, fields);
  }
  info(msg: string, fields?: Record<string, unknown>): void {
    this.emit("info", msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>): void {
    this.emit("warn", msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>): void {
    this.emit("error", msg, fields);
  }
}

function formatValue(v: unknown): string {
  if (typeof v === "string") return v.includes(" ") ? JSON.stringify(v) : v;
  if (v instanceof Error) return JSON.stringify(v.message);
  if (typeof v === "object" && v !== null) return JSON.stringify(v);
  return String(v);
}

/** A process-wide default logger; individual servers create their own. */
export const defaultLogger = new Logger();
