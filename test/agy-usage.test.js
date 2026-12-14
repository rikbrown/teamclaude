import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyUsage, runAgyUsage, AgyUsagePoller } from '../src/agy-usage.js';
import { resolveAgyUsageConfig } from '../src/config.js';
import { renderStatus } from '../src/status-renderer.js';
import { agyGroupRows } from '../src/dashboard.js';
import { TUI } from '../src/tui.js';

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

/** An execFile stand-in that records its call and answers with `answer`. */
function fakeExecFile(/** @type {any} */ err, stdout = '') {
  /** @type {any[]} */
  const calls = [];
  const impl = (/** @type {string} */ file, /** @type {string[]} */ args, /** @type {any} */ opts, /** @type {Function} */ cb) => {
    calls.push({ file, args, opts });
    void Promise.resolve().then(() => cb(err, stdout, err?.stderr ?? ''));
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
  const err = Object.assign(new Error('Command failed'), { code: 2, stderr: 'not signed in\n' });
  const { impl } = fakeExecFile(err);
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

test('resolveAgyUsageConfig: bad values throw with the key named', () => {
  assert.throws(() => resolveAgyUsageConfig({ intervalSeconds: 59 }), /intervalSeconds/);
  assert.throws(() => resolveAgyUsageConfig({ intervalSeconds: '300' }), /intervalSeconds/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a', command: 'agy usage --json' }] }), /command/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a', command: ['agy', 3] }] }), /command/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a', command: [] }] }), /command/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [] }), /accounts/);
  assert.throws(() => resolveAgyUsageConfig({ accounts: [{ name: 'a' }, { name: 'a' }] }), /twice/);
  assert.throws(() => resolveAgyUsageConfig([]), /object/);
});

test('the poller keeps the last good reading on a failed poll and records the error', async () => {
  const good = parseAgyUsage(FIXTURE);
  /** @type {Array<() => Promise<any>>} */
  const answers = [async () => good, async () => { throw new Error('agy exited with code 1'); }];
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
    assert.equal(entry.lastError, 'agy exited with code 1');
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

test('agyGroupRows draws the windows a group reports', () => {
  const [gemini] = parseAgyUsage(FIXTURE).groups;
  assert.deepEqual(agyGroupRows(gemini).map(r => [r.label, r.resetAt]), [
    ['5h', Date.parse('2026-12-14T20:18:38Z')],
    ['7d', Date.parse('2026-12-17T18:54:23Z')],
  ]);
  assert.deepEqual(agyGroupRows({ name: 'x', fiveHour: null, weekly: { utilization: 0, resetAt: null } }), [{ label: '7d', utilization: 0, resetAt: null }]);
});

test('the TUI draws one watch-only row per group, with the error of a failed read', () => {
  const { groups } = parseAgyUsage(FIXTURE);
  const tui = new TUI({
    accountManager: /** @type {any} */ ({ accounts: [] }), config: {}, saveConfig: async () => {}, syncAccounts: async () => {}, onQuit: () => {},
    agyUsage: () => [{ name: 'personal', readAt: Date.now(), lastError: 'agy exited with code 1', groups }],
  });
  const lines = tui._watchOnlyLines(120).map(l => l.replace(/\x1b\[[0-9;]*m/g, ''));
  assert.match(lines[1], /Watch-only · Antigravity \(agy\)/);
  assert.match(lines[2], /^ personal · Gemini Models\s+5h .*%.* 7d .*50%/);
  assert.match(lines[2], /⚠ agy exited with code 1/);
  assert.match(lines[3], /^ personal · Claude and GPT models\s+5h\s+0%\s+7d\s+0%/);
});
