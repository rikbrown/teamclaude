// Strip what a Gemini backend leaves in a conversation before the body goes to
// any other backend.
//
// The antigravity proxy answers a Gemini turn in Anthropic's format with two
// things Claude Code then keeps in its history:
//   - `thoughtSignature` on a `tool_use` block, which Gemini needs back on the
//     next turn to go on with its reasoning;
//   - `thinking` blocks whose `signature` is "", Gemini's reasoning text with
//     no Anthropic signature.
// A session that moves to a Claude model (`/model opus` when the Gemini route
// fails) replays them, and Anthropic refuses the whole body with a
// non-retryable 400 on the first one:
//
//   messages.4.content.0.tool_use.thoughtSignature: Extra inputs are not permitted
//
// The block stays in the history, so every later turn fails the same way. This
// pass removes the field, and drops a thinking block whose signature is empty:
// no Anthropic model wrote it, and Claude Code itself drops such blocks when it
// resumes a session (seen 2026-12-01, Claude Code 2.1.332). The antigravity leg
// keeps both: rewriteRequestBody skips this pass for it.
//
// Only `messages[].content[]` is walked. A `thoughtSignature` key inside a
// `tool_use.input` or a `tool_result` is data, and is left alone.
//
// A body with nothing to strip is returned as the SAME Buffer instance, so the
// forwarder's `sendBody !== body` check keeps it a no-op on the hot path.

import { isMessagesRequest, isPlainObject } from './cache-control-sanitize.js';
import { dropContentBlocks } from './content-block-sanitize.js';

const FIELD = 'thoughtSignature';

// Each kind of residue puts one of these exact substrings in the body (Claude
// Code sends compact JSON), so a body with neither skips the parse. A false
// positive, such as the word in a message's text, costs a parse that returns
// the same Buffer.
const MARKERS = [Buffer.from(`"${FIELD}"`), Buffer.from('"signature":""')];

/**
 * Remove Gemini's `thoughtSignature` fields and unsigned thinking blocks from a
 * buffered /v1/messages body.
 *
 * @param {Buffer} body fully-buffered request body
 * @param {string} url req.url (only /v1/messages bodies are inspected)
 * @param {string|undefined} contentType the request's content-type header
 * @returns {Buffer} the original buffer when there was nothing to strip (or on
 *   any parse or shape surprise), else a re-serialized buffer without it.
 */
export function stripGeminiResidue(body, url, contentType) {
  if (!Buffer.isBuffer(body) || body.length === 0) return body;
  if (!isMessagesRequest(url, contentType)) return body;
  if (!MARKERS.some(m => body.includes(m))) return body;

  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return body; // not JSON we can reason about — never break it
  }
  if (!isPlainObject(payload) || !Array.isArray(payload.messages)) return body;

  try {
    let changed = false;
    for (const message of payload.messages) {
      if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (isPlainObject(block) && Object.hasOwn(block, FIELD)) {
          delete block[FIELD];
          changed = true;
        }
      }
    }
    if (dropContentBlocks(payload, isUnsignedThinking)) changed = true;
    return changed ? Buffer.from(JSON.stringify(payload), 'utf8') : body;
  } catch {
    return body; // any surprise → forward the original untouched
  }
}

/** @param {Record<string, any>} block */
function isUnsignedThinking(block) {
  return block.type === 'thinking' && block.signature === '';
}
