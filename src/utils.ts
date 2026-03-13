/**
 * Utilities: logger, mutex, debounced flush.
 */

// ── Logger ───────────────────────────────────────────────────

type Level = 'debug' | 'info' | 'warn' | 'error';
const RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
let _level: Level = 'info';

export function setLogLevel(level: Level) {
  _level = level;
}

function ts(): string {
  const d = new Date();
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}:${d.getSeconds().toString().padStart(2, '0')}`;
}

export function logger(module: string) {
  const emit = (level: Level, msg: string) => {
    if (RANK[level] < RANK[_level]) return;
    const tag = level.toUpperCase().padEnd(5);
    const line = `[${ts()}] ${tag} [${module}] ${msg}`;
    level === 'error' || level === 'warn' ? console.error(line) : console.log(line);
  };
  return {
    debug: (msg: string) => emit('debug', msg),
    info: (msg: string) => emit('info', msg),
    warn: (msg: string) => emit('warn', msg),
    error: (msg: string) => emit('error', msg),
  };
}

// ── Mutex ────────────────────────────────────────────────────

export class Mutex {
  private _waiters: Array<() => void> = [];
  private _held = false;

  async acquire(): Promise<void> {
    if (!this._held) {
      this._held = true;
      return;
    }
    return new Promise<void>((resolve) => this._waiters.push(resolve));
  }

  release(): void {
    const next = this._waiters.shift();
    if (next) next();
    else this._held = false;
  }
}

// ── Debounced flush ──────────────────────────────────────────

export function debouncedFlush(fn: () => void, delayMs: number): () => void {
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      fn();
    }, delayMs);
  };
}
