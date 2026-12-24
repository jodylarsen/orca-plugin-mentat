import fs from 'node:fs'
import pathMod from 'node:path'
import type { TicketItem } from './protocol'
import { errorMessage, opScopeMatchesProject, type SupervisorPaths } from './supervisor-state'

/** One row of briefings/openproject.json: [scope, title, status, owner, updatedAt, url, source, site, triage]. */
export type TrackerRow = unknown[]
export type TrackerIndex = Record<string, TrackerRow>

const OPENPROJECT_ENV_RE = /^(?:export\s+)?OPENPROJECT_URL=(.+)$/m
const TICKET_SOURCES = new Set<TicketItem['source']>(['openproject', 'jira', 'linear', 'other'])

function normaliseBaseUrl(raw: string): string {
  return raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\/+$/, '')
    .replace(/\/api\/v3$/i, '')
}

/** OpenProject base URL from the environment, else from ~/.env; '' when neither sets it. */
export function readOpenProjectBaseUrl(paths: SupervisorPaths, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = normaliseBaseUrl(env.OPENPROJECT_URL || '')
  if (fromEnv) return fromEnv
  const envPath = pathMod.join(paths.home, '.env')
  if (!fs.existsSync(envPath)) return ''
  const match = fs.readFileSync(envPath, 'utf8').match(OPENPROJECT_ENV_RE)
  return match ? normaliseBaseUrl(match[1]) : ''
}

/** The tracker index, or `{}` with an error message when it is missing or unreadable. */
export function readTrackerIndexSafe(paths: SupervisorPaths): { index: TrackerIndex; error?: string } {
  try {
    if (!fs.existsSync(paths.openprojectIndexPath)) return { index: {} }
    const raw: unknown = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { index: {}, error: 'Tracker index is not a JSON object' }
    }
    return { index: raw as TrackerIndex }
  } catch (err: unknown) {
    return { index: {}, error: `Tracker index unreadable: ${errorMessage(err)}` }
  }
}

/** The row for a key, only when it really is an array. */
export function indexRow(index: TrackerIndex, key: string): TrackerRow | undefined {
  const row = Object.prototype.hasOwnProperty.call(index, key) ? index[key] : undefined
  return Array.isArray(row) ? row : undefined
}

export function rowText(row: TrackerRow | undefined, col: number): string {
  const v = row?.[col]
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v)
}

function statusRank(status: string): number {
  if (/hold|block/i.test(status)) return 0
  if (/progress|scheduled|active/i.test(status)) return 1
  return 2
}

function ticketSource(row: TrackerRow, isNumeric: boolean): TicketItem['source'] {
  const src = rowText(row, 6) as TicketItem['source']
  if (TICKET_SOURCES.has(src)) return src
  return isNumeric ? 'openproject' : 'other'
}

/** Snapshot ticket rows, sorted on-hold first, then in progress, then the rest. */
export function buildTicketItems(index: TrackerIndex, coverageSlugs: string[], opBaseUrl: string): TicketItem[] {
  return Object.entries(index)
    .filter(([, row]) => Array.isArray(row) && row[1])
    .map(([rawId, row]) => {
      const rawScope = rowText(row, 0) || 'unassigned'
      const isNum = /^\d+$/.test(rawId)
      const explicitUrl = rowText(row, 5)
      return {
        id: isNum ? `OP${rawId}` : rawId,
        project: coverageSlugs.find((slug) => opScopeMatchesProject(rawScope, slug)) || rawScope,
        rawScope,
        title: rowText(row, 1),
        status: rowText(row, 2) || 'Open',
        owner: rowText(row, 3) || 'Unassigned',
        updatedAt: typeof row[4] === 'string' ? row[4] : null,
        url: explicitUrl || (isNum && opBaseUrl ? `${opBaseUrl}/work_packages/${rawId}` : null),
        source: ticketSource(row, isNum)
      }
    })
    .sort((a, b) => statusRank(a.status) - statusRank(b.status) || a.id.localeCompare(b.id, undefined, { numeric: true }))
}
