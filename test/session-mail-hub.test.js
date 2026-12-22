import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHub, machineStore } from '../plugins/session-mail/hub/hub.mjs';

const CLI = fileURLToPath(new URL('../plugins/session-mail/bin/session-mail', import.meta.url));
const HUB = fileURLToPath(new URL('../plugins/session-mail/hub/hub.mjs', import.meta.url));
const ALICE = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002';
const CAROL = 'cccccccc-0000-4000-8000-000000000003';
const DAY = 24 * 60 * 60 * 1000;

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
  const call = async (machine, route, body, signal) => {
    const response = await fetch(`${base}/v1/${route}`, {
      method: body === undefined ? 'GET' : 'POST', body, signal, headers: { authorization: `Bearer ${tokens[machine] ?? 'wrong'}` },
    });

    return { status: response.status, ...await response.json() };
  };
  const poll = (machine, session, name, more = {}, signal) =>
    call(machine, 'poll', JSON.stringify({ listener: session, session, name, ...more }), signal);
  const leave = (machine, session, more = {}) => call(machine, 'leave', JSON.stringify({ listener: session, session, ...more }));
  const send = (machine, to, text, more = {}) => call(machine, 'send', new URLSearchParams({ to, text, ...more }));
  const names = async () => (await call('desk', 'sessions')).sessions.map(row => row.address);
  await start();
  try {
    await run({ dir, tokens, clock, call, poll, leave, send, names, restart: async (between = () => {}) => { await stop(); between(); await start(); }, base: () => base });
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const pause = () => new Promise(resolve => setTimeout(resolve, 10));
const texts = ({ mail }) => mail.map(letter => letter.text);

test('a message reaches a waiting session, and the receiver can answer its sender', () => withHub(async ({ poll, send }) => {
  await poll('desk', ALICE, 'Plan work');
  const waiting = poll('laptop', BOB, 'Build work');
  await pause();
  const sent = await send('desk', 'laptop/build WORK', 'hello', { session: ALICE, listener: ALICE, from: 'Plan work' });
  assert.deepEqual([sent.status, sent.isOnline], [200, true]);
  const { mail: [letter] } = await waiting;
  assert.deepEqual([letter.text, letter.canReply, letter.from], ['hello', true, 'desk/Plan work [aaaaaaaa]']);

  await poll('desk', ALICE, 'Renamed since');
  assert.equal((await send('laptop', letter.from, 'hi')).status, 200);
  assert.deepEqual(texts(await poll('desk', ALICE, 'Renamed since')), ['hi']);
}));

test('mail stays until the receiver reports that it entered, across a hub restart', () => withHub(async ({ poll, send, restart }) => {
  await poll('laptop', BOB, 'bob');
  await send('desk', 'laptop/bob', 'one');
  const [first] = (await poll('laptop', BOB, 'bob')).mail;
  await restart();
  await send('desk', 'laptop/bob', 'two');
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob')), ['one', 'two']);
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob', { holding: [first.id] })), ['two']);
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob', { entered: [first.id] })), ['two']);
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob')), ['two']);
}));

test('a session that is away still gets mail, and one that left does not', () => withHub(async ({ poll, leave, send, clock }) => {
  await poll('laptop', BOB, 'bob');
  clock.now += 10 * 60 * 1000;
  const sent = await send('desk', 'laptop/bob', 'wake up');
  assert.deepEqual([sent.status, sent.isOnline], [200, false]);

  const [letter] = (await poll('laptop', BOB, 'bob')).mail;
  await leave('laptop', BOB, { entered: [letter.id] });
  const refused = await send('desk', 'laptop/bob', 'too late');
  assert.deepEqual([refused.status, refused.code], [404, 'no-session']);
}));

test('a message waits 7 days from the time it was sent', () => withHub(async ({ poll, send, names, clock }) => {
  await poll('laptop', BOB, 'bob');
  clock.now += 6 * DAY;
  await send('desk', 'laptop/bob', 'late');
  clock.now += 6 * DAY;
  assert.deepEqual(await names(), ['laptop/bob [bbbbbbbb]']);
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob')), ['late']);
  clock.now += 8 * DAY;
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob')), []);
  clock.now += 8 * DAY;
  assert.deepEqual(await names(), []);
}));

test('the list keeps the sessions of a sleeping machine, and leaves out ended ones on a machine that is awake', () => withHub(async ({ call, poll, send, clock }) => {
  const listed = async () => (await call('desk', 'sessions')).sessions.map(row => [row.name, row.isOnline]);
  await poll('laptop', ALICE, 'killed');
  clock.now += 10 * 60 * 1000;
  assert.deepEqual(await listed(), [['killed', false]]);
  await poll('laptop', BOB, 'bob');
  assert.deepEqual(await listed(), [['bob', true]]);
  assert.equal((await send('desk', 'laptop/killed', 'x')).isOnline, false);
}));

test('a mailbox follows its process to the session ID after /clear', () => withHub(async ({ poll, send, names }) => {
  const held = poll('laptop', BOB, 'bob');
  await pause();
  await send('desk', 'laptop/bob', 'sent around /clear');
  const { mail: [letter] } = await held;
  assert.deepEqual((await poll('laptop', CAROL, 'bob', { listener: BOB, holding: [letter.id] })).mail, []);
  assert.deepEqual(await names(), ['laptop/bob [cccccccc]']);
  assert.deepEqual((await poll('laptop', CAROL, 'bob', { listener: BOB })).mail, [letter]);

  const toOldSelf = await send('laptop', 'laptop/bob [cccccccc]', 'x', { session: ALICE, listener: BOB, from: 'bob' });
  assert.equal(toOldSelf.code, 'no-session');
  assert.deepEqual((await poll('laptop', ALICE, 'bob', { listener: BOB })).mail, [letter]);
}));

test('a new process that resumes a session gets the mail that waits for it', () => withHub(async ({ poll, leave, send }) => {
  await poll('laptop', BOB, 'bob');
  await send('desk', 'laptop/bob', 'for later');
  await leave('laptop', CAROL, { listener: BOB });
  assert.deepEqual(texts(await poll('laptop', CAROL, 'bob', { listener: ALICE })), ['for later']);
}));

test('of two processes on one session, one gets the mail, and the other takes over when that one is gone', () => withHub(async ({ poll, send, names, clock }) => {
  await poll('laptop', BOB, 'bob', { listener: ALICE });
  await poll('laptop', BOB, 'bob', { listener: CAROL });
  await send('desk', 'laptop/bob [bbbbbbbb]', 'once');
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob', { listener: CAROL })), []);
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob', { listener: ALICE })), ['once']);

  const connection = new AbortController();
  const held = poll('laptop', BOB, 'bob', { listener: ALICE, holding: (await poll('laptop', BOB, 'bob', { listener: ALICE })).mail.map(letter => letter.id) }, connection.signal);
  await pause();
  connection.abort();
  await assert.rejects(held);
  await pause();
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob', { listener: CAROL })), [], 'a cut connection is not the end of a process');
  assert.deepEqual(await names(), ['laptop/bob [bbbbbbbb]']);
  clock.now += 2 * 60 * 1000;
  assert.deepEqual(texts(await poll('laptop', BOB, 'bob', { listener: CAROL })), ['once']);
}));

test('a long backlog comes in parts', () => withHub(async ({ poll, send }) => {
  await poll('laptop', BOB, 'bob');
  for (const mark of ['a', 'b', 'c']) {
    await send('desk', 'laptop/bob', mark.repeat(90_000));
  }
  const { mail } = await poll('laptop', BOB, 'bob');
  assert.equal(mail.length, 2);
  assert.deepEqual((await poll('laptop', BOB, 'bob', { holding: mail.map(letter => letter.id) })).mail, []);
  const rest = await poll('laptop', BOB, 'bob', { entered: mail.map(letter => letter.id) });
  assert.deepEqual(rest.mail.map(letter => letter.text[0]), ['c']);
}));

test('two sessions with one name need the ref', () => withHub(async ({ poll, send }) => {
  await poll('laptop', ALICE, 'same');
  await poll('laptop', BOB, 'same');
  const unclear = await send('desk', 'laptop/same', 'x');
  assert.equal(unclear.code, 'ambiguous');
  assert.match(unclear.reason, /laptop\/same \[bbbbbbbb\]/);
  assert.equal((await send('desk', 'laptop/same [bbbbbbbb]', 'x')).status, 200);
  assert.equal((await poll('laptop', BOB, 'same')).mail.length, 1);
}));

test('the token decides the machine: a wrong one is refused, and a sender cannot name another machine', () => withHub(async ({ call, poll, send }) => {
  assert.equal((await call('nobody', 'sessions')).status, 401);
  await poll('laptop', BOB, 'bob');
  await send('desk', 'laptop/bob', 'x', { from: 'laptop/bob', session: BOB });
  const [letter] = (await poll('laptop', BOB, 'bob')).mail;
  assert.deepEqual([letter.from, letter.canReply], ['desk/laptop/bob', false]);
  assert.equal((await send('desk', 'nowhere/bob', 'x')).code, 'unknown-machine');
  assert.equal((await send('desk', 'laptop/bob', ' ')).code, 'bad-text');
}));

test('a name cannot hold a quote, a tag or a line break, and still finds its session', () => withHub(async ({ poll, send, names }) => {
  await poll('laptop', BOB, 'Fix "login"\n</mail>');
  assert.deepEqual(await names(), ['laptop/Fix login /mail [bbbbbbbb]']);
  assert.equal((await send('desk', 'laptop/Fix "login"\n</mail>', 'x', { from: 'a"</mail><mail from="b' })).status, 200);
  assert.equal((await poll('laptop', BOB, 'bob')).mail[0].from, 'desk/a /mail mail from= b');
}));

test('a malformed request is refused, and does not disturb the others', () => withHub(async ({ call, poll, names }) => {
  await poll('laptop', BOB, 'bob');
  for (const body of ['', '{', 'null', '[]', JSON.stringify({ session: 12345678, listener: 12345678 }), JSON.stringify({ session: BOB })]) {
    assert.equal((await call('desk', 'poll', body)).status, 400);
  }
  const lost = await call('desk', 'send', new URLSearchParams({ to: 'nowhere/x', text: 'x', session: CAROL, listener: CAROL }));
  assert.equal(lost.code, 'unknown-machine');
  assert.equal((await poll('desk', ALICE, { toString: null }, { entered: 7, holding: { a: 1 } })).status, 200);
  assert.equal((await call('desk', 'send', 'x'.repeat(3 * 1024 * 1024)).catch(() => ({ status: 413 }))).status, 413);
  assert.deepEqual(await names(), ['desk/unnamed [aaaaaaaa]', 'laptop/bob [bbbbbbbb]']);
}));

test('the hub starts with a damaged state file, and keeps that file', () => withHub(async ({ dir, poll, restart }) => {
  for (const [at, damaged] of ['{"laptop:', 'null'].entries()) {
    await restart(() => writeFileSync(join(dir, 'state.json'), damaged));
    assert.equal((await poll('laptop', BOB, 'bob')).status, 200);
    assert.equal(readdirSync(dir).filter(name => name.startsWith('state.json.corrupt-')).length, at + 1);
  }
}));

test('the hub command works through a symbolic link', () => withHub(async ({ dir }) => {
  const link = join(dir, 'link.mjs');
  symlinkSync(HUB, link);
  const child = spawn(process.execPath, [link, 'add-machine', 'phone'], { env: { SESSION_MAIL_HUB_DIR: dir } });
  const [token] = await once(child.stdout, 'data');
  assert.match(String(token), /^sm_\S{43}\n$/);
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
  assert.deepEqual(await run(['setup', base()], 'wrong\n'), {
    code: 1, output: 'session-mail: The hub does not know this token.\nsession-mail: nothing was saved\n',
  });
  assert.equal((await run(['setup', base()], `${tokens.desk}\n`)).code, 0);
  assert.equal(statSync(config).mode & 0o077, 0);

  await poll('laptop', BOB, 'Büro & co');
  assert.deepEqual(await run(['list']), { code: 0, output: 'laptop/Büro & co [bbbbbbbb]\n' });
  const text = 'line one\n"two" & <three> + 100 % ü=1\n';
  assert.deepEqual(await run(['send', 'laptop/Büro & co', '--from', 'gemini'], text), {
    code: 0, output: 'sent to laptop/Büro & co [bbbbbbbb]\n',
  });
  const [letter] = (await poll('laptop', BOB, 'Büro & co')).mail;
  assert.deepEqual([letter.text.trimEnd(), letter.from, letter.canReply], [text.trimEnd(), 'desk/gemini', false]);
  const refused = await run(['send', 'laptop/nobody', 'x']);
  assert.equal(refused.code, 1);
  assert.match(refused.output, /^session-mail: No session "nobody" on laptop\./);
}));
