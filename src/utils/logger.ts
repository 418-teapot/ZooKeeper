import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/** One log record: hook, event, optional ids, plus free-form fields. */
export type LogEntry = {
  hook: string;
  event: string;
  sessionId?: string;
  callId?: string;
  [field: string]: unknown;
};

/** Log directory and rotation limits; omitted limits leave rotation off. */
export interface LoggerOptions {
  logDir: string;
  maxFileSize?: number;
  maxBackups?: number;
  retentionDays?: number;
}

const DEFAULT_LOG_DIR = join(homedir(), ".zoo", "log");

let _host = "";
let _logDir = DEFAULT_LOG_DIR;
let _maxFileSize: number | undefined;
let _maxBackups: number | undefined;
let _retentionDays: number | undefined;
const _buffer: Array<Record<string, unknown>> = [];
let _flushTimer: ReturnType<typeof setInterval> | null = null;
let _testLogPathOverride: string | null = null;
const _logFilePaths = new Map<string, string>();
let _primarySessionId: string | null = null;
let _warnedUseBeforeInit = false;
let _silenced = false;

function isDebugEnabled(): boolean {
  const val = process.env.ZOO_DEBUG;
  if (!val) return false;
  return (
    val === "1" || val.toLowerCase() === "true" || val.toLowerCase() === "yes"
  );
}

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<string, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function shouldLog(level: LogLevel): boolean {
  const minLevel = isDebugEnabled() ? "debug" : "info";
  return (LEVEL_ORDER[level] ?? 0) >= (LEVEL_ORDER[minLevel] ?? 0);
}

function resolveShardPath(sessionId: string | null): string {
  if (_testLogPathOverride) return _testLogPathOverride;
  if (sessionId === null) {
    return join(_logDir, `${_host}.log`);
  }
  const cached = _logFilePaths.get(sessionId);
  if (cached) return cached;
  // basename keeps a host-supplied session id inside the log directory.
  const filePath = join(_logDir, `${_host}-${basename(sessionId)}.log`);
  _logFilePaths.set(sessionId, filePath);
  return filePath;
}

function ensureDir(dir: string): void {
  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  } catch {}
}

function rotateLogFile(filePath: string): void {
  try {
    if (_maxBackups === undefined) {
      const backupPath = `${filePath}.1`;
      if (existsSync(backupPath)) {
        unlinkSync(backupPath);
      }
      if (existsSync(filePath)) {
        renameSync(filePath, backupPath);
      }
      return;
    }

    if (_maxBackups <= 0) {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
      }
      return;
    }

    const oldest = `${filePath}.${_maxBackups}`;
    if (existsSync(oldest)) {
      unlinkSync(oldest);
    }

    for (let i = _maxBackups - 1; i >= 1; i--) {
      const src = `${filePath}.${i}`;
      const dst = `${filePath}.${i + 1}`;
      if (existsSync(src)) {
        renameSync(src, dst);
      }
    }

    if (existsSync(filePath)) {
      renameSync(filePath, `${filePath}.1`);
    }
  } catch {}
}

function flushBuffer(allowHostFallback = false): void {
  if (_buffer.length === 0) return;
  // Skip automatic flushes when no buffered entry can resolve to a shard.
  if (
    !allowHostFallback &&
    _primarySessionId === null &&
    !_buffer.some((entry) => String(entry.sessionId ?? "") !== "")
  ) {
    return;
  }

  const entries = _buffer.splice(0, _buffer.length);
  const linesByPath = new Map<string, string[]>();
  for (const entry of entries) {
    const sessionId = String(entry.sessionId ?? "");
    const shardSessionId = sessionId === "" ? _primarySessionId : sessionId;
    if (shardSessionId === null && !allowHostFallback) {
      _buffer.push(entry);
      continue;
    }
    const path = resolveShardPath(shardSessionId);
    const lines = linesByPath.get(path);
    if (lines) {
      lines.push(JSON.stringify(entry));
    } else {
      linesByPath.set(path, [JSON.stringify(entry)]);
    }
  }

  if (linesByPath.size === 0) return;

  ensureDir(_logDir);

  for (const [filePath, lines] of linesByPath) {
    try {
      appendFileSync(filePath, `${lines.join("\n")}\n`, "utf-8");

      if (_maxFileSize !== undefined) {
        try {
          const size = statSync(filePath).size;
          if (size >= _maxFileSize) {
            rotateLogFile(filePath);
          }
        } catch {}
      }
    } catch {}
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanupOldLogs(): void {
  if (_retentionDays === undefined) return;

  try {
    const dir = _logDir;
    if (!existsSync(dir)) return;

    const now = Date.now();
    const maxAge = _retentionDays * 24 * 60 * 60 * 1000;
    const files = readdirSync(dir);

    const hosts = new Set(["opencode", "pi"]);
    if (_host !== "") hosts.add(_host);
    const hostGroup = [...hosts].map(escapeRegExp).join("|");
    const logPattern = new RegExp(`^(?:${hostGroup})(-.*)?\\.log(\\.\\d+)?$`);
    for (const file of files) {
      if (!logPattern.test(file)) continue;

      const filePath = join(dir, file);
      try {
        const mtime = statSync(filePath).mtimeMs;
        if (now - mtime > maxAge) {
          unlinkSync(filePath);
        }
      } catch {}
    }
  } catch {}
}

function startFlushTimer(): void {
  if (_flushTimer) return;
  const timer = setInterval(() => flushBuffer(), 500);
  if (
    timer &&
    typeof timer === "object" &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
  _flushTimer = timer;
}

/** Initializes the logger for a host and resets all previous options. */
export function initLogger(host: string, opts?: Partial<LoggerOptions>): void {
  const sameHost = host === _host;
  _silenced = false;
  _host = host;
  _logDir = DEFAULT_LOG_DIR;
  _maxFileSize = undefined;
  _maxBackups = undefined;
  _retentionDays = undefined;
  _logFilePaths.clear();
  if (!sameHost) _primarySessionId = null;

  if (opts?.logDir) {
    _logDir = resolve(opts.logDir.replace(/^~/, homedir()));
  }
  if (opts?.maxFileSize !== undefined) {
    _maxFileSize = opts.maxFileSize;
  }
  if (opts?.maxBackups !== undefined) {
    _maxBackups = opts.maxBackups;
  }
  if (opts?.retentionDays !== undefined) {
    _retentionDays = opts.retentionDays;
  }

  ensureDir(_logDir);
  cleanupOldLogs();
  startFlushTimer();
}

/** Initializes the logger only when the host differs from the current one. */
export function ensureLogger(host: string): void {
  if (_host === host) return;
  initLogger(host);
}

/** Disables logging without filesystem or stderr side effects. */
export function silenceLogger(): void {
  _silenced = true;
}

const RESERVED_FIELDS = new Set(["timestamp", "level", "host"]);

function writeEntry(lvl: LogLevel, entry: LogEntry): void {
  if (_silenced || !shouldLog(lvl)) return;

  const { hook, event, sessionId = "", callId, ...fields } = entry;

  if (_host === "") {
    if (!_warnedUseBeforeInit) {
      _warnedUseBeforeInit = true;
      process.stderr.write(
        "[zookeeper] logger used before initLogger — entries will land in " +
          "oddly-named shard files (-<sessionId>.log)\n",
      );
    }
  }

  if (sessionId !== "" && _primarySessionId === null) {
    _primarySessionId = sessionId;
  }

  const line: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level: lvl,
    host: _host,
    hook,
    sessionId,
    event,
  };
  if (callId !== undefined) {
    line.callId = callId;
  }
  for (const [k, v] of Object.entries(fields)) {
    if (!RESERVED_FIELDS.has(k)) line[k] = v;
  }

  _buffer.push(line);

  if (_buffer.length >= 50 && _primarySessionId !== null) {
    flushBuffer();
  }
}

/** Level-scoped sinks that buffer entries until fifty lines accumulate. */
export const log = {
  debug(entry: LogEntry): void {
    writeEntry("debug", entry);
  },
  info(entry: LogEntry): void {
    writeEntry("info", entry);
  },
  warn(entry: LogEntry): void {
    writeEntry("warn", entry);
  },
  error(entry: LogEntry): void {
    writeEntry("error", entry);
  },
};

/** Flushes buffered entries, falling back to `<host>.log` when no session exists. */
export function flushLogs(): void {
  if (_host === "") return;
  flushBuffer(true);
}

/** Test helper: returns a copy of the buffered entries. */
export function _getBufferForTesting(): Array<Record<string, unknown>> {
  return [..._buffer];
}

/** Test helper: redirects all writes to one fixed log file path. */
export function _setLogPathForTesting(path: string): void {
  _testLogPathOverride = path;
}

/** Test helper: writes buffered entries without a host check. */
export function _flushForTesting(): void {
  flushBuffer();
}

/** Test helper: restores every module-level logger default. */
export function _resetForTesting(): void {
  _buffer.length = 0;
  _host = "";
  _logDir = DEFAULT_LOG_DIR;
  _maxFileSize = undefined;
  _maxBackups = undefined;
  _retentionDays = undefined;
  if (_flushTimer) {
    clearInterval(_flushTimer);
    _flushTimer = null;
  }
  _testLogPathOverride = null;
  _logFilePaths.clear();
  _primarySessionId = null;
  _warnedUseBeforeInit = false;
  _silenced = false;
}
