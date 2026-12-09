import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Paper,
  Stack,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { formatTraffic, totalOf } from './aggregate'
import {
  addCoverage,
  emptyCoverage,
  investigateWindows,
  unattributed,
  type CoreLedger,
} from './core-ledger'

export const TrafficInvestigation = ({
  ledger,
  dayKeys,
  legacyBytes,
}: {
  ledger: CoreLedger | undefined
  dayKeys: string[]
  legacyBytes: number
}) => {
  const { t, i18n } = useTranslation()
  const [selected, setSelected] = useState<string>()
  const dateFormat = new Intl.DateTimeFormat(i18n.resolvedLanguage, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
  const coverage = emptyCoverage()
  for (const day of dayKeys) {
    const row = ledger?.days[day]
    if (row) addCoverage(coverage, row)
  }
  const windows = investigateWindows(ledger?.windows ?? {}).slice(0, 8)
  const peak = Math.max(0, ...windows.map(({ window }) => totalOf(window)))
  const detail = selected ? ledger?.windows[selected] : undefined
  const rows = [
    [t('traffic.investigation.proxy'), coverage.proxy],
    [t('traffic.investigation.direct'), coverage.direct],
    [t('traffic.investigation.unknownRoute'), coverage.unknownRoute],
    [t('traffic.investigation.unattributed'), unattributed(coverage)],
  ] as const

  return (
    <Stack spacing={2} sx={{ overflow: 'auto', pb: 2 }}>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="overline" color="text.secondary">
          {t('traffic.investigation.coverage')}
        </Typography>
        <Typography
          variant="h4"
          sx={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
        >
          {formatTraffic(totalOf(coverage))}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {t('traffic.table.upload')} {formatTraffic(coverage.upload)} ·{' '}
          {t('traffic.table.download')} {formatTraffic(coverage.download)}
        </Typography>
        <Box
          sx={{
            mt: 2,
            display: 'grid',
            gap: 1,
            gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))',
          }}
        >
          {rows.map(([label, amount]) => (
            <Box
              key={label}
              sx={{ p: 1.25, bgcolor: 'action.hover', borderRadius: 1 }}
            >
              <Typography variant="caption" color="text.secondary">
                {label}
              </Typography>
              <Typography
                sx={{ fontWeight: 650, fontVariantNumeric: 'tabular-nums' }}
              >
                {formatTraffic(amount)}
              </Typography>
            </Box>
          ))}
        </Box>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ display: 'block', mt: 1.5 }}
        >
          {t('traffic.investigation.coverageHint')}
        </Typography>
        {legacyBytes > 0 && (
          <Alert severity="info" sx={{ mt: 1.5 }}>
            {t('traffic.investigation.legacy', {
              amount: formatTraffic(legacyBytes),
            })}
          </Alert>
        )}
      </Paper>

      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
          {t('traffic.investigation.peaks')}
        </Typography>
        {windows.length === 0 && (
          <Typography variant="body2" color="text.secondary">
            {t('traffic.investigation.empty')}
          </Typography>
        )}
        <Stack spacing={1} sx={{ mt: 1 }}>
          {windows.map(({ key, window, reasons }) => (
            <Button
              key={key}
              color="inherit"
              onClick={() => setSelected(key)}
              sx={{
                display: 'block',
                textAlign: 'left',
                p: 1.25,
                textTransform: 'none',
                bgcolor: 'action.hover',
              }}
            >
              <Stack
                direction="row"
                sx={{
                  gap: 1,
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <Typography variant="body2">
                  {dateFormat.format(Number(key))}
                </Typography>
                {window.gaps > 0 && (
                  <Chip size="small" label={t('traffic.investigation.gap')} />
                )}
                <Typography sx={{ fontWeight: 650 }}>
                  {formatTraffic(totalOf(window))}
                </Typography>
              </Stack>
              {reasons.length > 0 && (
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ py: 0.5, flexWrap: 'wrap' }}
                >
                  {reasons.map((reason) => (
                    <Chip
                      key={reason}
                      color="warning"
                      size="small"
                      label={t(`traffic.investigation.${reason}`)}
                    />
                  ))}
                </Stack>
              )}
              <LinearProgress
                variant="determinate"
                value={peak > 0 ? (totalOf(window) / peak) * 100 : 0}
                sx={{ mt: 1, height: 4, borderRadius: 1 }}
              />
            </Button>
          ))}
        </Stack>
      </Paper>

      <Dialog
        fullWidth
        maxWidth="sm"
        open={!!detail}
        onClose={() => setSelected(undefined)}
      >
        {detail && selected && (
          <>
            <DialogTitle>{dateFormat.format(Number(selected))}</DialogTitle>
            <DialogContent>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                {t('traffic.investigation.unattributed')}{' '}
                {formatTraffic(unattributed(detail))}
              </Typography>
              <Stack spacing={1}>
                {detail.flows.map((flow) => (
                  <Paper
                    variant="outlined"
                    key={flow.id}
                    sx={{ p: 1.5, overflowWrap: 'anywhere' }}
                  >
                    <Stack
                      direction="row"
                      sx={{ justifyContent: 'space-between', gap: 1 }}
                    >
                      <Typography sx={{ fontWeight: 650 }}>
                        {flow.endpoint || t('traffic.misc.unknown')}
                      </Typography>
                      <Typography sx={{ flexShrink: 0 }}>
                        {formatTraffic(totalOf(flow))}
                      </Typography>
                    </Stack>
                    <Typography variant="body2" color="text.secondary">
                      {t('traffic.table.upload')} {formatTraffic(flow.upload)} ·{' '}
                      {t('traffic.table.download')}{' '}
                      {formatTraffic(flow.download)}
                    </Typography>
                    {Object.entries({
                      process: flow.process,
                      rule: flow.rule,
                      chain: flow.chain.join(' → '),
                      source: flow.sourceAddress
                        ? t('traffic.investigation.client', {
                            address: flow.sourceAddress,
                          })
                        : '',
                      outbound: t(
                        flow.route === 'unknown'
                          ? 'traffic.investigation.unknownRoute'
                          : `traffic.investigation.${flow.route}`,
                      ),
                    })
                      .filter(([, value]) => !!value)
                      .map(([field, value]) => (
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{ display: 'block' }}
                          key={field}
                        >
                          {value}
                        </Typography>
                      ))}
                  </Paper>
                ))}
                {detail.flows.length === 0 && (
                  <Typography variant="body2">
                    {t('traffic.investigation.noFlow')}
                  </Typography>
                )}
              </Stack>
            </DialogContent>
          </>
        )}
        <DialogActions>
          <Button onClick={() => setSelected(undefined)}>
            {t('shared.actions.cancel')}
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  )
}
