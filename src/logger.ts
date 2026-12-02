export type LogLevelName = "DEBUG" | "INFO" | "WARN" | "ERROR";

const LEVEL_PRIORITY: Record<LogLevelName, number> = {
  DEBUG: 10,
  INFO: 20,
  WARN: 30,
  ERROR: 40,
};

function resolveLogLevel(raw?: string): LogLevelName {
  const normalized = (raw ?? process.env.LOG_LEVEL ?? "INFO").toUpperCase();
  if (normalized === "WARNING") return "WARN";
  if (normalized in LEVEL_PRIORITY) {
    return normalized as LogLevelName;
  }
  return "INFO";
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export function createLogger(scope: string, levelOverride?: string): Logger {
  const threshold = LEVEL_PRIORITY[resolveLogLevel(levelOverride)];

  const emit = (
    level: LogLevelName,
    sink: (...data: unknown[]) => void,
    message: string,
    args: unknown[],
  ): void => {
    if (LEVEL_PRIORITY[level] < threshold) {
      return;
    }
    const ts = new Date().toISOString();
    sink(`[${ts}] [${level}] [${scope}] ${message}`, ...args);
  };

  return {
    debug: (msg, ...args) => emit("DEBUG", console.debug, msg, args),
    info: (msg, ...args) => emit("INFO", console.info, msg, args),
    warn: (msg, ...args) => emit("WARN", console.warn, msg, args),
    error: (msg, ...args) => emit("ERROR", console.error, msg, args),
  };
}
