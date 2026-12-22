import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHub, machineStore } from '../plugins/session-mail/hub/hub.mjs';

const CLI = fileURLToPath(new URL('../plugins/session-mail/bin/session-mail', import.meta.url));
const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002';
const BOB_CLEARED = 'cccccccc-0000-4000-8000-000000000003';

async function withHub(run) {
  const dir = mkdtempSync(join(tmpdir(), 'session-mail-'));
  const tokens = { desk: machineStore(dir).add('desk'), laptop: machineStore(dir).add('laptop') };
  const clock = { now: Date.now() };
  let server;
  let base;
  const start = async () => {
    server = createHub({ dir, holdMs: 40, now: () => clock.now }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
  };
  const stop = async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  };
  const call = async (machine, route, query = {}, body, method = 'POST') => {
    const response = await fetch(`${base}/v1/${route}?${new URLSearchParams(query)}`, {
      method, body, headers: { authorization: `Bearer ${tokens[machine] ?? 'wrong'}` },
    });

    return { status: response.status, ...await response.json() };
  };
  const poll = (machine, session, name, more = {}) => call(machine, 'poll', {}, JSON.stringify({ listener: session, session, name, ...more }));
  await start();
  try {
    await run({ dir, tokens, clock, call, poll, restart: async () => { await stop(); await start(); }, base: () => base });
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a message reaches a waiting session, and the receiver can answer its sender', () => withHub(async ({ call, poll }) => {
  await poll('desk', ALICE, 'Plan work');
  const waiting = poll('laptop', BOB, 'Build work');
  await new Promise(resolve => setTimeout(resolve, 10));
  const sent = await call('desk', 'send', { to: 'laptop/build WORK', session: ALICE, listener: ALICE, from: 'Plan work' }, 'hello');
  assert.equal(sent.status, 200);
  assert.equal(sent.isOnline, true);
  const { mail: [letter] } = await waiting;
  assert.equal(letter.text, 'hello');
  assert.equal(letter.canReply, true);
  assert.equal(letter.from, 'desk/Plan work [aaaaaaaa]');

  await poll('desk', ALICE, 'Renamed since');
  assert.equal((await call('laptop', 'send', { to: letter.from, session: BOB, listener: BOB }, 'hi')).status, 200);
  assert.equal((await poll('desk', ALICE, 'Renamed since')).mail[0].text, 'hi');
}));

test('mail stays until the receiver reports that it entered, across a hub restart', () => withHub(async ({ call, poll, restart }) => {
  await poll('laptop', BOB, 'bob');
  await call('desk', 'send', { to: 'laptop/bob' }, 'one');
  const [first] = (await poll('laptop', BOB, 'bob')).mail;
  await restart();
  assert.deepEqual((await poll('laptop', BOB, 'bob')).mail, [first]);
  assert.deepEqual((await poll('laptop', BOB, 'bob', { holding: [first.seq] })).mail, []);
  assert.deepEqual((await poll('laptop', BOB, 'bob')).mail, [first]);
  assert.deepEqual((await poll('laptop', BOB, 'bob', { entered: [first.seq] })).mail, []);
  assert.deepEqual((await poll('laptop', BOB, 'bob')).mail, []);
}));

test('a session that is away still gets mail, and one that left does not', () => withHub(async ({ call, poll, clock }) => {
  await poll('laptop', BOB, 'bob');
  clock.now += 10 * 60 * 1000;
  const sent = await call('desk', 'send', { to: 'laptop/bob' }, 'wake up');
  assert.deepEqual([sent.status, sent.isOnline], [200, false]);

  const [letter] = (await poll('laptop', BOB, 'bob')).mail;
  await call('laptop', 'leave', {}, JSON.stringify({ listener: BOB, entered: [letter.seq] }));
  const refused = await call('desk', 'send', { to: 'laptop/bob' }, 'too late');
  assert.deepEqual([refused.status, refused.code], [404, 'no-session']);
}));

test('the list keeps the sessions of a sleeping machine, and leaves out ended ones on a machine that is awake', () => withHub(async ({ call, poll, clock }) => {
  const listed = async () => (await call('desk', 'sessions', {}, undefined, 'GET')).sessions.map(row => [row.name, row.isOnline]);
  await poll('laptop', ALICE, 'killed');
  clock.now += 10 * 60 * 1000;
  assert.deepEqual(await listed(), [['killed', false]]);
  await poll('laptop', BOB, 'bob');
  assert.deepEqual(await listed(), [['bob', true]]);
  assert.equal((await call('desk', 'send', { to: 'laptop/killed' }, 'x')).isOnline, false);
}));

test('a mailbox follows its process to a new session ID, and mail during a held poll is not left behind', () => withHub(async ({ call, poll }) => {
  const names = async () => (await call('desk', 'sessions', {}, undefined, 'GET')).sessions.map(row => row.address);
  const held = poll('laptop', BOB, 'bob');
  await new Promise(resolve => setTimeout(resolve, 10));
  await call('desk', 'send', { to: 'laptop/bob' }, 'sent around /clear');
  const { mail: [letter] } = await held;
  assert.deepEqual((await poll('laptop', BOB_CLEARED, 'bob', { listener: BOB, holding: [letter.seq] })).mail, []);
  assert.deepEqual(await names(), ['laptop/bob [cccccccc]']);
  assert.deepEqual((await poll('laptop', BOB_CLEARED, 'bob', { listener: BOB })).mail, [letter]);
  assert.equal((await call('desk', 'send', { to: 'laptop/bob' }, 'next')).status, 200);
  assert.deepEqual((await poll('laptop', BOB_CLEARED, 'bob', { listener: BOB, entered: [letter.seq] })).mail.map(mail => mail.text), ['next']);
}));

test('a new process that resumes a session gets the mail that waits for it', () => withHub(async ({ call, poll }) => {
  await poll('laptop', BOB, 'bob');
  await call('desk', 'send', { to: 'laptop/bob' }, 'for later');
  await call('laptop', 'leave', {}, JSON.stringify({ listener: BOB, entered: [] }));
  assert.equal((await poll('laptop', BOB, 'bob', { listener: ALICE })).mail[0].text, 'for later');
}));

test('two sessions with one name need the ref', () => withHub(async ({ call, poll }) => {
  await poll('laptop', ALICE, 'same');
  await poll('laptop', BOB, 'same');
  const unclear = await call('desk', 'send', { to: 'laptop/same' }, 'x');
  assert.equal(unclear.code, 'ambiguous');
  assert.match(unclear.reason, /laptop\/same \[bbbbbbbb\]/);
  assert.equal((await call('desk', 'send', { to: 'laptop/same [bbbbbbbb]' }, 'x')).status, 200);
  assert.equal((await poll('laptop', BOB, 'same')).mail.length, 1);
}));

test('the token decides the machine: a wrong one is refused, and a sender cannot name another machine', () => withHub(async ({ call, poll }) => {
  assert.equal((await call('nobody', 'sessions', {}, undefined, 'GET')).status, 401);
  await poll('laptop', BOB, 'bob');
  await call('desk', 'send', { to: 'laptop/bob', from: 'laptop/bob', session: BOB }, 'x');
  const [letter] = (await poll('laptop', BOB, 'bob')).mail;
  assert.equal(letter.from, 'desk/laptop/bob');
  assert.equal(letter.canReply, false);
  assert.equal((await call('desk', 'send', { to: 'nowhere/bob' }, 'x')).code, 'unknown-machine');
  assert.equal((await call('desk', 'send', { to: 'laptop/bob' }, ' ')).code, 'bad-text');
}));

test('the hub keeps token hashes only, in files of its owner', () => withHub(async ({ dir, tokens, poll }) => {
  await poll('laptop', BOB, 'bob');
  assert.ok(!readFileSync(join(dir, 'machines.json'), 'utf8').includes(tokens.laptop));
  for (const name of ['machines.json', 'state.json']) {
    assert.equal(statSync(join(dir, name)).mode & 0o077, 0);
  }
}));

test('the shell command sets up, lists and sends', () => withHub(async ({ dir, tokens, poll, base }) => {
  const config = join(dir, 'client', 'env');
  const run = async (args, input) => {
    const child = spawn(CLI, args, { env: { PATH: process.env.PATH, HOME: dir, SESSION_MAIL_CONFIG: config } });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.stdin.end(input);
    const [code] = await once(child, 'close');

    return { code, output };
  };
  assert.equal((await run(['setup', base()], 'wrong\n')).code, 1);
  assert.equal((await run(['setup', base()], `${tokens.desk}\n`)).code, 0);
  assert.equal(statSync(config).mode & 0o077, 0);

  await poll('laptop', BOB, 'Büro & co');
  assert.match((await run(['list'])).output, /laptop\/Büro & co \[bbbbbbbb\]/);
  const text = 'line one\n"two" & <three>';
  assert.equal((await run(['send', 'laptop/Büro & co', '--from', 'gemini'], text)).code, 0);
  const [letter] = (await poll('laptop', BOB, 'Büro & co')).mail;
  assert.deepEqual([letter.text, letter.from, letter.canReply], [text, 'desk/gemini', false]);
  const refused = await run(['send', 'laptop/nobody', 'x']);
  assert.equal(refused.code, 1);
  assert.match(refused.output, /No session/);
}));
