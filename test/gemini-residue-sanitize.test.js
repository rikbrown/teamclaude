import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripGeminiResidue } from '../src/gemini-residue-sanitize.js';
import { AccountManager } from '../src/account-manager.js';
import { rewriteRequestBody } from '../src/server.js';

// A session that ran on Gemini (through the antigravity proxy) keeps
// `tool_use.thoughtSignature` and unsigned `thinking` blocks in its history.
// Moved to a Claude model, it replays them and Anthropic refuses every turn:
//   messages.4.content.0.tool_use.thoughtSignature: Extra inputs are not permitted
// Every leg strips them except the antigravity one, which needs them back.

const MESSAGES = '/v1/messages';
const JSON_CT = 'application/json';
const buf = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');
const parse = (b) => JSON.parse(b.toString('utf8'));
const run = (obj, url = MESSAGES) => stripGeminiResidue(buf(obj), url, JSON_CT);

const geminiTurn = () => ({ role: 'assistant', content: [
  { type: 'thinking', thinking: 'I will read the file.', signature: '' },
  { type: 'text', text: 'Reading it.' },
  { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: '/a' }, thoughtSignature: 'EuEUCt4U' },
] });
const toolResult = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'x' }, { type: 'text', text: 'switching to opus, please resume' }] };

test('the reported case: the tool_use loses thoughtSignature and the unsigned thinking block', () => {
  const out = parse(run({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'go' }, geminiTurn(), toolResult] }));
  assert.deepEqual(out.messages[1].content, [
    { type: 'text', text: 'Reading it.' },
    { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: '/a' } },
  ]);
  assert.deepEqual(out.messages[2], toolResult);
});

test('a signed thinking block from a Claude turn stays', () => {
  const signed = { type: 'thinking', thinking: 't', signature: 'EqQBCkYIBxgC' };
  const out = parse(run({ model: 'm', messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [signed, { type: 'text', text: 'ok' }] },
    { role: 'user', content: 'and?' },
    geminiTurn(),
  ] }));
  assert.deepEqual(out.messages[1].content, [signed, { type: 'text', text: 'ok' }]);
});

test('an assistant message of unsigned thinking only is dropped, not sent empty', () => {
  const out = parse(run({ model: 'm', messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: '' }] },
    { role: 'user', content: 'again' },
  ] }));
  assert.deepEqual(out.messages.map(m => m.role), ['user', 'user']);
});

test('the cache breakpoint on a dropped thinking block moves to the last block that stays', () => {
  const cc = { type: 'ephemeral' };
  const out = parse(run({ model: 'm', messages: [
    { role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'thinking', thinking: 'b', signature: '', cache_control: cc }] },
  ] }));
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: 'a', cache_control: cc }]);
});

test('the same names inside a tool input, a tool result or a text are data, left alone', () => {
  const original = buf({ model: 'm', messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'x', input: { thoughtSignature: 'k', block: { type: 'thinking', signature: '' } } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '"thoughtSignature" and "signature":""' }] },
  ] });
  assert.equal(stripGeminiResidue(original, MESSAGES, JSON_CT), original);
});

test('a body with no residue, or not a messages body, is the identical buffer', () => {
  const clean = buf({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(stripGeminiResidue(clean, MESSAGES, JSON_CT), clean);
  const other = buf({ messages: [geminiTurn()] });
  assert.equal(stripGeminiResidue(other, '/v1/oauth/token', JSON_CT), other);
  const notJson = Buffer.from('"thoughtSignature" {', 'utf8');
  assert.equal(stripGeminiResidue(notJson, MESSAGES, JSON_CT), notJson);
});

function fleet() {
  return new AccountManager([
    { name: 'claude', type: 'apikey', apiKey: 'k1' },
    { name: 'gemini', type: 'apikey', apiKey: 'k2', upstream: 'http://127.0.0.1:18080', quotaProvider: 'antigravity' },
    { name: 'glm', type: 'apikey', apiKey: 'k3', upstream: 'https://glm.example' },
  ], 0.98).accounts;
}
const replay = () => buf({ model: 'm', messages: [{ role: 'user', content: 'go' }, geminiTurn(), toolResult] });

test('wiring: an Anthropic leg and a third-party leg strip the residue', () => {
  const [claude, , glm] = fleet();
  for (const account of [claude, glm]) {
    const out = parse(rewriteRequestBody(replay(), account, MESSAGES, JSON_CT));
    assert.deepEqual(out.messages[1].content.map(b => b.type), ['text', 'tool_use'], account.name);
    assert.equal(Object.hasOwn(out.messages[1].content[1], 'thoughtSignature'), false, account.name);
  }
});

test('wiring: the antigravity leg gets the body byte for byte', () => {
  const [, gemini] = fleet();
  const body = replay();
  assert.equal(rewriteRequestBody(body, gemini, MESSAGES, JSON_CT), body);
});
