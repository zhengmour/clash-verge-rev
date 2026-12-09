import { Channel, invoke } from '@tauri-apps/api/core'

type CaptureEvent =
  | { event: 'Stdout' | 'Stderr' | 'Error'; payload: string }
  | { event: 'Terminated'; payload: { code: number | null } }

const program = 'sidecar/verge-traffic-capture'
const options = { sidecar: true }

export const executeCaptureAdapters = () =>
  invoke<{ code: number; stdout: string; stderr: string }>(
    'plugin:shell|execute',
    {
      program,
      args: ['adapters'],
      options,
    },
  )

export const spawnTrafficCapture = (
  args: [mode: 'capture' | 'ipfix', source: string, exporter: string],
  listener: (event: CaptureEvent) => void,
) => {
  const onEvent = new Channel<CaptureEvent>()
  onEvent.onmessage = listener
  return invoke<number>('plugin:shell|spawn', {
    program,
    args,
    options,
    onEvent,
  })
}

export const killTrafficCapture = (pid: number) =>
  invoke('plugin:shell|kill', { cmd: 'killChild', pid })
