import type { EngineInterface, HttpResponse, Register } from 'claude-code'

import { type Mail, type Row, frameMail, listRows, parseSettings } from './mail'

const POLL_TIMEOUT_MS = 65_000
const CALL_TIMEOUT_MS = 15_000
const UNCONFIGURED_WAIT_MS = 60_000
const MAX_BACKOFF_MS = 30_000
const FAILURES_BEFORE_NOTICE = 3

type Hub = { url: string; token: string }

type Sessions = { machine: string; machines: string[]; sessions: Row[] }

type Sent = { to: string; isOnline: boolean } | { to?: undefined; reason: string }

type RunningSession = { path: string; sessionId?: string; name?: string }

// The hub keeps one mailbox for each listener. It follows this process through /clear and /resume.
const listener = crypto.randomUUID()
let isListening = false
let inbox: Mail[] = []
let entered: string[] = []
let isEntering = false
let sessionFile: string | undefined
let machines: string[] | undefined
const notices: { inbox?: string; poll?: string } = {}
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
  init: { body?: string; timeoutMs?: number } = {},
): Promise<HttpResponse> {
  return $.http.fetch(`${hub.url}/v1/${route}`, {
    method: init.body === undefined ? 'GET' : 'POST',
    timeoutMs: CALL_TIMEOUT_MS,
    ...init,
    headers: { authorization: `Bearer ${hub.token}` },
  })
}

async function readSessions($: EngineInterface, hub: Hub): Promise<Sessions | undefined> {
  try {
    const response = await call($, hub, 'sessions')
    const answer = JSON.parse(response.text) as Sessions
    if (!response.ok) {
      return undefined
    }
    machines = answer.machines

    return answer
  } catch {
    return undefined
  }
}

// The plugin has one status line, and both loops can have something to say.
function setNotice($: EngineInterface, loop: 'inbox' | 'poll', text: string | undefined): void {
  if (notices[loop] !== text) {
    notices[loop] = text
    $.ui.status(notices.inbox ?? notices.poll)
  }
}

const backoff = (failures: number): number => Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** (failures - 1))

async function readSession($: EngineInterface, path: string): Promise<RunningSession | undefined> {
  try {
    return { ...(JSON.parse(await $.fs.read(path)) as RunningSession), path }
  } catch {
    return undefined
  }
}

// Claude Code keeps one file for each running session, and its `name` is the one ListAgents shows.
async function runningSessions($: EngineInterface): Promise<RunningSession[]> {
  const dir = `${(await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await $.env.get('HOME')}/.claude`}/sessions`
  const files = await $.fs.list(dir).catch(() => [])
  const read = files.filter(({ name }) => name.endsWith('.json')).map(({ name }) => readSession($, `${dir}/${name}`))

  return (await Promise.all(read)).filter(session => session !== undefined)
}

async function sessionName($: EngineInterface, id: string): Promise<string> {
  const known = sessionFile ? await readSession($, sessionFile) : undefined
  const own = known?.sessionId === id ? known : (await runningSessions($)).find(session => session.sessionId === id)
  sessionFile = own?.path

  return own?.name || (await $.session.cwd()).split('/').at(-1) || 'unnamed'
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
      const { drop } = await $.prompt.submit({ text: frameMail(batch), wait: false })
      if (drop !== undefined) {
        drops += 1
        if (drops >= FAILURES_BEFORE_NOTICE) {
          setNotice($, 'inbox', `session-mail: ${batch.length} message(s) wait, because their prompt is refused (${drop})`)
        }
        await $.clock.sleep(backoff(drops))
        continue
      }
      setNotice($, 'inbox', undefined)
      drops = 0
      inbox = inbox.slice(batch.length)
      entered = [...entered, ...batch.map(mail => mail.id)]
    }
  } finally {
    isEntering = false
  }
}

async function pollOnce($: EngineInterface, hub: Hub): Promise<void> {
  const session = await $.session.id()
  const name = await sessionName($, session)
  const reported = entered
  const body = JSON.stringify({ listener, session, name, entered: reported, holding: inbox.map(mail => mail.id) })
  const response = await call($, hub, 'poll', { body, timeoutMs: POLL_TIMEOUT_MS })
  if (!response.ok) {
    throw new Error(response.status === 401 ? 'the hub refused the token' : `the hub answered ${response.status}`)
  }
  const answer = JSON.parse(response.text) as { mail: Mail[]; machines: string[] }
  if (!isListening) {
    return
  }
  machines = answer.machines
  entered = entered.filter(id => !reported.includes(id))
  inbox = [...inbox, ...answer.mail]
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
      setNotice($, 'poll', undefined)
      failures = 0
    } catch (error) {
      failures += 1
      if (failures >= FAILURES_BEFORE_NOTICE) {
        setNotice($, 'poll', `session-mail: no mail from other machines (${error instanceof Error ? error.message : error})`)
      }
      await $.clock.sleep(backoff(failures))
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
    const isOver = isListening && e.reason !== 'clear' && e.reason !== 'resume'
    if (isOver) {
      isListening = false
    }
    const hub = isOver ? await readHub($) : undefined
    if (hub) {
      const body = JSON.stringify({ listener, session: e.sessionId, entered })
      await call($, hub, 'leave', { body, timeoutMs: 1_000 }).catch(() => undefined)
    }

    return next(e)
  })

  on('session.send', async ($, e, next) => {
    // SendMessage reports Claude Code's own result once next() has run, even when this hook returns another one.
    // So the machine names decide who delivers, before any next().
    const slash = e.to.indexOf('/')
    const hub = slash > 0 ? await readHub($) : undefined
    if (hub && !machines) {
      await readSessions($, hub)
    }
    if (!hub || !machines?.includes(e.to.slice(0, slash))) {
      return next(e)
    }
    const session = await $.session.id()
    const form = { to: e.to, from: await sessionName($, session), session, listener: isListening ? listener : '', text: e.text }
    const body = Object.entries(form)
      .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
      .join('&')
    let answer: Sent
    try {
      const response = await call($, hub, 'send', { body })
      answer = JSON.parse(response.text) as Sent
      if (answer.to === undefined && !answer.reason) {
        throw new Error(`status ${response.status}`)
      }
    } catch (error) {
      return {
        isDelivered: false,
        reason: `The session mail hub gave no valid answer (${error}), so it is unknown whether the message arrived.`,
      }
    }
    if (answer.to === undefined) {
      return { isDelivered: false, reason: answer.reason }
    }
    queuedFor.delete(e.to)
    if (!answer.isOnline) {
      queuedFor.set(e.to, `${answer.to} is away: its machine sleeps, or the session has ended. The hub keeps the message and delivers it if that session comes back within 7 days.`)
    }

    return { isDelivered: true }
  }).catch(() => ({ isDelivered: false, reason: 'Not sent: the session-mail plugin failed.' }))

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
    const answer = await readSessions($, hub)
    const rows = answer
      ? listRows(answer.sessions.filter(row => row.machine !== answer.machine), await $.clock.now())
      : 'Sessions on other machines: unknown, because the session mail hub does not answer.'
    if (!rows) {
      return out
    }

    return { ...out, result: { ...out.result, listing: `${out.result.listing}\n\n${rows}` } }
  }).catch(($, e, next) => next(e))
}
