import type { TrafficAmount } from './types'

type CoreRoute = 'proxy' | 'direct' | 'unknown'

export interface FlowEvidence extends TrafficAmount {
  id: string
  endpoint: string
  sourceAddress?: string
  sourcePort?: number
  destinationAddress?: string
  destinationPort?: number
  network?: string
  process: string
  rule: string
  chain: string[]
  route: CoreRoute
}

export interface CoreCoverage extends TrafficAmount {
  attributedUpload: number
  attributedDownload: number
  direct: number
  proxy: number
  unknownRoute: number
  gaps: number
}

export interface TrafficWindow extends CoreCoverage {
  flows: FlowEvidence[]
}

export interface CoreLedger {
  days: Record<string, CoreCoverage>
  windows: Record<string, TrafficWindow>
}

const FIVE_MINUTES = 5 * 60 * 1000
const DETAIL_RETENTION = 24 * 60 * 60 * 1000
const TOP_FLOWS = 8
const NON_PROXY_TYPES = new Set([
  'reject',
  'rejectdrop',
  'pass',
  'passrule',
  'dns',
  'selector',
  'fallback',
  'urltest',
  'loadbalance',
])

export const emptyCoverage = (): CoreCoverage => ({
  upload: 0,
  download: 0,
  attributedUpload: 0,
  attributedDownload: 0,
  direct: 0,
  proxy: 0,
  unknownRoute: 0,
  gaps: 0,
})

export const emptyLedger = (): CoreLedger => ({ days: {}, windows: {} })

const bytes = (flow: TrafficAmount) => flow.upload + flow.download

export const unattributed = (coverage: CoreCoverage) =>
  Math.max(0, coverage.upload - coverage.attributedUpload) +
  Math.max(0, coverage.download - coverage.attributedDownload)

export const getFlowEvidence = (
  connection: IConnectionsItem,
  amount: TrafficAmount,
  outboundTypes: ReadonlyMap<string, string>,
): FlowEvidence => {
  const metadata = connection.metadata
  const chain = (connection.chains ?? [])
    .slice(0, 12)
    .map((part) => part.slice(0, 120))
  const outbound = chain[0]?.trim()
  const type = outbound ? outboundTypes.get(outbound)?.toLowerCase() : undefined
  const route =
    type === 'direct' ||
    type === 'compatible' ||
    (!type && outbound === 'DIRECT')
      ? 'direct'
      : !type || NON_PROXY_TYPES.has(type)
        ? 'unknown'
        : 'proxy'

  return {
    ...amount,
    id: connection.id,
    endpoint: (
      metadata?.host ||
      metadata?.destinationIP ||
      metadata?.remoteDestination ||
      ''
    ).slice(0, 255),
    sourceAddress: metadata?.sourceIP,
    sourcePort: Number(metadata?.sourcePort) || undefined,
    destinationAddress: metadata?.destinationIP,
    destinationPort: Number(metadata?.destinationPort) || undefined,
    network: metadata?.network,
    process: (metadata?.process || metadata?.processPath || '').slice(0, 255),
    rule: [connection.rule, connection.rulePayload]
      .filter(Boolean)
      .join(' ')
      .slice(0, 255),
    chain,
    route,
  }
}

export const addCoverage = (target: CoreCoverage, source: CoreCoverage) => {
  for (const field of Object.keys(emptyCoverage()) as (keyof CoreCoverage)[]) {
    target[field] += source[field]
  }
}

export const pruneWindows = (ledger: CoreLedger, now = Date.now()) => {
  const cutoff = now - DETAIL_RETENTION
  for (const key of Object.keys(ledger.windows)) {
    if (Number(key) < cutoff) delete ledger.windows[key]
  }
}

export const recordCoreWindow = (
  ledger: CoreLedger,
  dayKey: string,
  now: number,
  delta: TrafficAmount,
  flows: FlowEvidence[],
  gap: boolean,
) => {
  const coverage = emptyCoverage()
  coverage.upload = delta.upload
  coverage.download = delta.download
  coverage.gaps = Number(gap)
  for (const flow of flows) {
    coverage.attributedUpload += flow.upload
    coverage.attributedDownload += flow.download
    const field = flow.route === 'unknown' ? 'unknownRoute' : flow.route
    coverage[field] += bytes(flow)
  }

  const day = (ledger.days[dayKey] ??= emptyCoverage())
  addCoverage(day, coverage)
  const key = String(Math.floor(now / FIVE_MINUTES) * FIVE_MINUTES)
  const window = (ledger.windows[key] ??= { ...emptyCoverage(), flows: [] })
  addCoverage(window, coverage)

  const top = new Map(window.flows.map((flow) => [flow.id, flow]))
  for (const flow of flows) {
    const previous = top.get(flow.id)
    top.set(
      flow.id,
      previous
        ? {
            ...flow,
            upload: previous.upload + flow.upload,
            download: previous.download + flow.download,
          }
        : flow,
    )
  }
  window.flows = [...top.values()]
    .sort((left, right) => bytes(right) - bytes(left))
    .slice(0, TOP_FLOWS)
  pruneWindows(ledger, now)
}

export const coreCounterDelta = (
  previous: TrafficAmount | undefined,
  next: TrafficAmount,
) => {
  const reset =
    previous !== undefined &&
    (next.upload < previous.upload || next.download < previous.download)
  return {
    reset,
    delta:
      previous && !reset
        ? {
            upload: next.upload - previous.upload,
            download: next.download - previous.download,
          }
        : { upload: 0, download: 0 },
  }
}

type Finding = 'largeFlow' | 'spike' | 'sustained' | 'newDestination'
const MIB = 1024 * 1024

export const investigateWindows = (windows: Record<string, TrafficWindow>) => {
  const inTime = Object.entries(windows).sort(
    (a, b) => Number(a[0]) - Number(b[0]),
  )
  const seenEndpoints = new Set<string>()
  let observedWindows = 0
  return inTime
    .map(([key, window], index) => {
      const reasons: Finding[] = []
      if (!window.gaps) {
        if (
          observedWindows >= 6 &&
          window.flows.some(
            (flow) =>
              flow.endpoint &&
              bytes(flow) >= 64 * MIB &&
              !seenEndpoints.has(flow.endpoint.toLowerCase()),
          )
        )
          reasons.push('newDestination')
        observedWindows += 1
        const earlier = inTime.slice(Math.max(0, index - 24), index)
        const baseline = earlier
          .filter(([, previous]) => !previous.gaps)
          .map(([, previous]) => bytes(previous))
          .sort((a, b) => a - b)
        const median = baseline[Math.floor(baseline.length / 2)] ?? 0
        if (window.flows.some((flow) => bytes(flow) >= 100 * MIB))
          reasons.push('largeFlow')
        if (
          baseline.length >= 6 &&
          bytes(window) >= 32 * MIB &&
          bytes(window) > 3 * median
        )
          reasons.push('spike')
        const preceding = earlier.slice(-2)
        if (
          bytes(window) >= 64 * MIB &&
          preceding.length === 2 &&
          preceding.every(
            ([time, previous], position) =>
              !previous.gaps &&
              Number(key) - Number(time) === (2 - position) * FIVE_MINUTES &&
              bytes(previous) >= 64 * MIB,
          )
        )
          reasons.push('sustained')
      }
      for (const flow of window.flows) {
        if (flow.endpoint) seenEndpoints.add(flow.endpoint.toLowerCase())
      }
      return { key, window, reasons }
    })
    .filter(({ window }) => bytes(window) > 0 || window.gaps > 0)
    .sort(
      (a, b) =>
        Number(b.reasons.length > 0) - Number(a.reasons.length > 0) ||
        bytes(b.window) - bytes(a.window) ||
        Number(b.key) - Number(a.key),
    )
}
