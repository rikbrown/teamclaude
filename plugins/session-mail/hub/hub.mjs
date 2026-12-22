#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HOLD_MS = 50_000
const ONLINE_MS = 90_000
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const MAX_TEXT = 100_000
const MAX_BATCH = 200_000
const MAX_BODY = 2 * 1024 * 1024
const MAX_WAITING = 500
const MACHINE = /^[a-z0-9][a-z0-9-]{0,62}$/

const sha256 = text => createHash('sha256').update(text).digest('hex')
const isId = value => typeof value === 'string' && /^[0-9a-f-]{8,64}$/i.test(value)
const setOf = value => new Set(Array.isArray(value) ? value : [])
// Names stand in the frame of a message and in lists, so they have no line break, quote or tag.
const clean = text => (typeof text === 'string' ? text : '').replace(/[\s\p{C}<>"]+/gu, ' ').trim()
const nameOf = text => clean(text).slice(0, 200).trim() || 'unnamed'
const refOf = session => session.id.slice(0, 8)
const addressOf = session => `${session.machine}/${session.name} [${refOf(session)}]`

function readJson(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback
}

function writeJson(path, value) {
  const draft = `${path}.${process.pid}.tmp`
  writeFileSync(draft, JSON.stringify(value, null, 2), { mode: 0o600, flush: true })
  renameSync(draft, path)
}

function readState(path) {
  try {
    return new Map(Object.entries(readJson(path, {})))
  } catch (error) {
    const kept = `${path}.corrupt-${Date.now()}`
    renameSync(path, kept)
    console.error(`session-mail hub: starts without waiting mail, because ${path} is damaged. It is now ${kept}. ${error.message}`)

    return new Map()
  }
}

export function machineStore(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'machines.json')
  const all = () => readJson(path, {})

  return {
    names: () => Object.keys(all()),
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
  const sessions = readState(statePath)
  const polls = new Map()

  const save = () => writeJson(statePath, Object.fromEntries(sessions))
  const isRecent = session => now() - session.lastSeenAt < ONLINE_MS
  const isOnline = session => isRecent(session) && !session.isCut
  const keyOf = (machine, listener) => `${machine}:${listener}`

  // A listener is one Claude Code process, and it has one mailbox. After /clear it goes on under a new session ID.
  // A process that resumes a session takes over the mail of the process that had it before, once that one is gone. A cut
  // connection alone does not show that: a live process is back within seconds.
  function register({ machine, listener, id, name }) {
    const key = keyOf(machine, listener)
    const session = sessions.get(key) ?? { machine, listener, mail: [] }
    let isChanged = session.id !== id || session.name !== name
    Object.assign(session, { id, name, lastSeenAt: now(), isCut: false })
    sessions.set(key, session)
    for (const [otherKey, other] of sessions) {
      if (other !== session && other.machine === machine && other.id === id && !isRecent(other)) {
        session.mail = [...other.mail, ...session.mail].sort((a, b) => a.at.localeCompare(b.at))
        sessions.delete(otherKey)
        isChanged = true
      }
    }

    return { session, isChanged }
  }

  function prune() {
    const oldest = now() - KEEP_MS
    for (const [key, session] of sessions) {
      session.mail = session.mail.filter(letter => Date.parse(letter.at) > oldest)
      if (session.mail.length === 0 && session.lastSeenAt < oldest) {
        sessions.delete(key)
      }
    }
  }

  function drop(session, entered) {
    const kept = session.mail.filter(letter => !entered.has(letter.id))
    const isChanged = kept.length !== session.mail.length
    session.mail = kept

    return isChanged
  }

  // Only the oldest letters are out at one time, so that a long backlog does not enter as one huge prompt.
  function nextFor(session, holding) {
    let size = 0

    return session.mail.filter(letter => (size += letter.text.length) <= MAX_BATCH).filter(letter => !holding.has(letter.id))
  }

  function find(machine, wanted) {
    const here = [...sessions.values()].filter(session => session.machine === machine)
    const ref = /(?:^|\[)([0-9a-f]{8})\]?$/.exec(wanted)?.[1]
    const byRef = ref ? here.filter(session => refOf(session) === ref) : []
    const byName = here.filter(session => session.name.toLowerCase() === wanted.toLowerCase())
    const found = byRef.length > 0 ? byRef : byName
    const online = found.filter(isOnline)
    const choice = online.length > 0 ? online : found
    const [first] = choice
    if (first && choice.every(session => session.id === first.id)) {
      return { session: first }
    }
    const listed = [...new Set((choice.length > 1 ? choice : here).map(session => `  ${addressOf(session)}`))]

    return choice.length > 1
      ? { code: 'ambiguous', reason: `Several sessions on ${machine} have that name. Use one of:\n${listed.join('\n')}` }
      : {
          code: 'no-session',
          reason: `No session "${wanted}" on ${machine}.${listed.length > 0 ? ` Sessions there:\n${listed.join('\n')}` : ' It has no sessions.'}`,
        }
  }

  function send({ machine, to, from, id, listener, text }) {
    const slash = to.indexOf('/')
    const target = to.slice(0, slash)
    if (!machines.names().includes(target)) {
      return { status: 404, code: 'unknown-machine', reason: `"${clean(to)}" does not start with a machine this hub knows.` }
    }
    if (!text.trim() || text.length > MAX_TEXT) {
      return { status: 400, code: 'bad-text', reason: `A message has 1 to ${MAX_TEXT} characters.` }
    }
    const name = nameOf(from)
    const canReply = isId(id) && isId(listener)
    const sender = canReply ? addressOf(register({ machine, listener, id, name }).session) : `${machine}/${name}`
    const { session, ...refusal } = find(target, clean(to.slice(slash + 1)))
    if (!session) {
      return { status: 404, ...refusal }
    }
    if (session.mail.length >= MAX_WAITING) {
      return { status: 429, code: 'full', reason: `${addressOf(session)} already has ${MAX_WAITING} messages waiting.` }
    }
    session.mail.push({ id: randomUUID(), from: sender, canReply, at: new Date(now()).toISOString(), text })
    save()
    polls.get(keyOf(session.machine, session.listener))?.()

    return { status: 200, to: addressOf(session), isOnline: isOnline(session) }
  }

  function poll({ machine, id, listener, name, entered, holding, res, answer }) {
    const { session, isChanged } = register({ machine, listener, id, name })
    if (drop(session, entered) || isChanged) {
      save()
    }
    const key = keyOf(machine, listener)
    polls.get(key)?.()
    const deliver = () => answer(200, { mail: nextFor(session, holding), machines: machines.names() })
    if (nextFor(session, holding).length > 0) {
      return deliver()
    }
    const forget = () => {
      clearTimeout(timer)

      return polls.get(key) === wake && polls.delete(key)
    }
    const wake = () => {
      forget()
      deliver()
    }
    const timer = setTimeout(wake, holdMs)
    polls.set(key, wake)
    res.on('close', () => {
      if (forget()) {
        Object.assign(session, { isCut: true, lastSeenAt: now() })
      }
    })
  }

  // Unread mail outlives the process, so `claude --resume` still gets it.
  function leave({ machine, id, listener, entered }) {
    const key = keyOf(machine, listener)
    const session = sessions.get(key)
    if (session) {
      polls.delete(key)
      Object.assign(session, { id, lastSeenAt: now() - ONLINE_MS })
      drop(session, entered)
      if (session.mail.length === 0) {
        sessions.delete(key)
      }
      save()
    }
  }

  // On a machine with a session online, one that does not poll has ended. All away means the machine sleeps.
  function list() {
    const all = [...sessions.values()]
    const awake = new Set(all.filter(isOnline).map(session => session.machine))

    const rows = all
      .filter(session => isOnline(session) || !awake.has(session.machine))
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt)
      .map(session => ({
        address: addressOf(session),
        machine: session.machine,
        name: session.name,
        isOnline: isOnline(session),
        lastSeenAt: session.lastSeenAt,
      }))

    // Two processes can have one session open. It is one row, of the process that was here last.
    return [...new Map(rows.map(row => [row.address, row])).values()].sort((a, b) => a.address.localeCompare(b.address))
  }

  async function handle(req, res, answer) {
    const machine = machines.ofToken(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')
    if (!machine) {
      return answer(401, { code: 'bad-token', reason: 'The hub does not know this token.' })
    }
    prune()
    const route = `${req.method} ${req.url}`

    if (route === 'GET /v1/sessions') {
      const rows = list()

      return answer(200, { machine, machines: machines.names(), sessions: rows }, rows.map(row => `${row.address}${row.isOnline ? '' : '  (away)'}`).join('\n'))
    }
    if (route === 'POST /v1/send') {
      const form = new URLSearchParams(await readBody(req))
      const field = name => form.get(name) ?? ''
      const { status, ...sent } = send({
        machine, to: field('to'), from: field('from'), id: field('session'), listener: field('listener'), text: field('text'),
      })

      return answer(status, sent, sent.reason ?? `sent to ${sent.to}${sent.isOnline ? '' : ', which is away'}`)
    }
    if (route === 'POST /v1/poll' || route === 'POST /v1/leave') {
      const { session: id, listener, name, entered, holding } = parseObject(await readBody(req))
      if (!isId(id) || !isId(listener)) {
        return answer(400, { code: 'bad-session', reason: 'No valid session and listener ID.' })
      }
      if (route === 'POST /v1/poll') {
        return poll({ machine, id, listener, name: nameOf(name), entered: setOf(entered), holding: setOf(holding), res, answer })
      }
      leave({ machine, id, listener, entered: setOf(entered) })

      return answer(200, {}, '')
    }

    return answer(404, { code: 'no-route', reason: 'No such route.' })
  }

  return http.createServer((req, res) => {
    const isText = req.headers.accept === 'text/plain'
    const answer = (status, body, text = body.reason) => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(status, { 'content-type': isText ? 'text/plain; charset=utf-8' : 'application/json' })
        res.end(isText ? text : JSON.stringify(body))
      }
    }
    handle(req, res, answer).catch(error => {
      if (error?.code === 'TOO_BIG') {
        return answer(413, { code: 'too-big', reason: 'The message is too long.' })
      }
      console.error(error)
      answer(500, { code: 'failed', reason: 'The hub failed.' })
    })
  })
}

function parseObject(text) {
  try {
    return Object(JSON.parse(text))
  } catch {
    return {}
  }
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

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
