/** Node I/O used to fetch and verify the sources an owner brief cites. */
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { SourceMessage } from './blocker-brief'
import type { CliRunner } from './supervisor-state'

const INBOX_LIMIT = '2000'
const GIT_TIMEOUT_MS = 1500

function toSourceMessage(m: Record<string, unknown>): SourceMessage {
  const created = typeof m.created_at === 'string' ? Date.parse(m.created_at) : Number(m.at || 0)
  return {
    id: String(m.id),
    subject: String(m.subject ?? ''),
    body: String(m.body ?? ''),
    from: String(m.from_handle ?? m.from ?? ''),
    to: String(m.to_handle ?? m.to ?? ''),
    at: Number.isFinite(created) ? created : 0
  }
}

/**
 * Full bodies of the referenced orchestration messages on this host.
 * Snapshot messages are truncated, so the inbox is read in full once.
 */
export async function loadSourceMessages(ids: string[], cli: CliRunner): Promise<Map<string, SourceMessage>> {
  const wanted = new Set(ids)
  const out = new Map<string, SourceMessage>()
  if (wanted.size === 0) return out
  try {
    const res = await cli(['orchestration', 'inbox', '--environment', 'local', '--limit', INBOX_LIMIT, '--full'], {
      timeoutMs: 15000
    })
    const list: unknown[] = Array.isArray(res?.messages) ? res.messages : []
    for (const raw of list) {
      if (raw && typeof raw === 'object' && wanted.has(String((raw as { id?: unknown }).id))) {
        const msg = toSourceMessage(raw as Record<string, unknown>)
        out.set(msg.id, msg)
      }
    }
  } catch {
    // Messages stay absent; their sources are then reported as not found.
  }
  return out
}

export function gitCommitExists(repoDir: string, sha: string): Promise<boolean> {
  if (!repoDir || !fs.existsSync(repoDir) || !/^[0-9a-f]{7,40}$/i.test(sha)) return Promise.resolve(false)
  return new Promise((resolve) => {
    execFile('git', ['-C', repoDir, 'cat-file', '-e', `${sha}^{commit}`], { timeout: GIT_TIMEOUT_MS }, (err) =>
      resolve(!err)
    )
  })
}

/** A cited path exists as given (with ~ expanded), or relative to the repo or the home directory. */
export function sourceFileExists(ref: string, repoDir: string, homeDir: string): boolean {
  const cleaned = ref.trim().replace(/[:#]L?\d+(?:-\d+)?$/, '')
  const expanded = cleaned.startsWith('~/') ? path.join(homeDir, cleaned.slice(2)) : cleaned
  const candidates = path.isAbsolute(expanded)
    ? [expanded]
    : [repoDir ? path.join(repoDir, expanded) : '', path.join(homeDir, expanded)].filter(Boolean)
  return candidates.some((c) => fs.existsSync(c))
}

/**
 * Full latest messages of the given agent nodes (snapshot copies are truncated),
 * keyed by node id. Node ids are `agent:<host>:<paneKey>` with an optional `:<n>` suffix.
 */
export async function loadAgentMessages(
  nodes: Array<{ id: string; host?: string }>,
  cli: CliRunner
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const hosts = Array.from(new Set(nodes.map((n) => n.host || 'local')))
  await Promise.all(
    hosts.map(async (host) => {
      try {
        const res = await cli(['agent', 'list', '--environment', host], { timeoutMs: 15000 })
        const agents: unknown[] = Array.isArray(res?.agents) ? res.agents : []
        for (const node of nodes.filter((n) => (n.host || 'local') === host)) {
          const match = agents.find((raw) => {
            const a = raw as { paneKey?: unknown }
            const base = `agent:${host}:${String(a.paneKey ?? '')}`
            return Boolean(a.paneKey) && (node.id === base || node.id.startsWith(`${base}:`))
          }) as { lastAssistantMessage?: unknown } | undefined
          if (typeof match?.lastAssistantMessage === 'string') out.set(node.id, match.lastAssistantMessage)
        }
      } catch {
        // Fall back to the snapshot's shortened message.
      }
    })
  )
  return out
}
