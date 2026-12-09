import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const target = resolve(process.argv[2] ?? '.')
const program = 'sidecar/verge-traffic-capture'

const updateJson = async (path, transform) => {
  const file = resolve(target, path)
  const config = JSON.parse(await readFile(file, 'utf8'))
  transform(config)
  await writeFile(file, JSON.stringify(config, null, 2) + '\n')
}

const base = JSON.parse(
  await readFile(resolve(target, 'src-tauri/tauri.conf.json'), 'utf8'),
)

await updateJson('src-tauri/tauri.windows.conf.json', (config) => {
  config.bundle.externalBin = [
    ...new Set([
      ...(config.bundle.externalBin ?? base.bundle.externalBin ?? []),
      program,
    ]),
  ]
})

await updateJson('src-tauri/capabilities/desktop-windows.json', (config) => {
  const allow = new Map([
    ['shell:allow-execute', ['adapters']],
    [
      'shell:allow-spawn',
      [
        { validator: '^(capture|ipfix)$' },
        { validator: '^[^\\r\\n]{1,256}$' },
        { validator: '^[0-9a-fA-F.:-]{1,64}$' },
      ],
    ],
  ])
  for (const [identifier, args] of allow) {
    const entry = { name: program, sidecar: true, args }
    const permission = config.permissions.find(
      (value) => value?.identifier === identifier,
    )
    if (permission) {
      permission.allow = [
        ...permission.allow.filter((value) => value.name !== program),
        entry,
      ]
    } else {
      config.permissions.push({ identifier, allow: [entry] })
    }
  }
  if (!config.permissions.includes('shell:allow-kill'))
    config.permissions.push('shell:allow-kill')
})
