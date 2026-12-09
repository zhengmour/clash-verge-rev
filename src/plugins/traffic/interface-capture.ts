import { Channel, invoke } from '@tauri-apps/api/core'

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
}

interface CaptureSample {
  timestamp: number
  bytes: number
  dropped_packets: number | null
  flows: InterfaceFlow[]
}

type CaptureEvent =
  | { event: 'Stdout' | 'Stderr' | 'Error'; payload: string }
  | { event: 'Terminated'; payload: { code: number | null } }

interface CaptureSnapshot {
  adapter: string
  running: boolean
  error: string
  samples: CaptureSample[]
  bytes: number
  dropped: number
}

const program = 'sidecar/verge-traffic-capture'
const options = { sidecar: true }
const listeners = new Set<() => void>()
let pid: number | undefined
let starting = false
let current: CaptureSnapshot = {
  adapter: '',
  running: false,
  error: '',
  samples: [],
  bytes: 0,
  dropped: 0,
}

const update = (change: Partial<CaptureSnapshot>) => {
  current = { ...current, ...change }
  for (const listener of listeners) listener()
}

export const listCaptureAdapters = async (): Promise<Adapter[]> => {
  const result = await invoke<{ code: number; stdout: string; stderr: string }>(
    'plugin:shell|execute',
    {
      program,
      args: ['adapters'],
      options,
    },
  )
  if (result.code !== 0)
    throw new Error(result.stderr || 'Capture adapter list unavailable')
  return JSON.parse(result.stdout) as Adapter[]
}

export const startInterfaceCapture = async (adapter: string) => {
  if (pid !== undefined || starting) return
  starting = true
  let terminated = false
  update({
    adapter,
    running: true,
    error: '',
    samples: [],
    bytes: 0,
    dropped: 0,
  })
  const onEvent = new Channel<CaptureEvent>()
  onEvent.onmessage = (message) => {
    switch (message.event) {
      case 'Stdout': {
        try {
          const sample = JSON.parse(message.payload) as CaptureSample
          update({
            samples: [...current.samples.slice(-299), sample],
            bytes: current.bytes + sample.bytes,
            dropped: current.dropped + (sample.dropped_packets ?? 0),
          })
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
        update({ running: false })
        break
    }
  }

  try {
    const child = await invoke<number>('plugin:shell|spawn', {
      program,
      args: ['capture', adapter],
      options,
      onEvent,
    })
    if (!terminated) pid = child
  } catch (error) {
    update({ running: false, error: String(error) })
  } finally {
    starting = false
  }
}

export const stopInterfaceCapture = async () => {
  if (pid !== undefined) {
    await invoke('plugin:shell|kill', { cmd: 'killChild', pid }).catch(
      (error) => {
        update({ error: String(error) })
      },
    )
  }
}

export const getInterfaceCapture = () => current

export const subscribeInterfaceCapture = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
