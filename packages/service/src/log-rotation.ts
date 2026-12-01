import fs from 'node:fs';
import path from 'node:path';

export interface DailyLogRotationOptions {
  logDir: string;
  retainDays?: number;
  prefix?: string;
  now?: () => Date;
  /**
   * Optional per-file byte cap. When a positive finite integer, a log that would exceed this size is
   * rotated into a same-day numbered fragment (`<prefix>-<date>.1.log`, `.2.log`, ...) before writing,
   * and the active `<prefix>-<date>.log` is reopened empty. `<= 0` / `undefined` keeps pure daily rotation.
   */
  maxBytes?: number;
}

export interface DailyLogRotationHandle {
  currentDate: () => string;
  rotateIfNeeded: () => void;
  closeSync: () => void;
  close: () => Promise<void>;
}

const DEFAULT_RETAIN_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Default per-file byte cap (50 MiB) used by the CLI when no explicit value is provided. */
export const DEFAULT_LOG_MAX_BYTES = 50 * 1024 * 1024;
/** Smallest per-file byte cap the CLI accepts for a positive value (0 still disables splitting). */
export const MIN_LOG_MAX_BYTES = 1024;

/**
 * Strictly parse a byte-count value. Accepts only a non-negative decimal integer after trimming
 * (so `"52428800"`, `"0"`, `" 1024 "` work) and rejects everything else with `null`:
 * unit suffixes (`"50MiB"`), signs (`"-1"`), exponents (`"1e9"`), fractions (`"1.5"`), `"Infinity"`,
 * empty/blank strings and non-strings. This replaces the tolerant `Number.parseInt` which silently
 * collapsed `"50MiB"` to `50` and `"1e9"` to `1`, causing a 1-byte (or 50-byte) cap that shredded logs.
 */
export function parseByteCountStrict(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

export interface LogMaxBytesResolution {
  maxBytes: number;
  warning?: string;
}

/**
 * Resolve the effective per-file byte cap from an already-parsed CLI value (from `parseByteCountStrict`,
 * or `undefined` when the flag is absent) and the raw `ACP_LOG_MAX_BYTES` env string. The CLI flag wins.
 * A present-but-invalid env value never collapses to a tiny number: it warns and falls back to the
 * 50 MiB default. Only `0` (disable) or `>= MIN_LOG_MAX_BYTES` is accepted so a 1-byte cap can never
 * shred the disk. An accepted-but-too-small CLI value throws (the CLI is fail-closed on bad flags).
 */
export function resolveLogMaxBytes(cliValue: number | undefined, envRaw: string | undefined): LogMaxBytesResolution {
  if (cliValue !== undefined) {
    if (!(Number.isSafeInteger(cliValue) && (cliValue === 0 || cliValue >= MIN_LOG_MAX_BYTES))) {
      throw new Error(`Invalid log max bytes ${cliValue}; expected 0 or an integer >= ${MIN_LOG_MAX_BYTES}`);
    }
    return { maxBytes: cliValue };
  }
  const trimmed = typeof envRaw === 'string' ? envRaw.trim() : '';
  if (trimmed === '') return { maxBytes: DEFAULT_LOG_MAX_BYTES };
  const parsed = parseByteCountStrict(trimmed);
  if (parsed === null || !(parsed === 0 || parsed >= MIN_LOG_MAX_BYTES)) {
    return {
      maxBytes: DEFAULT_LOG_MAX_BYTES,
      warning: `Ignoring invalid ACP_LOG_MAX_BYTES=${JSON.stringify(envRaw)}; expected 0 or an integer >= ${MIN_LOG_MAX_BYTES}. Falling back to ${DEFAULT_LOG_MAX_BYTES} bytes (50 MiB).`,
    };
  }
  return { maxBytes: parsed };
}

function formatLocalDate(date: Date): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseLocalDateDayMs(dateStr: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day);
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }
  return Date.UTC(year, month - 1, day);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function uniqueArchivePath(logDir: string, baseName: string, ext: string): string {
  const candidate = path.join(logDir, `${baseName}${ext}`);
  if (!fs.existsSync(candidate)) return candidate;
  let seq = 1;
  while (true) {
    const numbered = path.join(logDir, `${baseName}.${seq}${ext}`);
    if (!fs.existsSync(numbered)) return numbered;
    seq += 1;
  }
}

function archiveRegularFileIfExists(
  logDir: string,
  linkName: string,
  prefix: string,
  ext: string,
  fallbackDate: Date,
): void {
  const fullPath = path.join(logDir, linkName);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return;
  if (stat.size === 0) {
    try {
      fs.unlinkSync(fullPath);
    } catch {}
    return;
  }
  const mtimeDate = stat.mtimeMs > 0 ? new Date(stat.mtimeMs) : fallbackDate;
  const dateStr = formatLocalDate(mtimeDate);
  const targetPath = uniqueArchivePath(logDir, `${prefix}-${dateStr}`, ext);
  try {
    fs.renameSync(fullPath, targetPath);
  } catch {}
}

function updateSymlink(logDir: string, linkName: string, targetBasename: string): void {
  const linkPath = path.join(logDir, linkName);
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(linkPath);
    }
  } catch {}
  try {
    fs.symlinkSync(targetBasename, linkPath);
  } catch {}
}

export function pruneExpiredLogs(
  logDir: string,
  prefix: string,
  retainDays: number,
  todayStr: string,
): string[] {
  if (retainDays <= 0) return [];
  const todayDayMs = parseLocalDateDayMs(todayStr);
  if (todayDayMs === null) return [];

  const pattern = new RegExp(
    `^${escapeRegExp(prefix)}-(\\d{4}-\\d{2}-\\d{2})(?:\\.\\d+)?(?:\\.err)?\\.log$`,
  );
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return removed;
  }
  for (const name of entries) {
    const match = pattern.exec(name);
    if (!match) continue;
    const fileDayMs = parseLocalDateDayMs(match[1]);
    if (fileDayMs === null) continue;
    const ageDays = Math.floor((todayDayMs - fileDayMs) / MS_PER_DAY);
    if (ageDays >= retainDays) {
      const target = path.join(logDir, name);
      try {
        fs.unlinkSync(target);
        removed.push(name);
      } catch {}
    }
  }
  return removed;
}

function toBuffer(chunk: string | Uint8Array, encoding?: BufferEncoding): Buffer {
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding ?? 'utf8');
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

function closeFdQuietly(fd: number | null): void {
  if (fd === null) return;
  try {
    fs.closeSync(fd);
  } catch {}
}

function writeAllSync(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error('Short write to rotated log file');
    offset += written;
  }
}

/**
 * Redirect process.stdout and process.stderr into daily rotated files under logDir,
 * maintaining `<prefix>.log` / `<prefix>.err.log` symlinks and pruning files >= retainDays old.
 *
 * Writes go through synchronous append descriptors so short-lived processes never lose
 * buffered output on `process.exit()`, and I/O failures degrade cleanly to the original
 * stdout/stderr instead of crashing the daemon with an unhandled stream error.
 */
export function installDailyLogRotation(options: DailyLogRotationOptions): DailyLogRotationHandle {
  const logDir = path.resolve(options.logDir);
  const prefix = options.prefix?.trim() || 'acp-service';
  const retainDays =
    typeof options.retainDays === 'number' && Number.isFinite(options.retainDays) && options.retainDays > 0
      ? Math.floor(options.retainDays)
      : DEFAULT_RETAIN_DAYS;
  const now = options.now ?? (() => new Date());
  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : 0;

  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);

  let lastWarning = '';
  const warnFallback = (context: string, error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    const key = `${context}:${detail}`;
    if (key === lastWarning) return;
    lastWarning = key;
    try {
      originalStderrWrite(`[log-rotation] ${context} (${detail}); falling back to stdio\n`);
    } catch {}
  };

  let activeDate = '';
  let outFd: number | null = null;
  let errFd: number | null = null;
  let outBytes = 0;
  let errBytes = 0;
  let closed = false;

  const fdSize = (fd: number): number => {
    try {
      return fs.fstatSync(fd).size;
    } catch {
      return 0;
    }
  };

  const openAppendFd = (filePath: string, label: string): number | null => {
    try {
      return fs.openSync(filePath, 'a');
    } catch (error) {
      warnFallback(`cannot open ${label} ${filePath}`, error);
      return null;
    }
  };

  const openForDate = (dateStr: string) => {
    const prevOut = outFd;
    const prevErr = errFd;

    try {
      fs.mkdirSync(logDir, { recursive: true });
    } catch (error) {
      warnFallback(`cannot prepare logDir ${logDir}`, error);
      activeDate = dateStr;
      outFd = null;
      errFd = null;
      outBytes = 0;
      errBytes = 0;
      closeFdQuietly(prevOut);
      closeFdQuietly(prevErr);
      return;
    }

    const outFile = `${prefix}-${dateStr}.log`;
    const errFile = `${prefix}-${dateStr}.err.log`;
    outFd = openAppendFd(path.join(logDir, outFile), 'stdout log');
    errFd = openAppendFd(path.join(logDir, errFile), 'stderr log');
    outBytes = outFd !== null ? fdSize(outFd) : 0;
    errBytes = errFd !== null ? fdSize(errFd) : 0;
    activeDate = dateStr;

    if (outFd !== null) updateSymlink(logDir, `${prefix}.log`, outFile);
    if (errFd !== null) updateSymlink(logDir, `${prefix}.err.log`, errFile);

    closeFdQuietly(prevOut);
    closeFdQuietly(prevErr);

    pruneExpiredLogs(logDir, prefix, retainDays, dateStr);
  };

  const initialDate = now();
  try {
    fs.mkdirSync(logDir, { recursive: true });
    archiveRegularFileIfExists(logDir, `${prefix}.log`, prefix, '.log', initialDate);
    archiveRegularFileIfExists(logDir, `${prefix}.err.log`, prefix, '.err.log', initialDate);
  } catch (error) {
    warnFallback(`cannot initialize logDir ${logDir}`, error);
  }

  const rotateIfNeeded = () => {
    if (closed) return;
    const todayStr = formatLocalDate(now());
    if (todayStr !== activeDate) {
      openForDate(todayStr);
    }
  };

  openForDate(formatLocalDate(initialDate));

  // Rotate a single channel into a same-day numbered fragment when the next write would exceed
  // maxBytes. The `current > 0` guard means a single line larger than maxBytes is written once into
  // an empty active file (no rotation, no infinite loop); a later write then triggers rotation.
  const rotateBySize = (channel: 'stdout' | 'stderr', incomingLength: number): void => {
    if (closed || maxBytes <= 0) return;
    const current = channel === 'stdout' ? outBytes : errBytes;
    if (!(current > 0 && current + incomingLength > maxBytes)) return;
    const ext = channel === 'stdout' ? '.log' : '.err.log';
    const label = channel === 'stdout' ? 'stdout log' : 'stderr log';
    const activeFile = `${prefix}-${activeDate}${ext}`;
    const linkName = channel === 'stdout' ? `${prefix}.log` : `${prefix}.err.log`;
    closeFdQuietly(channel === 'stdout' ? outFd : errFd);
    if (channel === 'stdout') outFd = null;
    else errFd = null;
    const archivePath = uniqueArchivePath(logDir, `${prefix}-${activeDate}`, ext);
    try {
      fs.renameSync(path.join(logDir, activeFile), archivePath);
    } catch (error) {
      warnFallback(`cannot rotate ${activeFile}`, error);
    }
    const newFd = openAppendFd(path.join(logDir, activeFile), label);
    if (channel === 'stdout') {
      outFd = newFd;
      outBytes = newFd !== null ? fdSize(newFd) : 0;
    } else {
      errFd = newFd;
      errBytes = newFd !== null ? fdSize(newFd) : 0;
    }
    if (newFd !== null) updateSymlink(logDir, linkName, activeFile);
  };

  const writeChannel = (
    channel: 'stdout' | 'stderr',
    label: string,
    fallback: typeof originalStdoutWrite,
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    const encoding = typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined;
    const cb = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    const buffer = toBuffer(chunk, encoding);
    rotateBySize(channel, buffer.length);
    const fd = channel === 'stdout' ? outFd : errFd;
    if (fd === null) {
      return fallback(chunk, encodingOrCallback as never, callback as never);
    }
    try {
      writeAllSync(fd, buffer);
      if (channel === 'stdout') outBytes += buffer.length;
      else errBytes += buffer.length;
      cb?.(null);
      return true;
    } catch (error) {
      closeFdQuietly(fd);
      if (channel === 'stdout') outFd = null;
      else errFd = null;
      warnFallback(`write failed on ${label}`, error);
      return fallback(chunk, encodingOrCallback as never, callback as never);
    }
  };

  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    if (closed) {
      return originalStdoutWrite(chunk, encodingOrCallback as never, callback as never);
    }
    rotateIfNeeded();
    return writeChannel('stdout', 'stdout log', originalStdoutWrite, chunk, encodingOrCallback, callback);
  }) as typeof process.stdout.write;

  process.stderr.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    if (closed) {
      return originalStderrWrite(chunk, encodingOrCallback as never, callback as never);
    }
    rotateIfNeeded();
    return writeChannel('stderr', 'stderr log', originalStderrWrite, chunk, encodingOrCallback, callback);
  }) as typeof process.stderr.write;

  const closeSync = (): void => {
    if (closed) return;
    closed = true;
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    const prevOut = outFd;
    const prevErr = errFd;
    outFd = null;
    errFd = null;
    outBytes = 0;
    errBytes = 0;
    closeFdQuietly(prevOut);
    closeFdQuietly(prevErr);
  };

  const close = (): Promise<void> => {
    closeSync();
    return Promise.resolve();
  };

  return {
    currentDate: () => activeDate,
    rotateIfNeeded,
    closeSync,
    close,
  };
}
