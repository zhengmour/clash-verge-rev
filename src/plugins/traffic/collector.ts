import { MihomoWebSocket } from 'tauri-plugin-mihomo-api'

import { getProxyView } from '@/services/cmds'

import { applyTrafficDelta, toDayKey } from './aggregate'
import {
  emptyLedger,
  getFlowEvidence,
  recordCoreWindow,
  type FlowEvidence,
} from './core-ledger'
import {
  clearTrafficStorage,
  createEmptyTrafficStore,
  loadTrafficStore,
  saveTrafficStore,
} from './storage'
import type {
  TrafficAmount,
  TrafficSession,
  TrafficSnapshot,
  TrafficStore,
} from './types'

const SAMPLE_THROTTLE_MS = 1_000
const NOTIFY_THROTTLE_MS = 500
const PERSIST_DEBOUNCE_MS = 5_000
const RECONNECT_DELAY_MS = 2_000
const WATCHDOG_INTERVAL_MS = 20_000
const STALE_SOCKET_MS = 45_000
const OUTBOUND_TYPES_INTERVAL_MS = 30_000

interface SeenConnection {
  upload: number
  download: number
}

let started = false
let store: TrafficStore = createEmptyTrafficStore()
let session: TrafficSession = {
  upload: 0,
  download: 0,
  startedAt: Date.now(),
  activeConnections: 0,
  online: false,
}
let revision = 0
let snapshot: TrafficSnapshot = { store, session, revision }

const listeners = new Set<() => void>()

let lastSeen = new Map<string, SeenConnection>()
let lastSampleAt = 0
let lastTotals: TrafficAmount | undefined
let streamInterrupted = false
let outboundTypes = new Map<string, string>()
let outboundTypesRequestedAt = 0
let connectedAt = 0
let pendingPayload: string | null = null
let sampleTimer: ReturnType<typeof setTimeout> | null = null
let notifyTimer: ReturnType<typeof setTimeout> | null = null
let lastNotifyAt = 0
let persistTimer: ReturnType<typeof setTimeout> | null = null
let socket: MihomoWebSocket | null = null
let connecting = false
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let watchdogTimer: ReturnType<typeof setInterval> | null = null

const publish = (immediate = false) => {
  const notify = () => {
    notifyTimer = null
    lastNotifyAt = Date.now()
    revision += 1
    snapshot = { store, session: { ...session }, revision }
    for (const listener of listeners) listener()
  }

  if (immediate) {
    if (notifyTimer) {
      window.clearTimeout(notifyTimer)
      notifyTimer = null
    }
    notify()
    return
  }

  if (notifyTimer) return

  const elapsed = Date.now() - lastNotifyAt
  if (elapsed >= NOTIFY_THROTTLE_MS) {
    notify()
    return
  }

  notifyTimer = window.setTimeout(notify, NOTIFY_THROTTLE_MS - elapsed)
}

const schedulePersist = () => {
  if (persistTimer) return
  persistTimer = window.setTimeout(() => {
    persistTimer = null
    saveTrafficStore(store)
  }, PERSIST_DEBOUNCE_MS)
}

const flushPersist = () => {
  if (persistTimer) {
    window.clearTimeout(persistTimer)
    persistTimer = null
  }
  saveTrafficStore(store)
}

const handlePageHide = () => {
  flushPersist()
}

const refreshOutboundTypes = (now: number) => {
  if (now - outboundTypesRequestedAt < OUTBOUND_TYPES_INTERVAL_MS) return
  outboundTypesRequestedAt = now

  void getProxyView()
    .then((view) => {
      const types = new Map<string, string>()
      for (const { name, type } of Object.values(view.records)) {
        if (types.has(name) && types.get(name) !== type) types.set(name, '')
        else types.set(name, type)
      }
      outboundTypes = types
    })
    .catch(() => {
      outboundTypes = new Map()
    })
}

const processPayload = (raw: string) => {
  let payload: IConnections
  try {
    payload = JSON.parse(raw) as IConnections
  } catch (error) {
    console.error('[traffic-plugin] Failed to parse connections payload', error)
    return
  }

  const now = Date.now()
  const totals = {
    upload: payload.uploadTotal,
    download: payload.downloadTotal,
  }
  if (!Number.isFinite(totals.upload) || !Number.isFinite(totals.download))
    return

  const connections = payload.connections ?? []
  const dayKey = toDayKey(new Date(now))
  const previousTotals = lastTotals
  refreshOutboundTypes(now)
  const reset =
    !!previousTotals &&
    (totals.upload < previousTotals.upload ||
      totals.download < previousTotals.download)
  const nextSeen = new Map<string, SeenConnection>()
  const flows: FlowEvidence[] = []

  for (const connection of connections) {
    if (!connection?.id) continue

    const upload = connection.upload ?? 0
    const download = connection.download ?? 0
    const previous = lastSeen.get(connection.id)
    nextSeen.set(connection.id, { upload, download })
    if (!previousTotals || reset) continue

    // An existing connection that reappears after a gap carries pre-gap bytes.
    const beganSinceLastSample = Date.parse(connection.start) >= lastSampleAt
    if (
      !previous &&
      (streamInterrupted || now - lastSampleAt > 5 * SAMPLE_THROTTLE_MS) &&
      !beganSinceLastSample
    )
      continue

    const delta = {
      upload: Math.max(0, upload - (previous?.upload ?? 0)),
      download: Math.max(0, download - (previous?.download ?? 0)),
    }
    if (delta.upload === 0 && delta.download === 0) continue

    applyTrafficDelta(store, dayKey, connection, delta, !previous)
    flows.push(getFlowEvidence(connection, delta, outboundTypes))
  }

  const delta =
    previousTotals && !reset
      ? {
          upload: totals.upload - previousTotals.upload,
          download: totals.download - previousTotals.download,
        }
      : { upload: 0, download: 0 }

  if (previousTotals) {
    const gap =
      reset || streamInterrupted || now - lastSampleAt > 5 * SAMPLE_THROTTLE_MS
    if (delta.upload || delta.download || flows.length || gap) {
      const day = (store.totals[dayKey] ??= { upload: 0, download: 0 })
      day.upload += delta.upload
      day.download += delta.download
      recordCoreWindow(
        (store.core ??= emptyLedger()),
        dayKey,
        now,
        delta,
        flows,
        gap,
      )
    }
  }

  lastSeen = nextSeen
  lastTotals = totals
  lastSampleAt = now
  streamInterrupted = false

  session = {
    ...session,
    upload: session.upload + delta.upload,
    download: session.download + delta.download,
    activeConnections: connections.length,
  }

  schedulePersist()
  publish()
}

const flushPendingSample = () => {
  sampleTimer = null
  const payload = pendingPayload
  pendingPayload = null
  if (!payload) return
  processPayload(payload)
}

const enqueueSample = (raw: string) => {
  pendingPayload = raw
  if (sampleTimer) return

  const elapsed = Date.now() - lastSampleAt
  if (elapsed >= SAMPLE_THROTTLE_MS) {
    flushPendingSample()
    return
  }

  sampleTimer = window.setTimeout(
    flushPendingSample,
    SAMPLE_THROTTLE_MS - elapsed,
  )
}

const clearReconnectTimer = () => {
  if (!reconnectTimer) return
  window.clearTimeout(reconnectTimer)
  reconnectTimer = null
}

const scheduleReconnect = () => {
  if (!started || reconnectTimer) return
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null
    void connect()
  }, RECONNECT_DELAY_MS)
}

const closeSocket = async () => {
  const current = socket
  socket = null
  if (!current) return

  try {
    await current.close()
  } catch (error) {
    console.warn('[traffic-plugin] Failed to close websocket', error)
  }
}

const reconnect = async () => {
  streamInterrupted = true
  outboundTypesRequestedAt = 0
  outboundTypes.clear()
  await closeSocket()
  session = { ...session, online: false, activeConnections: 0 }
  publish(true)
  scheduleReconnect()
}

const connect = async () => {
  if (socket || connecting || !started) return

  clearReconnectTimer()
  connecting = true

  try {
    const connected = await MihomoWebSocket.connect_connections()
    if (!started) {
      await connected.close()
      return
    }

    socket = connected
    connectedAt = Date.now()
    session = { ...session, online: true }
    publish(true)

    connected.addListener((message) => {
      if (socket !== connected) return
      if (message.type !== 'Text') return
      if (message.data.startsWith('Websocket error')) {
        void reconnect()
        return
      }
      enqueueSample(message.data)
    })
  } catch (error) {
    console.warn('[traffic-plugin] Failed to connect to the mihomo API', error)
    scheduleReconnect()
  } finally {
    connecting = false
  }
}

const handleWatchdog = () => {
  if (!started) return
  if (!socket) {
    void connect()
    return
  }
  // The host closes every websocket on some lifecycle events, and the kernel
  // may restart; reconnect when the stream went silent.
  const lastActivity = Math.max(lastSampleAt, connectedAt)
  if (lastActivity && Date.now() - lastActivity < STALE_SOCKET_MS) return
  void reconnect()
}

export const startTrafficCollector = () => {
  if (started) return
  started = true

  store = loadTrafficStore()
  session = { ...session, startedAt: Date.now() }
  publish(true)

  window.addEventListener('pagehide', handlePageHide)
  watchdogTimer = window.setInterval(handleWatchdog, WATCHDOG_INTERVAL_MS)
  void connect()
}

export const stopTrafficCollector = () => {
  if (!started) return
  started = false
  lastTotals = undefined
  lastSeen.clear()

  window.removeEventListener('pagehide', handlePageHide)

  if (watchdogTimer) {
    window.clearInterval(watchdogTimer)
    watchdogTimer = null
  }
  if (sampleTimer) {
    window.clearTimeout(sampleTimer)
    sampleTimer = null
  }
  if (notifyTimer) {
    window.clearTimeout(notifyTimer)
    notifyTimer = null
  }

  clearReconnectTimer()
  flushPersist()
  void closeSocket()
}

export const clearTrafficStats = () => {
  lastTotals = undefined
  lastSeen.clear()
  store = createEmptyTrafficStore()
  session = { ...session, upload: 0, download: 0 }
  clearTrafficStorage()
  publish(true)
}

export const getTrafficSnapshot = () => snapshot

export const subscribeTrafficStats = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
