import {
  Alert,
  Box,
  Button,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { formatTraffic } from './aggregate'
import type { CoreLedger } from './core-ledger'
import {
  getCaptureWindows,
  getInterfaceCapture,
  listCaptureAdapters,
  startInterfaceCapture,
  stopInterfaceCapture,
  subscribeInterfaceCapture,
} from './interface-capture'

const endpoint = (ip: string, port: number | null) =>
  port === null ? ip : ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`

export const TrafficInterfaces = ({ ledger }: { ledger?: CoreLedger }) => {
  const { t } = useTranslation()
  const capture = useSyncExternalStore(
    subscribeInterfaceCapture,
    getInterfaceCapture,
  )
  const [adapter, setAdapter] = useState(capture.adapter)
  const [mode, setMode] = useState<'capture' | 'ipfix'>(
    capture.source?.mode ?? 'capture',
  )
  const [bind, setBind] = useState(
    capture.source?.mode === 'ipfix' ? capture.source.bind : '127.0.0.1:4739',
  )
  const [exporter, setExporter] = useState(
    capture.source?.mode === 'ipfix' ? capture.source.exporter : '127.0.0.1',
  )
  const source =
    mode === 'capture'
      ? ({ mode, adapter } as const)
      : ({ mode, bind: bind.trim(), exporter: exporter.trim() } as const)
  const selectedSource =
    capture.running && capture.source ? capture.source : source
  const displayingRemote = selectedSource.mode === 'ipfix'
  const [adapters, setAdapters] = useState<
    Awaited<ReturnType<typeof listCaptureAdapters>>
  >([])
  const configured =
    source.mode === 'capture'
      ? adapters.some((item) => item.name === adapter)
      : !!(source.bind && source.exporter)
  const [available, setAvailable] = useState(true)
  const [sampleTimestamp, setSampleTimestamp] = useState<number>()
  useEffect(() => {
    let active = true
    void listCaptureAdapters()
      .then((result) => {
        if (active) setAdapters(result)
      })
      .catch(() => {
        if (active) setAvailable(false)
      })
    return () => {
      active = false
    }
  }, [])

  const samples = [...getCaptureWindows(capture.history, selectedSource)].sort(
    (left, right) => right.bytes - left.bytes,
  )
  const sample =
    samples.find((item) => item.timestamp === sampleTimestamp) ?? samples[0]
  const observedConnections =
    sample && !displayingRemote
      ? (ledger?.windows[
          String(Math.floor(sample.timestamp / 300_000) * 300_000)
        ]?.flows ?? [])
      : []
  const bytes = samples.reduce((sum, sample) => sum + sample.bytes, 0)
  const dropped = samples.reduce(
    (sum, sample) => sum + (sample.dropped_packets ?? 0),
    0,
  )
  const busiest = samples.filter((item) => item.bytes > 0).slice(0, 8)

  return (
    <Stack spacing={2} sx={{ overflow: 'auto', pb: 2 }}>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="overline" color="text.secondary">
          {t(
            displayingRemote
              ? 'traffic.interfaces.remoteObserved'
              : 'traffic.interfaces.observed',
          )}
        </Typography>
        <Typography variant="h4" sx={{ fontWeight: 700 }}>
          {formatTraffic(bytes)}
        </Typography>
        {sample?.sniffnet_version && (
          <Typography variant="caption" color="text.secondary">
            Sniffnet {sample.sniffnet_version}
          </Typography>
        )}
        <Typography variant="body2" color="text.secondary">
          {t(
            displayingRemote
              ? 'traffic.interfaces.remoteScope'
              : 'traffic.interfaces.scope',
          )}
        </Typography>
        <Stack spacing={1} sx={{ mt: 2 }}>
          <TextField
            select
            size="small"
            value={mode}
            disabled={capture.running}
            label={t('traffic.interfaces.source')}
            onChange={(event) => setMode(event.target.value as typeof mode)}
          >
            <MenuItem value="capture">
              {t('traffic.interfaces.adapter')}
            </MenuItem>
            <MenuItem value="ipfix">{t('traffic.interfaces.ipfix')}</MenuItem>
          </TextField>
          {mode === 'ipfix' ? (
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <TextField
                size="small"
                fullWidth
                disabled={capture.running}
                value={bind}
                label={t('traffic.interfaces.bind')}
                onChange={(event) => setBind(event.target.value)}
              />
              <TextField
                size="small"
                fullWidth
                disabled={capture.running}
                value={exporter}
                label={t('traffic.interfaces.exporter')}
                onChange={(event) => setExporter(event.target.value)}
              />
            </Stack>
          ) : (
            <TextField
              select
              size="small"
              fullWidth
              label={t('traffic.interfaces.adapter')}
              value={
                adapters.some((item) => item.name === adapter) ? adapter : ''
              }
              disabled={!adapters.length || capture.running}
              onChange={(event) => setAdapter(event.target.value)}
            >
              {adapters.map((item) => (
                <MenuItem key={item.name} value={item.name}>
                  {item.description || item.name}
                </MenuItem>
              ))}
            </TextField>
          )}
          {capture.running ? (
            <Button onClick={() => void stopInterfaceCapture()}>
              {t('traffic.interfaces.stop')}
            </Button>
          ) : (
            <Button
              variant="contained"
              disabled={!configured}
              onClick={() => void startInterfaceCapture(source)}
            >
              {t('traffic.interfaces.start')}
            </Button>
          )}
        </Stack>
        {(!available || capture.error) && (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            {capture.error || t('traffic.interfaces.unavailable')}
          </Alert>
        )}
        {dropped > 0 && (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            {t('traffic.interfaces.dropped', { count: dropped })}
          </Alert>
        )}
      </Paper>
      {busiest.length > 0 && (
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            {t('traffic.interfaces.peaks')}
          </Typography>
          <Box sx={{ mt: 1, display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
            {busiest.map((item) => (
              <Button
                key={item.timestamp}
                size="small"
                variant={item === sample ? 'contained' : 'outlined'}
                onClick={() => setSampleTimestamp(item.timestamp)}
              >
                {new Date(item.timestamp).toLocaleTimeString()} ·{' '}
                {formatTraffic(item.bytes)}
              </Button>
            ))}
          </Box>
          <Stack spacing={1} sx={{ mt: 2 }}>
            {sample?.flows.map((flow) => {
              const sameProtocol = (value?: string) =>
                value?.toLowerCase() === flow.protocol.toLowerCase()
              const matches = observedConnections.filter(
                (candidate) =>
                  sameProtocol(candidate.network) &&
                  ((candidate.sourceAddress === flow.source &&
                    candidate.sourcePort === flow.source_port &&
                    candidate.destinationAddress === flow.destination &&
                    candidate.destinationPort === flow.destination_port) ||
                    (candidate.sourceAddress === flow.destination &&
                      candidate.sourcePort === flow.destination_port &&
                      candidate.destinationAddress === flow.source &&
                      candidate.destinationPort === flow.source_port)),
              )
              const match = matches.length === 1 ? matches[0] : undefined
              return (
                <Box
                  key={`${flow.source}:${flow.source_port}>${flow.destination}:${flow.destination_port}/${flow.protocol}`}
                  sx={{
                    display: 'flex',
                    gap: 1,
                    justifyContent: 'space-between',
                    overflowWrap: 'anywhere',
                    p: 1,
                    bgcolor: 'action.hover',
                    borderRadius: 1,
                  }}
                >
                  <Box>
                    <Typography variant="body2">
                      {endpoint(flow.source, flow.source_port)} →{' '}
                      {endpoint(flow.destination, flow.destination_port)}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {flow.protocol} ·{' '}
                      {t(`traffic.interfaces.direction.${flow.direction}`)}
                    </Typography>
                    {match && (
                      <Typography
                        variant="caption"
                        sx={{ display: 'block' }}
                        color="text.secondary"
                      >
                        {t('traffic.interfaces.matched')} ·{' '}
                        {[match.process, match.rule, match.chain.join(' → ')]
                          .filter(Boolean)
                          .join(' · ')}
                      </Typography>
                    )}
                  </Box>
                  <Typography
                    variant="body2"
                    sx={{ fontWeight: 650, flexShrink: 0 }}
                  >
                    {formatTraffic(flow.bytes)}
                  </Typography>
                </Box>
              )
            })}
          </Stack>
        </Paper>
      )}
    </Stack>
  )
}
