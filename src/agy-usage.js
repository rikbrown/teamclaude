// Watch-only Google Antigravity quota, read by running the agy CLI.
//
// Google's terms bar using Antigravity sign-in tokens in any other software, so
// this module never reads or handles that login. It runs the unmodified `agy`
// CLI (`agy usage --json`, which spends no tokens) and parses what it prints.
// The readings are shown beside the accounts and nothing else: they are not
// accounts, no request is ever routed to Google, and nothing here feeds
// rotation, forecasts or fallback.

import { execFile } from 'node:child_process';
import { safeLine } from './safe-text.js';

export const AGY_DEFAULT_COMMAND = Object.freeze(['agy', 'usage', '--json']);
export const AGY_DEFAULT_NAME = 'agy';

// The output is a few KiB; a command that prints far more is not agy.
const MAX_OUTPUT_BYTES = 1024 * 1024;
const NAME_MAX = 64;
const ERROR_MAX = 200;

/** @typedef {{ utilization: number, resetAt: number|null }} AgyWindow */
/** @typedef {{ name: string, fiveHour: AgyWindow|null, weekly: AgyWindow|null }} AgyGroup */
/** @typedef {{ groups: AgyGroup[] }} AgyReading */
/** @typedef {{ name: string, command: string[] }} AgyEntry */

/**
 * One bucket as a window reading, or null when it cannot be read.
 * @param {any} bucket
 * @returns {AgyWindow|null}
 */
function windowOf(bucket) {
  const remaining = bucket?.remaining_fraction;
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return null;
  const left = Math.max(0, Math.min(1, remaining));
  // No reset time means the window has not started yet: nothing to count down.
  const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
  return { utilization: 1 - left, resetAt: Number.isFinite(reset) ? reset : null };
}

/**
 * The quota groups in `agy usage --json` output. Throws on an error status or
 * output that is not that shape; a single odd bucket or group is skipped.
 * @param {string|object} json  the command's stdout, or it already parsed
 * @returns {AgyReading}
 */
export function parseAgyUsage(json) {
  /** @type {any} */
  let data;
  if (typeof json === 'string') {
    try { data = JSON.parse(json); } catch { throw new Error('agy printed output that is not JSON'); }
  } else {
    data = json;
  }
  if (!data || typeof data !== 'object') throw new Error('agy printed output that is not a JSON object');
  if (data.status !== 'SUCCESS') throw new Error(`agy reported status ${safeLine(String(data.status ?? 'missing'), 40)}`);
  const groups = data.command?.data?.groups;
  if (!Array.isArray(groups)) throw new Error('agy output has no quota groups');
  /** @type {AgyGroup[]} */
  const out = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.buckets)) continue;
    /** @type {AgyGroup} */
    const reading = { name: safeLine(group.name, NAME_MAX) || '?', fiveHour: null, weekly: null };
    for (const bucket of group.buckets) {
      const slot = bucket?.window === '5h' ? 'fiveHour' : bucket?.window === 'weekly' ? 'weekly' : null;
      if (!slot || reading[slot]) continue;
      reading[slot] = windowOf(bucket);
    }
    if (reading.fiveHour || reading.weekly) out.push(reading);
  }
  return { groups: out };
}

/**
 * The reason a run failed, in one short line.
 * @param {any} err
 * @param {string} program
 * @param {number} timeoutMs
 */
function runError(err, program, timeoutMs) {
  if (err?.code === 'ENOENT') return `command not found: ${program}`;
  if (err?.killed || err?.code === 'ETIMEDOUT') return `${program} timed out after ${Math.round(timeoutMs / 1000)}s`;
  if (err?.name === 'AbortError') return `${program} was stopped`;
  if (typeof err?.code === 'number') {
    const detail = safeLine(String(err.stderr || ''), ERROR_MAX).trim();
    return `${program} exited with code ${err.code}${detail ? `: ${detail}` : ''}`;
  }
  return safeLine(err?.message || String(err), ERROR_MAX);
}

/**
 * Run an entry's command (argv, no shell) and parse what it prints.
 * @param {AgyEntry} entry
 * @param {{ execFileImpl?: Function, timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<AgyReading>}
 */
export function runAgyUsage(entry, { execFileImpl = execFile, timeoutMs = 30_000, signal } = {}) {
  const [program, ...args] = entry.command?.length ? entry.command : AGY_DEFAULT_COMMAND;
  return new Promise((resolve, reject) => {
    execFileImpl(program, args, { timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, signal },
      (/** @type {any} */ err, /** @type {string|Buffer} */ stdout) => {
        if (err) { reject(new Error(runError(err, program, timeoutMs))); return; }
        try { resolve(parseAgyUsage(String(stdout))); } catch (e) { reject(e); }
      });
  });
}

/**
 * @typedef {{ name: string, readAt: number|null, lastError: string|null, groups: AgyGroup[] }} AgyStatus
 * @typedef {{ intervalSeconds: number, accounts: AgyEntry[] }} AgySettings
 */

/**
 * Polls each entry on an interval, one at a time, and keeps the last good
 * reading. A failed poll keeps the reading it had (its `readAt` says how old it
 * is) and records the error. The timer is unref'd, so it never keeps the
 * process alive.
 */
export class AgyUsagePoller {
  /**
   * @param {AgySettings} settings  resolved by resolveAgyUsageConfig (config.js)
   * @param {{ run?: (entry: AgyEntry, opts: { signal: AbortSignal }) => Promise<AgyReading>, now?: () => number }} [opts]
   */
  constructor(settings, { run = runAgyUsage, now = Date.now } = {}) {
    this._run = run;
    this._now = now;
    /** @type {Map<string, AgyStatus>} */
    this._states = new Map();
    /** @type {ReturnType<typeof setTimeout>|null} */
    this._timer = null;
    this._abort = new AbortController();
    this._stopped = true;
    /** @type {Promise<void>|null} */
    this._cycle = null;
    this._again = false;
    /** @type {Map<string, string>} entry name → its command, to tell a changed entry from a kept one */
    this._commands = new Map();
    this.settings = settings;
    this._sync();
  }

  /** Keep the states of entries still listed (by name and command), drop the rest. */
  _sync() {
    const old = this._states;
    this._states = new Map();
    for (const entry of this.settings.accounts) {
      const prev = old.get(entry.name);
      const same = prev && this._commands.get(entry.name) === entry.command.join('\0');
      this._states.set(entry.name, same && prev ? prev : { name: entry.name, readAt: null, lastError: null, groups: [] });
    }
    this._commands = new Map(this.settings.accounts.map(e => [e.name, e.command.join('\0')]));
  }

  /** Start polling: the first poll now, then one per interval. */
  start() {
    this._stopped = false;
    this._abort = new AbortController();
    return this.poll();
  }

  /** Stop polling and cut short a run in flight. */
  stop() {
    this._stopped = true;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._abort.abort();
  }

  /**
   * New settings from a reload. An unchanged block keeps its schedule; a
   * changed one polls again at once.
   * @param {AgySettings} settings
   */
  configure(settings) {
    if (JSON.stringify(settings) === JSON.stringify(this.settings)) return;
    this.settings = settings;
    this._sync();
    if (!this._stopped) void this.poll();
  }

  /** One pass over every entry, in order. A pass asked for while one runs follows it. */
  poll() {
    if (this._cycle) { this._again = true; return this._cycle; }
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._cycle = (async () => {
      do {
        this._again = false;
        for (const entry of this.settings.accounts) {
          if (this._stopped) return;
          const state = this._states.get(entry.name);
          if (!state) continue;
          try {
            const reading = await this._run(entry, { signal: this._abort.signal });
            state.groups = reading.groups;
            state.readAt = this._now();
            state.lastError = null;
          } catch (err) {
            state.lastError = safeLine(err instanceof Error ? err.message : String(err), ERROR_MAX);
          }
        }
      } while (this._again && !this._stopped);
    })().finally(() => {
      this._cycle = null;
      if (this._stopped) return;
      this._timer = setTimeout(() => { void this.poll(); }, this.settings.intervalSeconds * 1000);
      this._timer.unref?.();
    });
    return this._cycle;
  }

  /** @returns {AgyStatus[]} the entries in config order, copied */
  status() {
    return [...this._states.values()].map(s => ({ name: s.name, readAt: s.readAt, lastError: s.lastError, groups: s.groups.map(g => ({ ...g })) }));
  }
}
