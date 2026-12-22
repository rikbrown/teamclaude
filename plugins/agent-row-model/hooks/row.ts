import type { AgentInfo } from 'claude-code'

type Row = Pick<AgentInfo, 'label' | 'model' | 'effort' | 'startTime' | 'tokenCount'>

export function shortModel(model: string | undefined, effort: Row['effort']): string {
  if (!model) {
    return '?'
  }

  const name = model
    .replace(/^claude-/, '')
    .replace(/\[.*\]$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/(\d)-(?=\d)/g, '$1.')

  return effort === undefined ? name : `${name}-${effort}`
}

export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))

  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function tokens(count: number): string {
  return count >= 1000 ? `${Math.floor(count / 100) / 10}k` : String(count)
}

export function rowText(row: Row, now: number): string {
  return [
    row.label.replace(/\s+/g, ' ').trim() || 'agent',
    shortModel(row.model, row.effort),
    elapsed(now - row.startTime),
    `↓ ${tokens(row.tokenCount)}`,
  ].join(' · ')
}
