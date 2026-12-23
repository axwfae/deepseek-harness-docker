import { checkForUpdate, downloadBinary, type ResolvedBinary, type UpdateChannel } from './binary.js'

interface Options {
  channel: UpdateChannel
  updateIntervalHours: number
  signal: AbortSignal
  current: () => Promise<string>
  activate: (binary: ResolvedBinary) => Promise<void>
  warn: (message: string) => void
}

const HOUR = 3600_000
const MAX_TIMER = 2_147_483_647

/** One check at a time, including installation. A restart resumes the
 * unused part of the interval. Long intervals need more than one Node timer. */
export function startUpdates(options: Options): () => string[] {
  const { channel, updateIntervalHours, signal, warn } = options
  let timer: NodeJS.Timeout | undefined
  let checkedAt: number | undefined
  let next: number | undefined
  let latest: string | undefined
  let pending: string | undefined
  let lastError: string | undefined
  let phase = 'starting'

  function schedule(at: number): void {
    if (signal.aborted) return
    next = at
    const delay = Math.max(1, at - Date.now())
    timer = setTimeout(
      () => {
        if (delay > MAX_TIMER) schedule(at)
        else void tick()
      },
      Math.min(MAX_TIMER, delay),
    )
    timer.unref()
  }

  async function tick(): Promise<void> {
    next = undefined
    try {
      const current = await options.current()
      signal.throwIfAborted()
      phase = 'checking'
      checkedAt = Date.now()
      const info = await checkForUpdate(current, channel, updateIntervalHours, { signal, warn })
      signal.throwIfAborted()
      checkedAt = info.checkedAt
      latest = info.latest
      if (info.newer) {
        pending = latest
        phase = 'downloading'
        const path = await downloadBinary(latest, { timeoutMs: 300_000, signal, digest: info.digest, pending: true })
        signal.throwIfAborted()
        phase = 'waiting for a safe restart'
        await options.activate({ version: latest, path, source: 'release' })
      }
      phase = 'idle'
      lastError = undefined
      schedule(checkedAt + updateIntervalHours * HOUR)
    } catch (err) {
      if (signal.aborted) return
      phase = 'retry scheduled'
      lastError = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 500)
      warn(`auto-update failed: ${lastError}`)
      schedule(Date.now() + HOUR)
    } finally {
      pending = undefined
    }
  }

  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  void tick()
  return () => [
    `auto-update: ${phase} (${channel}, every ${updateIntervalHours}h)`,
    `last check: ${checkedAt === undefined ? 'never' : new Date(checkedAt).toISOString()}`,
    `latest known: ${latest ? 'v' + latest : 'unknown'}`,
    `pending update: ${pending ? 'v' + pending : 'none'}`,
    `next check: ${next === undefined ? 'in progress' : new Date(next).toISOString()}`,
    `last update error: ${lastError ?? 'none'}`,
  ]
}
