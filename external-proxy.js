import { openSync, closeSync, fstatSync, readSync, lstatSync } from 'node:fs'
import { join } from 'node:path'

const maxConfigBytes = 512 * 1024
export function validPort(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535
}

function listenerPort(text, format) {
  if (format === 'clash') {
    for (const key of ['mixed-port', 'port']) {
      const match = new RegExp(`^${key}:[ \\t]*(\\d+)[ \\t]*(?:#.*)?\\r?$`, 'm').exec(text)
      if (match && validPort(Number(match[1]))) return Number(match[1])
    }
    return null
  }
  const data = JSON.parse(text)
  if (format === 'v2rayn') {
    // Only explicit HTTP/Mixed inbounds. Older SOCKS-only releases are not inferred.
    const portOf = (item) => item.port ?? item.Port ?? item.localPort ?? item.LocalPort
    const inbound = (data.inbound ?? data.Inbound ?? []).find((item) =>
      ['mixed', 'http'].includes(String(item?.protocol ?? item?.Protocol).toLowerCase()) && validPort(portOf(item)))
    return inbound ? portOf(inbound) : null
  }
  for (const item of data.inbounds ?? []) {
    if (!['http', 'mixed'].includes(item?.type ?? item?.protocol)) continue
    if (!['', 'localhost', '127.0.0.1', '0.0.0.0'].includes(item.listen ?? '')) continue
    const port = item.listen_port ?? item.port
    if (validPort(port)) return port
  }
  return null
}

function boundedRead(file) {
  const entry = lstatSync(file)
  if (!entry.isFile() || entry.size > maxConfigBytes) return ''
  const fd = openSync(file, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxConfigBytes) return ''
    const buffer = Buffer.alloc(stat.size)
    const count = readSync(fd, buffer, 0, buffer.length, 0)
    return buffer.toString('utf8', 0, count).replace(/^\uFEFF/, '')
  } finally { closeSync(fd) }
}

export function detectLocalProxies(env = process.env) {
  const candidates = []
  const add = (app, root, format, paths) => {
    if (root) candidates.push(...paths.map((parts) => [app, format, join(root, ...parts)]))
  }
  for (const root of [env.APPDATA, env.LOCALAPPDATA]) {
    add('Clash Verge Rev', root, 'clash', [
      ['io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml'],
      ['io.github.clash-verge-rev.clash-verge-rev', 'config.yaml'],
    ])
    add('Clash for Windows', root, 'clash', [['Clash for Windows', 'config.yaml'], ['clash', 'config.yaml']])
    add('Clash Nyanpasu', root, 'clash', [['info.clashnyanpasu.clash-nyanpasu', 'config.yaml']])
    add('v2rayN', root, 'v2rayn', [['v2rayN', 'guiConfigs', 'guiNConfig.json'], ['v2rayN', 'guiNConfig.json']])
    add('v2rayN', root, 'json', [['v2rayN', 'guiConfigs', 'config.json']])
    add('sing-box', root, 'json', [['sing-box', 'config.json']])
    add('Xray', root, 'json', [['xray', 'config.json']])
  }
  add('Clash for Windows', env.USERPROFILE, 'clash', [['.config', 'clash', 'config.yaml']])
  const seen = new Set()
  const results = []
  for (const [app, format, file] of candidates) {
    try {
      const text = boundedRead(file)
      if (!text) continue
      // Clash Verge's runtime settings use the `verge-*` keys in some versions.
      const port = listenerPort(format === 'clash' ? text.replace(/^verge-(mixed-port|port):/gm, '$1:') : text, format)
      const key = `${app}:${port}`
      if (port && !seen.has(key)) {
        seen.add(key)
        results.push({ app, port })
      }
    } catch { /* absent or unsupported config */ }
  }
  return results
}

export function isLocalSettingsRequest(req, method) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return false
  if (req.method !== method) return false
  const host = req.headers?.host ?? ''
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)) return false
  const origin = req.headers?.origin
  if ((origin && origin !== `http://${host}` && origin !== `https://${host}`)
    || req.headers?.['sec-fetch-site'] === 'cross-site') return false
  return method === 'GET' || /^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type'] ?? '')
}
