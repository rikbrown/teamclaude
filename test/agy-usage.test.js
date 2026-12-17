import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyUsage, runAgyUsage, AgyUsagePoller, resolveAgyUsageConfig } from '../src/agy-usage.js';
import { renderStatus } from '../src/status-renderer.js';
import { RemoteControl, createAttachSession } from '../src/tui-remote.js';
import { fitLine, TUI } from '../src/tui.js';

// `agy usage --json` from agy 1.5.30, as printed.
const FIXTURE = "{\"conversation_id\":\"\",\"status\":\"SUCCESS\",\"response\":\"Gemini Models\\tWeekly Limit Remaining\\t50%\\t2026-12-17T18:54:23Z\\nGemini Models\\tFive Hour Limit Remaining\\t95%\\t2026-12-14T20:18:38Z\\nClaude and GPT models\\tWeekly Limit Remaining\\t100%\\t\\nClaude and GPT models\\tFive Hour Limit Remaining\\t100%\\t\\n\",\"duration_seconds\":0,\"num_turns\":0,\"usage\":{\"input_tokens\":0,\"output_tokens\":0,\"thinking_tokens\":0,\"cache_read_tokens\":0,\"total_tokens\":0},\"command\":{\"name\":\"usage\",\"data\":{\"description\":\"Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.\",\"groups\":[{\"name\":\"Gemini Models\",\"description\":\"Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)\",\"buckets\":[{\"id\":\"gemini-weekly\",\"name\":\"Weekly Limit Remaining\",\"description\":\"You have used some of your weekly limit, it will fully refresh in 3 days, 1 hour.\",\"window\":\"weekly\",\"remaining_fraction\":0.49962761998176575,\"reset_time\":\"2026-12-17T18:54:23Z\"},{\"id\":\"gemini-5h\",\"name\":\"Five Hour Limit Remaining\",\"description\":\"You have used some of your 5-hour limit, it will fully refresh in 3 hours, 22 minutes.\",\"window\":\"5h\",\"remaining_fraction\":0.9539399743080139,\"reset_time\":\"2026-12-14T20:18:38Z\"}]},{\"name\":\"Claude and GPT models\",\"description\":\"Models within this group: Claude Opus 5.5, Claude Sonnet 5.5\",\"buckets\":[{\"id\":\"3p-weekly\",\"name\":\"Weekly Limit Remaining\",\"window\":\"weekly\",\"remaining_fraction\":1},{\"id\":\"3p-5h\",\"name\":\"Five Hour Limit Remaining\",\"window\":\"5h\",\"remaining_fraction\":1}]}]}}}";

const close = (/** @type {number} */ a, /** @type {number} */ b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

test('parseAgyUsage reads each group\'s 5-hour and weekly windows', () => {
  const { groups } = parseAgyUsage(FIXTURE);
  assert.deepEqual(groups.map(g => g.name), ['Gemini Models', 'Claude and GPT models']);
  const [gemini, other] = groups;
  close(gemini.fiveHour?.utilization ?? NaN, 1 - 0.9539399743080139);
  assert.equal(gemini.fiveHour?.resetAt, Date.parse('2026-12-14T20:18:38Z'));
  close(gemini.weekly?.utilization ?? NaN, 1 - 0.49962761998176575);
  assert.equal(gemini.weekly?.resetAt, Date.parse('2026-12-17T18:54:23Z'));
  // A bucket with no reset_time has not started: no countdown.
  assert.deepEqual(other.fiveHour, { utilization: 0, resetAt: null });
  assert.deepEqual(other.weekly, { utilization: 0, resetAt: null });
});

test('parseAgyUsage skips an odd bucket and keeps the rest', () => {
  const data = JSON.parse(FIXTURE);
  data.command.data.groups[0].buckets.push({ id: 'x', window: 'monthly', remaining_fraction: 0.1 });
  data.command.data.groups[0].buckets[1].remaining_fraction = 'lots';
  const [gemini] = parseAgyUsage(data).groups;
  assert.equal(gemini.fiveHour, null);
  close(gemini.weekly?.utilization ?? NaN, 1 - 0.49962761998176575);
});

test('parseAgyUsage throws on an error status and on garbage', () => {
  assert.throws(() => parseAgyUsage(JSON.stringify({ status: 'ERROR', command: {} })), /status ERROR/);
  assert.throws(() => parseAgyUsage('not json {'), /not JSON/);
  assert.throws(() => parseAgyUsage('[1,2]'), /status/);
  assert.throws(() => parseAgyUsage(JSON.stringify({ status: 'SUCCESS' })), /no quota groups/);
});

test('parseAgyUsage rejects success without a usable quota bucket', () => {
  for (const groups of [[], [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining: 0.1 }] }]]) {
    assert.throws(() => parseAgyUsage({ status: 'SUCCESS', command: { data: { groups } } }), /no usable quota buckets/);
  }
});

/** An execFile stand-in that records its call and passes the callback's three arguments. */
function fakeExecFile(/** @type {any} */ err, stdout = '', stderr = '') {
  /** @type {any[]} */
  const calls = [];
  const impl = (/** @type {string} */ file, /** @type {string[]} */ args, /** @type {any} */ opts, /** @type {Function} */ cb) => {
    calls.push({ file, args, opts });
    void Promise.resolve().then(() => cb(err, stdout, stderr));
  };
  return { impl, calls };
}

test('runAgyUsage runs the entry\'s argv with no shell and parses the output', async () => {
  const { impl, calls } = fakeExecFile(null, FIXTURE);
  const reading = await runAgyUsage({ name: 'work', command: ['ssh', 'box', 'agy', 'usage', '--json'] }, { execFileImpl: impl, timeoutMs: 1234 });
  assert.equal(reading.groups.length, 2);
  assert.equal(calls[0].file, 'ssh');
  assert.deepEqual(calls[0].args, ['box', 'agy', 'usage', '--json']);
  assert.equal(calls[0].opts.timeout, 1234);
  assert.equal(calls[0].opts.shell, undefined);
});

test('runAgyUsage throws a clear error on a non-zero exit', async () => {
  const err = Object.assign(new Error('Command failed'), { code: 2 });
  const { impl } = fakeExecFile(err, '', 'not signed in\n');
  await assert.rejects(runAgyUsage({ name: 'agy', command: ['agy', 'usage', '--json'] }, { execFileImpl: impl }), /agy exited with code 2: not signed in/);
});

test('runAgyUsage throws a clear error on a timeout', async () => {
  const err = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null });
  const { impl } = fakeExecFile(err);
  await assert.rejects(runAgyUsage({ name: 'agy', command: ['agy', 'usage', '--json'] }, { execFileImpl: impl, timeoutMs: 30_000 }), /agy timed out after 30s/);
});

test('runAgyUsage rejects output with an error status', async () => {
  const { impl } = fakeExecFile(null, JSON.stringify({ status: 'FAILED' }));
  await assert.rejects(runAgyUsage({ name: 'agy', command: ['agy'] }, { execFileImpl: impl }), /status FAILED/);
});

test('resolveAgyUsageConfig: absent is off, {} is one default entry', () => {
  assert.equal(resolveAgyUsageConfig(undefined), null);
  assert.equal(resolveAgyUsageConfig(null), null);
  assert.deepEqual(resolveAgyUsageConfig({}), { intervalSeconds: 300, accounts: [{ name: 'agy', command: ['agy', 'usage', '--json'] }] });
});

test('resolveAgyUsageConfig: a full block', () => {
  const got = resolveAgyUsageConfig({
    intervalSeconds: 120,
    accounts: [{ name: 'personal' }, { name: 'work', command: ['ssh', 'box', 'agy', 'usage', '--json'] }],
  });
  assert.deepEqual(got, {
    intervalSeconds: 120,
    accounts: [
      { name: 'personal', command: ['agy', 'usage', '--json'] },
      { name: 'work', command: ['ssh', 'box', 'agy', 'usage', '--json'] },
    ],
  });
});

test('resolveAgyUsageConfig accepts at most seven days between polls', () => {
  const sevenDays = 7 * 24 * 60 * 60;
  assert.equal(resolveAgyUsageConfig({ intervalSeconds: sevenDays }).intervalSeconds, sevenDays);
  assert.throws(() => resolveAgyUsageConfig({ intervalSeconds: sevenDays + 1 }), /intervalSeconds/);
});

test('resolveAgyUsageConfig: bad values throw with the key named', () => {
  assert.throws(() => resolveAgyUsageConfig({ intervalSeconds: 59 }), /intervalSeconds/);
  assert.throws(() => resolveAgyUsageConfig({ intervalSeconds: '300' }), /intervalSeconds/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a', command: 'agy usage --json' }] }), /command/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a', command: ['agy', 3] }] }), /command/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a', command: [] }] }), /command/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [] }), /accounts/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a' }, { name: 'a' }] }), /twice/);
  assert.throws(() => resolveAgyUsageConfig([]), /object/);
  assert.throws(() => resolveAgyUsageConfig({ groups: [] }), /groups/);
  assert.throws(() => resolveAgyUsageConfig({ groups: 'Gemini Models' }), /groups/);
  assert.throws(() => resolveAgyUsageConfig({ groups: [' '] }), /groups/);
});

test('resolveAgyUsageConfig keeps a groups list', () => {
  assert.deepEqual(resolveAgyUsageConfig({ groups: ['Gemini Models'] }).groups, ['Gemini Models']);
  assert.equal('groups' in resolveAgyUsageConfig({}), false);
});

test('the poller shows only the groups agyUsage.groups names, with case ignored', async () => {
  const poller = new AgyUsagePoller(resolveAgyUsageConfig({ groups: ['gemini models'] }), { run: async () => parseAgyUsage(FIXTURE) });
  try {
    await poller.start();
    assert.deepEqual(poller.status()[0].groups.map(g => g.name), ['Gemini Models']);
  } finally {
    poller.stop();
  }
});

test('the poller records an error when agyUsage.groups matches no group', async () => {
  const poller = new AgyUsagePoller(resolveAgyUsageConfig({ groups: ['Nope'] }), { run: async () => parseAgyUsage(FIXTURE) });
  try {
    await poller.start();
    const [entry] = poller.status();
    assert.match(entry.lastError, /no quota group named Nope/);
    assert.equal(entry.readAt, null);
  } finally {
    poller.stop();
  }
});

test('the poller keeps the last good reading on a failed poll and records the error', async () => {
  const good = parseAgyUsage(FIXTURE);
  /** @type {Array<() => Promise<any>>} */
  const answers = [async () => good, async () => parseAgyUsage({ status: 'SUCCESS', command: { data: { groups: [] } } })];
  let clock = 1000;
  const poller = new AgyUsagePoller(
    { intervalSeconds: 300, accounts: [{ name: 'personal', command: ['agy', 'usage', '--json'] }] },
    { run: () => /** @type {() => Promise<any>} */ (answers.shift())(), now: () => clock },
  );
  try {
    await poller.start();
    assert.deepEqual(poller.status(), [{ name: 'personal', readAt: 1000, lastError: null, groups: good.groups }]);
    clock = 2000;
    await poller.poll();
    const [entry] = poller.status();
    assert.match(entry.lastError, /no usable quota buckets/);
    assert.equal(entry.readAt, 1000);
    assert.deepEqual(entry.groups, good.groups);
  } finally {
    poller.stop();
  }
});

test('the poller reads entries one after the other, in order', async () => {
  /** @type {string[]} */
  const seen = [];
  let inFlight = 0;
  const poller = new AgyUsagePoller(
    { intervalSeconds: 300, accounts: [{ name: 'a', command: ['agy'] }, { name: 'b', command: ['agy'] }] },
    {
      run: async entry => {
        inFlight++;
        assert.equal(inFlight, 1);
        seen.push(entry.name);
        await Promise.resolve();
        inFlight--;
        return { groups: [] };
      },
    },
  );
  try {
    await poller.start();
    assert.deepEqual(seen, ['a', 'b']);
  } finally {
    poller.stop();
  }
});

test('a reload aborts entry A and never runs the old command for entry B', async t => {
  const entryA = { name: 'A', command: ['a'] };
  const settings = command => ({ intervalSeconds: 300, accounts: [entryA, { name: 'B', command: [command] }] });
  const seen = [];
  const good = parseAgyUsage(FIXTURE);
  let finishOld, oldSignal, beforeFresh;
  const old = new Promise(resolve => { finishOld = resolve; });
  const poller = new AgyUsagePoller(settings('b-old'), {
    now: () => 1000,
    run: async (entry, { signal }) => {
      seen.push(entry.command[0]);
      if (seen.length === 1) { oldSignal = signal; return old; }
      if (seen.length === 2) beforeFresh = poller.status();
      return good;
    },
  });
  t.after(() => { poller.stop(); finishOld(good); });
  const first = poller.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, ['a']);
  poller.configure(settings('b-new'));
  assert.equal(oldSignal.aborted, true);
  // Simulate a command that still returns a reading after cancellation.
  finishOld(good);
  await first;
  assert.deepEqual(seen, ['a', 'a', 'b-new']);
  assert.deepEqual(beforeFresh, ['A', 'B'].map(name => ({ name, readAt: null, lastError: null, groups: [] })));
  assert.deepEqual(poller.status()[1], { name: 'B', readAt: 1000, lastError: null, groups: good.groups });
});

test('stop and restart do not lose the in-flight controller or store an abort as an error', async t => {
  const signals = [];
  const good = parseAgyUsage(FIXTURE);
  let rejectOld, beforeRestart;
  const old = new Promise((resolve, reject) => { rejectOld = reject; });
  const poller = new AgyUsagePoller(resolveAgyUsageConfig({}), {
    run: async (_entry, { signal }) => {
      signals.push(signal);
      if (signals.length === 1) return old;
      beforeRestart = poller.status()[0];
      return good;
    },
  });
  t.after(() => { poller.stop(); rejectOld(new Error('aborted')); });
  const first = poller.start();
  await new Promise(resolve => setImmediate(resolve));
  void poller.start(); // A second start must not replace the live controller.
  poller.stop();
  const restarted = poller.start();
  assert.equal(signals[0].aborted, true);
  rejectOld(new Error('aborted'));
  await Promise.all([first, restarted]);
  assert.deepEqual(beforeRestart, { name: 'agy', readAt: null, lastError: null, groups: [] });
  assert.equal(signals.length, 2);
  assert.equal(signals[1].aborted, false);
  assert.deepEqual(poller.status()[0].groups, good.groups);
});

test('renderStatus lists the readings in a watch-only section', () => {
  const now = Date.parse('2026-12-14T17:00:00Z');
  const { groups } = parseAgyUsage(FIXTURE);
  const out = renderStatus({ accounts: [], agyUsage: [{ name: 'personal', readAt: now - 60_000, lastError: 'agy timed out after 30s', groups }] }, { color: false, now });
  assert.match(out, /Watch-only · Antigravity \(agy\)/);
  assert.match(out, /personal · read 1m ago/);
  assert.match(out, /⚠ agy timed out after 30s/);
  assert.match(out, /5h .* 4\.6% reset 3h19m/);
  assert.match(out, /7d .* 50% reset 3d1h/);
});

const plain = (/** @type {string} */ line) => line.replace(/\x1b\[[0-9;]*m/g, '');

test('the TUI keeps the full percentage and one visible error per entry at 80 columns', () => {
  const now = Date.parse('2026-12-14T17:00:00Z');
  const { groups } = parseAgyUsage(FIXTURE);
  groups[0].weekly = { utilization: 1, resetAt: now + (23 * 60 + 45) * 60_000 };
  const tui = new TUI({
    accountManager: /** @type {any} */ ({ accounts: [] }), config: {}, saveConfig: async () => {}, syncAccounts: async () => {}, onQuit: () => {},
    resetNow: () => now,
    agyUsage: () => [{ name: 'personal', readAt: now, lastError: 'agy exited with code 1', groups }],
  });
  const lines = tui._watchOnlyLines(80).map(l => plain(fitLine(l, 80)));
  assert.match(lines[1], /Antigravity · watch-only/);
  assert.match(lines[2], /^ Gemini\s+5h .*%.* Wk .*100% · 23h45m/);
  assert.match(lines[3], /^ Claude and GPT\s+5h\s+0%\s+Wk\s+0%/);
  assert.match(lines[4], /^  ⚠ agy exited with code 1 · read /);
  assert.equal(lines.filter(l => l.includes('⚠')).length, 1);
});

test('hostile status data is cleaned before the attach TUI and status renderer draw it', () => {
  const { am, tui } = createAttachSession({ control: new RemoteControl({ port: 1 }), config: {}, onQuit: () => {} });
  const status = { accounts: [], agyUsage: ['skip me', {
    readAt: 1e20, lastError: 'bad\x1b[2J\nreading',
    groups: [null, { fiveHour: { utilization: 3, resetAt: 1e20 }, weekly: { utilization: -1, resetAt: 'bad date' } }],
  }] };
  am.applyStatus(status);
  assert.deepEqual(am.agyUsage, [{ name: '?', readAt: null, lastError: 'bad reading', groups: [{
    name: '?', fiveHour: { utilization: 1, resetAt: null }, weekly: { utilization: 0, resetAt: null },
  }] }]);
  const lines = tui._watchOnlyLines(80).map(plain);
  assert.match(lines[2], /^ \?\s+5h\s+100%\s+Wk\s+0%/);
  assert.match(lines[3], /^  ⚠ bad reading$/);
  const out = renderStatus(status, { color: false });
  assert.match(out, /\n\?\n  ⚠ bad reading\n  \?\n    5h .* 100%\n    7d .* 0%$/);
  const nonArray = { accounts: [], agyUsage: {} };
  am.applyStatus(nonArray);
  assert.deepEqual(tui._watchOnlyLines(80), []);
  assert.doesNotMatch(renderStatus(nonArray, { color: false }), /Watch-only/);
});
