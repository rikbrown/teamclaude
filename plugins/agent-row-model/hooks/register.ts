import type { AgentStatus, Register } from 'claude-code'

import { rowText } from './row'

const TICK_MS = 1000
const ENDED: readonly AgentStatus[] = ['completed', 'failed', 'killed']

export const register: Register = on => {
  let isTickPending = false

  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    // The engine redraws a row only when a prop changes, so the elapsed time needs a timer.
    if (!isTickPending && !ENDED.includes(e.props.status)) {
      isTickPending = true
      $.clock.after(TICK_MS, () => {
        isTickPending = false
        $.ui.invalidate('ui.render')
      })
    }

    return next({ ...e, props: { ...e.props, body: rowText(e.props, await $.clock.now()) } })
  })
}
