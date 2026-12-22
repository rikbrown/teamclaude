import type { EngineInterface, HttpResponse, Register } from 'claude-code'

import { type Mail, type Row, frameMail, listRows, parseSettings } from './mail'

const POLL_TIMEOUT_MS = 65_000
const CALL_TIMEOUT_MS = 15_000
const UNCONFIGURED_WAIT_MS = 60_000
const MAX_BACKOFF_MS = 30_000
const FAILURES_BEFORE_NOTICE = 3
const MAX_DROPS = 10
const REMOTE = /^[a-z0-9][a-z0-9-]*\/./

type Hub = { url: string; token: string }

// The hub keeps one mailbox for each listener. It follows this process through /clear and /resume.
const listener = crypto.randomUUID()
let isListening = false
let inbox: Mail[] = []
let entered: number[] = []
let isEntering = false
let sessionFile: string | undefined
const queuedFor = new Map<string, string>()

async function readHub($: EngineInterface): Promise<Hub | undefined> {
  const path = (await $.env.get('SESSION_MAIL_CONFIG')) ?? `${await $.env.get('HOME')}/.config/session-mail/env`
  if (!(await $.fs.exists(path))) {
    return undefined
  }
  const { SESSION_MAIL_HUB: url, SESSION_MAIL_TOKEN: token } = parseSettings(await $.fs.read(path))

  return url && token ? { url, token } : undefined
}

async function call(
  $: EngineInterface,
  hub: Hub,
  route: string,
  query: Record<string, string | number> = {},
  init: { method?: string; body?: string; timeoutMs?: number } = {},
): Promise<HttpResponse> {
  const search = Object.entries(query)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&')

  return $.http.fetch(`${hub.url}/v1/${route}?${search}`, {
    method: 'POST',
    timeoutMs: CALL_TIMEOUT_MS,
    ...init,
    headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'text/plain' },
  })
}

// Claude Code keeps one file for each running session, and its `name` is the one ListAgents shows.
async function sessionName($: EngineInterface, id: string): Promise<string> {
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await $.env.get('HOME')}/.claude`
  const nameIn = async (path: string): Promise<string | undefined> => {
    try {
      const file = JSON.parse(await $.fs.read(path)) as { sessionId?: string; name?: string }

      return file.sessionId === id ? (file.name ?? '') : undefined
    } catch {
      return undefined
    }
  }
  const known = sessionFile ? await nameIn(sessionFile) : undefined
  if (known) {
    return known
  }
  const files = await $.fs.list(`${config}/sessions`).catch(() => [])
  for (const { name } of files.filter(entry => entry.name.endsWith('.json'))) {
    const path = `${config}/sessions/${name}`
    const found = await nameIn(path)
    if (found !== undefined) {
      sessionFile = path
      if (found) {
        return found
      }
    }
  }

  return (await $.session.cwd()).split('/').at(-1) || 'unnamed'
}

// A busy session takes the prompt between two tool calls, so mail that comes meanwhile joins the next prompt.
async function enterInbox($: EngineInterface): Promise<void> {
  if (isEntering) {
    return
  }
  isEntering = true
  let drops = 0
  try {
    while (inbox.length > 0) {
      const batch = inbox
      const outcome = await $.prompt.submit({ text: frameMail(batch), wait: false })
      if (outcome.drop !== undefined && ++drops < MAX_DROPS) {
        await $.clock.sleep(5_000)
        continue
      }
      if (outcome.drop !== undefined) {
        $.ui.log(`session-mail: gave up on ${batch.length} message(s): ${outcome.drop}`)
      }
      drops = 0
      inbox = inbox.slice(batch.length)
      entered = [...entered, ...batch.map(mail => mail.seq)]
    }
  } finally {
    isEntering = false
  }
}

async function pollOnce($: EngineInterface, hub: Hub): Promise<void> {
  const session = await $.session.id()
  const name = await sessionName($, session)
  const reported = entered
  const body = JSON.stringify({ listener, session, name, entered: reported, holding: inbox.map(mail => mail.seq) })
  const response = await call($, hub, 'poll', {}, { body, timeoutMs: POLL_TIMEOUT_MS })
  if (!response.ok) {
    throw new Error(response.status === 401 ? 'the hub refused the token' : `the hub answered ${response.status}`)
  }
  entered = entered.filter(seq => !reported.includes(seq))
  const { mail } = JSON.parse(response.text) as { mail: Mail[] }
  inbox = [...inbox, ...mail]
  void enterInbox($).catch(error => $.ui.log(`session-mail: could not deliver mail: ${error}`))
}

async function listen($: EngineInterface): Promise<void> {
  if (isListening) {
    return
  }
  isListening = true
  let failures = 0
  while (isListening) {
    try {
      const hub = await readHub($)
      if (!hub) {
        await $.clock.sleep(UNCONFIGURED_WAIT_MS)
        continue
      }
      await pollOnce($, hub)
      if (failures >= FAILURES_BEFORE_NOTICE) {
        $.ui.status(undefined)
      }
      failures = 0
    } catch (error) {
      failures += 1
      if (failures === FAILURES_BEFORE_NOTICE) {
        $.ui.status(`session-mail: no mail from other machines (${error instanceof Error ? error.message : error})`)
      }
      await $.clock.sleep(Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** (failures - 1)))
    }
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (e.isInteractive) {
      void listen($)
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const isOver = e.reason !== 'clear' && e.reason !== 'resume'
    const hub = isListening && isOver ? await readHub($) : undefined
    if (hub) {
      isListening = false
      await call($, hub, 'leave', {}, { body: JSON.stringify({ listener, entered }), timeoutMs: 1_000 }).catch(() => undefined)
    }

    return next(e)
  })

  on('session.send', async ($, e, next) => {
    const hub = REMOTE.test(e.to) ? await readHub($) : undefined
    if (!hub) {
      return next(e)
    }
    queuedFor.delete(e.to)
    const session = await $.session.id()
    const from = await sessionName($, session)
    let response: HttpResponse
    try {
      response = await call($, hub, 'send', { to: e.to, from, session, ...(isListening ? { listener } : {}) }, { body: e.text })
    } catch (error) {
      const local = await next(e)

      return local.isDelivered
        ? local
        : { isDelivered: false, reason: `Not sent: the session mail hub does not answer (${error}).` }
    }
    const answer = JSON.parse(response.text) as { code?: string; reason?: string; isOnline?: boolean }
    if (answer.code === 'unknown-machine') {
      return next(e)
    }
    if (!response.ok) {
      return { isDelivered: false, reason: answer.reason ?? `The session mail hub answered ${response.status}.` }
    }
    if (!answer.isOnline) {
      queuedFor.set(e.to, `${e.to} is away: its machine sleeps, or the session has ended. The hub keeps the message and delivers it if that session comes back.`)
    }

    return { isDelivered: true }
  }).catch(($, e, next) =>
    next.called ? next(e) : { isDelivered: false, reason: 'Not sent: the session-mail plugin failed.' },
  )

  on('tool.call', { tool: 'SendMessage' }, async ($, e, next) => {
    const out = await next(e)
    const note = queuedFor.get(String(e.to))
    queuedFor.delete(String(e.to))
    if (!note || out.deny !== undefined || out.isError) {
      return out
    }

    return { ...out, context: [...(out.context ?? []), note] }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'ListAgents' }, async ($, e, next) => {
    const out = await next(e)
    const hub = e.cursor === undefined ? await readHub($) : undefined
    if (!hub || out.deny !== undefined || out.isError) {
      return out
    }
    const response = await call($, hub, 'sessions', {}, { method: 'GET' }).catch(() => undefined)
    const answer = response?.ok ? (JSON.parse(response.text) as { machine: string; sessions: Row[] }) : undefined
    const rows = answer
      ? listRows(answer.sessions.filter(row => row.machine !== answer.machine), await $.clock.now())
      : 'Sessions on other machines: unknown, because the session mail hub does not answer.'
    if (!rows) {
      return out
    }

    return { ...out, result: { ...out.result, listing: `${out.result.listing}\n\n${rows}` } }
  }).catch(($, e, next) => next(e))
}
