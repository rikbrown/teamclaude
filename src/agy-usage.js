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
import { MAX_PROBE_SECONDS } from './config-ops.js';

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
/** @typedef {{ name: string, readAt: number|null, lastError: string|null, groups: AgyGroup[] }} AgyStatus */
/** @typedef {{ intervalSeconds: number, accounts: AgyEntry[], groups?: string[] }} AgySettings */

export const AGY_USAGE_DEFAULT_INTERVAL_SECONDS = 300;
export const AGY_USAGE_MIN_INTERVAL_SECONDS = 60;

/**
 * `config.agyUsage`, the watch-only Antigravity readings,
 * checked and filled in. null when the key is absent: the feature is off.
 * Throws with the reason on a value it cannot use.
 *
 *   {}  →  one entry named "agy" running `agy usage --json` every 300 s
 *   groups: ["Gemini Models"]  →  show only the quota groups agy prints with these names
 *
 * @param {unknown} raw
 * @returns {AgySettings|null}
 */
export function resolveAgyUsageConfig(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('agyUsage must be an object');
  const { intervalSeconds = AGY_USAGE_DEFAULT_INTERVAL_SECONDS, accounts, groups = null } = /** @type {Record<string, any>} */ (raw);
  if (typeof intervalSeconds !== 'number' || !Number.isFinite(intervalSeconds) || intervalSeconds < AGY_USAGE_MIN_INTERVAL_SECONDS || intervalSeconds > MAX_PROBE_SECONDS) {
    throw new Error(`agyUsage.intervalSeconds must be a number of seconds from ${AGY_USAGE_MIN_INTERVAL_SECONDS} to ${MAX_PROBE_SECONDS} (7 days)`);
  }
  if (groups !== null && (!Array.isArray(groups) || groups.length === 0 || !groups.every(g => typeof g === 'string' && g.trim()))) {
    throw new Error('agyUsage.groups must be a non-empty list of quota group names, like ["Gemini Models"]');
  }
  const shown = groups ? { groups: [...groups] } : {};
  if (accounts === undefined) {
    return { intervalSeconds, accounts: [{ name: AGY_DEFAULT_NAME, command: [...AGY_DEFAULT_COMMAND] }], ...shown };
  }
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Error('agyUsage.accounts must be a non-empty list');
  const names = new Set();
  const entries = accounts.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`agyUsage.accounts[${i}] must be an object`);
    const { name = AGY_DEFAULT_NAME, command = AGY_DEFAULT_COMMAND } = entry;
    if (typeof name !== 'string' || !name.trim()) throw new Error(`agyUsage.accounts[${i}].name must be a non-empty string`);
    if (names.has(name)) throw new Error(`agyUsage.accounts[${i}].name "${name}" is used twice`);
    names.add(name);
    if (!Array.isArray(command) || command.length === 0 || !command.every(part => typeof part === 'string' && part.length > 0)) {
      throw new Error(`agyUsage.accounts[${i}].command must be a list of non-empty strings, like ["agy", "usage", "--json"]`);
    }
    return { name, command: [...command] };
  });
  return { intervalSeconds, accounts: entries, ...shown };
}

/** @param {unknown} value */
function nameOf(value) {
  return (typeof value === 'string' && safeLine(value, NAME_MAX)) || '?';
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function dateOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? value : null;
}

/** @param {unknown} raw @returns {AgyWindow|null} */
function sanitizeWindow(raw) {
  if (!isRecord(raw) || typeof raw.utilization !== 'number' || !Number.isFinite(raw.utilization)) return null;
  return { utilization: Math.max(0, Math.min(1, raw.utilization)), resetAt: dateOf(raw.resetAt) };
}

/** A status list fit to draw, including when it came off the wire.
 * @param {unknown} raw
 * @returns {AgyStatus[]}
 */
export function sanitizeAgyUsage(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map(entry => ({
    name: nameOf(entry.name),
    readAt: dateOf(entry.readAt),
    lastError: typeof entry.lastError === 'string' ? safeLine(entry.lastError, ERROR_MAX) || null : null,
    groups: Array.isArray(entry.groups) ? entry.groups.filter(isRecord).map(group => ({
      name: nameOf(group.name),
      fiveHour: sanitizeWindow(group.fiveHour),
      weekly: sanitizeWindow(group.weekly),
    })) : [],
  }));
}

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
 * The quota groups in `agy usage --json` output. Skips odd groups and buckets,
 * but throws on an error status or if no usable buckets remain.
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
    const reading = { name: nameOf(group.name), fiveHour: null, weekly: null };
    for (const bucket of group.buckets) {
      const slot = bucket?.window === '5h' ? 'fiveHour' : bucket?.window === 'weekly' ? 'weekly' : null;
      if (!slot || reading[slot]) continue;
      reading[slot] = windowOf(bucket);
    }
    if (reading.fiveHour || reading.weekly) out.push(reading);
  }
  if (!out.length) throw new Error('agy output has no usable quota buckets');
  return { groups: out };
}

/**
 * The reason a run failed, in one short line.
 * @param {any} err
 * @param {string|Buffer} stderr
 * @param {string} program
 * @param {number} timeoutMs
 */
function runError(err, stderr, program, timeoutMs) {
  if (err?.code === 'ENOENT') return `command not found: ${program}`;
  if (err?.killed || err?.code === 'ETIMEDOUT') return `${program} timed out after ${Math.round(timeoutMs / 1000)}s`;
  if (err?.name === 'AbortError') return `${program} was stopped`;
  if (typeof err?.code === 'number') {
    const detail = safeLine(String(stderr || ''), ERROR_MAX);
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
      (/** @type {any} */ err, /** @type {string|Buffer} */ stdout, /** @type {string|Buffer} */ stderr) => {
        if (err) { reject(new Error(runError(err, stderr, program, timeoutMs))); return; }
        try { resolve(parseAgyUsage(String(stdout))); } catch (e) { reject(e); }
      });
  });
}

/**
 * The groups that `agyUsage.groups` lets through, by name with case ignored; all of them when it is unset.
 * @param {AgyGroup[]} groups
 * @param {string[]|undefined} names
 */
function shownGroups(groups, names) {
  if (!names) return groups;
  const wanted = new Set(names.map(n => n.trim().toLowerCase()));
  return groups.filter(g => wanted.has(g.name.trim().toLowerCase()));
}

/**
 * Polls each entry on an interval, one at a time, and keeps the last good
 * reading. A failed poll keeps the reading it had (its `readAt` says how old it
 * is) and records the error. The timer is unref'd, so it never keeps the
 * process alive.
 */
export class AgyUsagePoller {
  /**
   * @param {AgySettings} settings  resolved by resolveAgyUsageConfig
   * @param {{ run?: (entry: AgyEntry, opts: { signal: AbortSignal }) => Promise<AgyReading>, now?: () => number }} [opts]
   */
  constructor(settings, { run = runAgyUsage, now = Date.now } = {}) {
    this._run = run;
    this._now = now;
    /** @type {Map<string, AgyStatus>} */
    this._states = new Map();
    /** @type {ReturnType<typeof setTimeout>|null} */
    this._timer = null;
    /** @type {AbortController|null} */
    this._abort = null;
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
    return this.poll();
  }

  /** Stop polling and cut short a run in flight. */
  stop() {
    this._stopped = true;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._again = false;
    this._abort?.abort();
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
    this._abort?.abort();
    if (!this._stopped) void this.poll();
  }

  /** One pass over every entry, in order. A pass asked for while one runs follows it. */
  poll() {
    if (this._stopped) return Promise.resolve();
    if (this._cycle) { this._again = true; return this._cycle; }
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    // Set _cycle before any command can run. A reload or restart waits for
    // the aborted command to settle, then reads only the latest settings.
    this._cycle = Promise.resolve().then(async () => {
      try {
        while (!this._stopped) {
          this._again = false;
          const { signal } = this._abort = new AbortController();
          const states = this._states;
          for (const entry of this.settings.accounts) {
            if (signal.aborted) break;
            const state = states.get(entry.name);
            if (!state) continue;
            try {
              const reading = await this._run(entry, { signal });
              if (signal.aborted) break;
              const groups = shownGroups(reading.groups, this.settings.groups);
              if (!groups.length) throw new Error(`agy printed no quota group named ${this.settings.groups?.join(', ')}`);
              state.groups = groups;
              state.readAt = this._now();
              state.lastError = null;
            } catch (err) {
              if (signal.aborted) break;
              state.lastError = err instanceof Error ? err.message : String(err);
            }
          }
          if (!this._again) break;
        }
      } finally {
        this._cycle = null;
        this._abort = null;
        if (!this._stopped) {
          this._timer = setTimeout(() => { void this.poll(); }, this.settings.intervalSeconds * 1000);
          this._timer.unref?.();
        }
      }
    });
    return this._cycle;
  }

  /** @returns {AgyStatus[]} the entries in config order, copied and fit to draw */
  status() {
    return sanitizeAgyUsage([...this._states.values()]);
  }
}
