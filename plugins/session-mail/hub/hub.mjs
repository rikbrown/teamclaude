#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HOLD_MS = 50_000
const ONLINE_MS = 90_000
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const MAX_TEXT = 100_000
const MAX_BODY = 512 * 1024
const MAX_WAITING = 500
const MACHINE = /^[a-z0-9][a-z0-9-]{0,62}$/

const sha256 = text => createHash('sha256').update(text).digest('hex')
const oneLine = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
const refOf = session => session.id.slice(0, 8)
const addressOf = session => `${session.machine}/${session.name} [${refOf(session)}]`

function readJson(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback
}

function writeJson(path, value) {
  const draft = `${path}.${process.pid}.tmp`
  writeFileSync(draft, JSON.stringify(value, null, 2), { mode: 0o600 })
  renameSync(draft, path)
}

export function machineStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'machines.json')
  const all = () => readJson(path, {})

  return {
    has: machine => Object.hasOwn(all(), machine),
    ofToken: token => {
      const hash = sha256(token)

      return Object.entries(all()).find(([, known]) => known === hash)?.[0]
    },
    add: machine => {
      if (!MACHINE.test(machine)) {
        throw new Error('a machine name is lower-case letters, digits and hyphens')
      }
      const token = `sm_${randomBytes(32).toString('base64url')}`
      writeJson(path, { ...all(), [machine]: sha256(token) })

      return token
    },
    remove: machine => {
      const { [machine]: known, ...rest } = all()
      writeJson(path, rest)

      return known !== undefined
    },
  }
}

export function createHub({ dir, holdMs = HOLD_MS, now = Date.now }) {
  const machines = machineStore(dir)
  const statePath = join(dir, 'state.json')
  const sessions = new Map(Object.entries(readJson(statePath, {})))
  const waiters = new Map()
  let lastSeq = 0

  const save = () => writeJson(statePath, Object.fromEntries(sessions))
  const isOnline = session => now() - session.lastSeenAt < ONLINE_MS
  const keyOf = (machine, id) => `${machine}:${id}`

  // Time-based, so a hub that lost its state never reuses a number a client has already passed.
  const nextSeq = () => (lastSeq = Math.max(now(), lastSeq + 1))

  function wake(key) {
    for (const answer of waiters.get(key) ?? []) {
      answer()
    }
  }

  function prune() {
    const before = sessions.size
    for (const [key, session] of sessions) {
      if (now() - session.lastSeenAt > KEEP_MS) {
        sessions.delete(key)
      }
    }
    if (sessions.size !== before) {
      save()
    }
  }

  function drop(session, entered) {
    const kept = session.mail.filter(mail => mail.seq > entered)
    const isChanged = kept.length !== session.mail.length
    session.mail = kept

    return isChanged
  }

  function find(machine, wanted) {
    const here = [...sessions.values()].filter(session => session.machine === machine)
    const ref = /(?:^|\[)([0-9a-f]{8})\]?$/.exec(wanted)?.[1]
    const byRef = ref ? here.filter(session => refOf(session) === ref) : []
    const byName = here.filter(session => session.name.toLowerCase() === wanted.toLowerCase())
    const found = byRef.length > 0 ? byRef : byName
    const online = found.filter(isOnline)
    const choice = online.length > 0 ? online : found
    if (choice.length === 1) {
      return { session: choice[0] }
    }
    const listed = (choice.length > 1 ? choice : here).map(session => `  ${addressOf(session)}`)

    return choice.length > 1
      ? { code: 'ambiguous', reason: `Several sessions on ${machine} have that name. Use one of:\n${listed.join('\n')}` }
      : {
          code: 'no-session',
          reason: `No session "${wanted}" on ${machine}.${listed.length > 0 ? ` Sessions there:\n${listed.join('\n')}` : ' It has no sessions.'}`,
        }
  }

  function send({ machine, to, from, sender, text }) {
    const slash = to.indexOf('/')
    const target = to.slice(0, slash)
    if (slash < 1 || !machines.has(target)) {
      return { status: 404, code: 'unknown-machine', reason: `"${to}" does not start with a machine this hub knows.` }
    }
    if (!text.trim() || text.length > MAX_TEXT) {
      return { status: 400, code: 'bad-text', reason: `A message has 1 to ${MAX_TEXT} characters.` }
    }
    const found = find(target, to.slice(slash + 1).trim())
    if (!found.session) {
      return { status: 404, ...found }
    }
    const { session } = found
    if (session.mail.length >= MAX_WAITING) {
      return { status: 429, code: 'full', reason: `${addressOf(session)} already has ${MAX_WAITING} messages waiting.` }
    }
    const known = sender ? sessions.get(keyOf(machine, sender)) : undefined
    session.mail.push({
      seq: nextSeq(),
      from: known ? addressOf(known) : `${machine}/${oneLine(from) || 'unnamed'}`,
      canReply: known !== undefined,
      at: new Date(now()).toISOString(),
      text,
    })
    save()
    wake(keyOf(session.machine, session.id))

    return { status: 200, to: addressOf(session), isOnline: isOnline(session), lastSeenAt: session.lastSeenAt }
  }

  function poll({ machine, id, name, after, entered, res }) {
    const key = keyOf(machine, id)
    const session = sessions.get(key) ?? { machine, id, name, lastSeenAt: 0, mail: [] }
    const isNew = !sessions.has(key)
    const isRenamed = session.name !== name
    session.name = name
    session.lastSeenAt = now()
    sessions.set(key, session)
    if (drop(session, entered) || isNew || isRenamed) {
      save()
    }

    const fresh = () => (sessions.get(key)?.mail ?? []).filter(mail => mail.seq > after)
    if (fresh().length > 0) {
      return reply(res, 200, { mail: fresh() })
    }
    const held = waiters.get(key) ?? new Set()
    waiters.set(key, held)
    const forget = () => {
      clearTimeout(timer)
      held.delete(answer)
      if (held.size === 0 && waiters.get(key) === held) {
        waiters.delete(key)
      }
    }
    const answer = () => {
      forget()
      reply(res, 200, { mail: fresh() })
    }
    const timer = setTimeout(answer, holdMs)
    held.add(answer)
    res.on('close', forget)
  }

  // Unread mail outlives the session, so `claude --resume` still gets it.
  function leave({ machine, id, entered }) {
    const key = keyOf(machine, id)
    const session = sessions.get(key)
    if (session) {
      drop(session, entered)
      session.lastSeenAt = Math.min(session.lastSeenAt, now() - ONLINE_MS)
      if (session.mail.length === 0) {
        sessions.delete(key)
      }
      save()
      wake(key)
    }
  }

  const list = () =>
    [...sessions.values()]
      .map(session => ({
        address: addressOf(session),
        machine: session.machine,
        name: session.name,
        isOnline: isOnline(session),
        lastSeenAt: session.lastSeenAt,
      }))
      .sort((a, b) => a.address.localeCompare(b.address))

  async function handle(req, res) {
    const url = new URL(req.url, 'http://hub')
    const machine = machines.ofToken(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')
    if (!machine) {
      return reply(res, 401, { code: 'bad-token', reason: 'The hub does not know this token.' })
    }
    const param = name => url.searchParams.get(name) ?? ''
    const id = param('session')
    const route = `${req.method} ${url.pathname}`

    if (route === 'GET /v1/sessions') {
      prune()

      return param('format') === 'text'
        ? replyText(res, list().map(row => `${row.address}${row.isOnline ? '' : '  (away)'}\n`).join(''))
        : reply(res, 200, { machine, sessions: list() })
    }
    if (route === 'POST /v1/send') {
      const text = await readBody(req)
      const { status, ...answer } = send({ machine, to: param('to'), from: param('from'), sender: id, text })

      return reply(res, status, answer)
    }
    if (!/^[0-9a-f-]{8,64}$/i.test(id)) {
      return reply(res, 400, { code: 'bad-session', reason: 'No valid session ID.' })
    }
    const entered = Number(param('entered')) || 0
    if (route === 'POST /v1/poll') {
      const name = oneLine(param('name')) || 'unnamed'

      return poll({ machine, id, name, after: Number(param('after')) || 0, entered, res })
    }
    if (route === 'POST /v1/leave') {
      leave({ machine, id, entered })

      return reply(res, 200, {})
    }

    return reply(res, 404, { code: 'no-route', reason: 'No such route.' })
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      const isTooBig = error?.code === 'TOO_BIG'
      if (!isTooBig) {
        console.error(error)
      }
      reply(res, isTooBig ? 413 : 500, { code: isTooBig ? 'too-big' : 'failed', reason: isTooBig ? 'The message is too long.' : 'The hub failed.' })
    })
  })
  const pruning = setInterval(prune, 60 * 60 * 1000)
  pruning.unref()
  server.on('close', () => clearInterval(pruning))

  return server
}

function reply(res, status, body) {
  if (!res.writableEnded && !res.destroyed) {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }
}

function replyText(res, text) {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(text)
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) {
      throw Object.assign(new Error('body too big'), { code: 'TOO_BIG' })
    }
    chunks.push(chunk)
  }

  return Buffer.concat(chunks).toString('utf8')
}

const USAGE = `Usage:
  hub.mjs serve [--host 127.0.0.1] [--port 3460]
  hub.mjs add-machine <name>      print a new token for a machine
  hub.mjs remove-machine <name>   refuse that machine's token from now on

Files are in $SESSION_MAIL_HUB_DIR, or ~/.session-mail-hub.`

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { host: { type: 'string', default: '127.0.0.1' }, port: { type: 'string', default: '3460' } },
  })
  const dir = process.env.SESSION_MAIL_HUB_DIR ?? join(homedir(), '.session-mail-hub')
  const [command, name] = positionals
  if (command === 'serve') {
    const server = createHub({ dir })
    server.on('error', error => {
      console.error(`session-mail hub: ${error.message}`)
      process.exit(1)
    })
    server.listen(Number(values.port), values.host, () => {
      console.log(`session-mail hub: http://${values.host}:${values.port}, files in ${dir}`)
    })
  } else if (command === 'add-machine' && name) {
    console.log(machineStore(dir).add(name))
  } else if (command === 'remove-machine' && name) {
    console.log(machineStore(dir).remove(name) ? `removed ${name}` : `no machine ${name}`)
  } else {
    console.error(USAGE)
    process.exit(2)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
}
