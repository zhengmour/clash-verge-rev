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
import {
  getInterfaceCapture,
  listCaptureAdapters,
  startInterfaceCapture,
  stopInterfaceCapture,
  subscribeInterfaceCapture,
} from './interface-capture'

const endpoint = (ip: string, port: number | null) =>
  port === null ? ip : ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`

export const TrafficInterfaces = () => {
  const { t } = useTranslation()
  const capture = useSyncExternalStore(
    subscribeInterfaceCapture,
    getInterfaceCapture,
  )
  const [adapter, setAdapter] = useState(capture.adapter)
  const [adapters, setAdapters] = useState<
    Awaited<ReturnType<typeof listCaptureAdapters>>
  >([])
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

  const samples = [...capture.samples].sort(
    (left, right) => right.bytes - left.bytes,
  )
  const sample =
    samples.find((item) => item.timestamp === sampleTimestamp) ?? samples[0]
  const busiest = samples.filter((item) => item.bytes > 0).slice(0, 8)

  return (
    <Stack spacing={2} sx={{ overflow: 'auto', pb: 2 }}>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="overline" color="text.secondary">
          {t('traffic.interfaces.observed')}
        </Typography>
        <Typography variant="h4" sx={{ fontWeight: 700 }}>
          {formatTraffic(capture.bytes)}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {t('traffic.interfaces.scope')}
        </Typography>
        <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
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
          {capture.running ? (
            <Button onClick={() => void stopInterfaceCapture()}>
              {t('traffic.interfaces.stop')}
            </Button>
          ) : (
            <Button
              variant="contained"
              disabled={!adapters.some((item) => item.name === adapter)}
              onClick={() => void startInterfaceCapture(adapter)}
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
        {capture.dropped > 0 && (
          <Alert severity="warning" sx={{ mt: 1.5 }}>
            {t('traffic.interfaces.dropped', { count: capture.dropped })}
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
            {sample?.flows.map((flow) => (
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
                </Box>
                <Typography
                  variant="body2"
                  sx={{ fontWeight: 650, flexShrink: 0 }}
                >
                  {formatTraffic(flow.bytes)}
                </Typography>
              </Box>
            ))}
          </Stack>
        </Paper>
      )}
    </Stack>
  )
}
