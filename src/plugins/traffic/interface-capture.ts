import {
  executeCaptureAdapters,
  killTrafficCapture,
  spawnTrafficCapture,
} from '@/services/traffic-capture'

interface Adapter {
  name: string
  description: string | null
}

interface InterfaceFlow {
  source: string
  destination: string
  source_port: number | null
  destination_port: number | null
  protocol: string
  direction: 'in' | 'out' | 'local' | 'other'
  bytes: number
  exporter?: string
}

interface CaptureSample {
  sniffnet_version: string
  timestamp: number
  bytes: number
  dropped_packets: number | null
  flows: InterfaceFlow[]
}

export type CaptureSource =
  | { mode: 'capture'; adapter: string }
  | { mode: 'ipfix'; bind: string; exporter: string }

interface CaptureSnapshot {
  source?: CaptureSource
  adapter: string
  running: boolean
  error: string
  history: CaptureHistory
}

const HISTORY_KEY = 'clash-verge.plugin.traffic-capture/v1'
const DAY_MS = 24 * 60 * 60 * 1000
const WINDOW_MS = 5 * 60 * 1000
const MAX_SOURCES = 4
const MAX_FLOWS = 12

type CaptureHistory = Record<string, CaptureSample[]>

const loadHistory = (): CaptureHistory => {
  try {
    const entries: unknown = JSON.parse(
      window.localStorage.getItem(HISTORY_KEY) ?? '{}',
    )
    if (!entries || typeof entries !== 'object') return {}
    return Object.fromEntries(
      Object.entries(entries)
        .slice(0, MAX_SOURCES)
        .filter(([, samples]) => Array.isArray(samples))
        .map(([source, samples]) => [
          source,
          samples
            .filter(
              (sample: CaptureSample) =>
                Number.isFinite(sample?.timestamp) &&
                sample.timestamp >= Date.now() - DAY_MS &&
                sample.timestamp <= Date.now() &&
                Number.isFinite(sample.bytes) &&
                sample.bytes >= 0 &&
                Array.isArray(sample.flows),
            )
            .slice(-288),
        ]),
    )
  } catch {
    return {}
  }
}

const sourceKey = (source: CaptureSource) =>
  source.mode === 'capture'
    ? JSON.stringify(['adapter', source.adapter])
    : JSON.stringify(['ipfix', source.bind, source.exporter])

const flowKey = (flow: InterfaceFlow) =>
  JSON.stringify([
    flow.source,
    flow.source_port,
    flow.destination,
    flow.destination_port,
    flow.protocol,
    flow.direction,
    flow.exporter,
  ])

const listeners = new Set<() => void>()
let pid: number | undefined
let starting = false
let persistTimer: number | undefined
let current: CaptureSnapshot = {
  adapter: '',
  running: false,
  error: '',
  history: loadHistory(),
}

const update = (change: Partial<CaptureSnapshot>) => {
  current = { ...current, ...change }
  for (const listener of listeners) listener()
}

const flushHistory = () => {
  if (persistTimer !== undefined) window.clearTimeout(persistTimer)
  persistTimer = undefined
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(current.history))
  } catch {
    update({
      error: 'Network observation history is available in memory only.',
    })
  }
}

const record = (source: CaptureSource, sample: CaptureSample) => {
  const key = sourceKey(source)
  const timestamp = Math.floor(sample.timestamp / WINDOW_MS) * WINDOW_MS
  const history =
    current.history[key]?.filter(
      (window) => window.timestamp >= sample.timestamp - DAY_MS,
    ) ?? []
  const previous = history[history.length - 1]
  const sameWindow = previous?.timestamp === timestamp
  const highest = new Map(
    (sameWindow ? previous.flows : []).map((flow) => [flowKey(flow), flow]),
  )
  for (const flow of sample.flows) {
    const id = flowKey(flow)
    highest.set(id, {
      ...flow,
      bytes: (highest.get(id)?.bytes ?? 0) + flow.bytes,
    })
  }
  const window: CaptureSample = {
    ...sample,
    timestamp,
    bytes: sample.bytes + (sameWindow ? previous.bytes : 0),
    dropped_packets:
      (sample.dropped_packets ?? 0) +
      (sameWindow ? (previous.dropped_packets ?? 0) : 0),
    flows: [...highest.values()]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, MAX_FLOWS),
  }
  if (sameWindow) history.pop()
  history.push(window)
  const rest = Object.entries(current.history)
    .filter(([source]) => source !== key)
    .slice(0, MAX_SOURCES - 1)
  update({ history: Object.fromEntries([[key, history.slice(-288)], ...rest]) })
  if (persistTimer === undefined) persistTimer = windowTimer()
}

const windowTimer = () => window.setTimeout(flushHistory, 5000)

export const getCaptureWindows = (
  history: CaptureHistory,
  source: CaptureSource,
) =>
  (history[sourceKey(source)] ?? []).filter(
    (sample) => sample.timestamp >= Date.now() - DAY_MS,
  )

export const clearCaptureHistory = () => {
  update({ history: {} })
  flushHistory()
}

if (typeof window !== 'undefined')
  window.addEventListener('pagehide', flushHistory)

export const listCaptureAdapters = async (): Promise<Adapter[]> => {
  const result = await executeCaptureAdapters()
  if (result.code !== 0)
    throw new Error(result.stderr || 'Capture adapter list unavailable')
  return JSON.parse(result.stdout) as Adapter[]
}

export const startInterfaceCapture = async (source: CaptureSource) => {
  if (pid !== undefined || starting) return
  starting = true
  const adapter = source.mode === 'capture' ? source.adapter : ''
  const args: Parameters<typeof spawnTrafficCapture>[0] =
    source.mode === 'capture'
      ? ['capture', source.adapter, '-']
      : ['ipfix', source.bind, source.exporter]
  let terminated = false
  update({
    source,
    adapter,
    running: true,
    error: '',
  })
  const receive: Parameters<typeof spawnTrafficCapture>[1] = (message) => {
    switch (message.event) {
      case 'Stdout': {
        try {
          const sample = JSON.parse(message.payload) as CaptureSample
          if (sample.bytes > 0 || sample.dropped_packets) record(source, sample)
        } catch {
          update({ error: 'The capture component returned an invalid sample.' })
        }
        break
      }
      case 'Stderr':
      case 'Error':
        update({ error: message.payload })
        break
      case 'Terminated':
        terminated = true
        pid = undefined
        flushHistory()
        update({ running: false })
        break
    }
  }

  try {
    const child = await spawnTrafficCapture(args, receive)
    if (!terminated) pid = child
  } catch (error) {
    update({ running: false, error: String(error) })
  } finally {
    starting = false
  }
}

export const stopInterfaceCapture = async () => {
  if (pid !== undefined) {
    await killTrafficCapture(pid).catch((error) => {
      update({ error: String(error) })
    })
  }
}

export const getInterfaceCapture = () => current

export const subscribeInterfaceCapture = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
