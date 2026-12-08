/**
 * 订阅格式归一化：把常见的几种订阅写法统一成 Clash/mihomo 配置对象。
 *
 * 支持：
 *   · Clash / mihomo YAML（含 proxy-providers）
 *   · 整段被 base64 包住的 Clash YAML
 *   · 只有 proxies 段的配置片段（自动补分组与规则）
 *   · 分享链接列表：ss / vmess / vless / trojan / hysteria2
 *
 * 归一化之后交给内核的永远是一份完整配置，导入与渲染走同一条路径。
 */
import { createRequire } from 'node:module'

// 延迟加载 yaml：源码目录缺少 node_modules 时，插件整体仍能加载，
// 只在真正解析订阅时给出可操作的提示。
let yaml
function yamlLib() {
  if (!yaml) {
    try { yaml = createRequire(import.meta.url)('yaml') } catch {
      throw new Error('YAML 依赖不可用：请在插件目录执行 npm install --omit=dev，再重启 DSH。')
    }
  }
  return yaml
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const SELECTOR = 'PROXY'

const decodeBase64 = (text) => {
  try { return Buffer.from(text, 'base64').toString('utf8') } catch { return '' }
}

const asPort = (value) => {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
}

const truthy = (value) => value === '1' || value === 'true' || value === true

function buildProxy(name, rest) {
  return { name, ...rest }
}

function parseShareLink(line, index) {
  try {
    return parseShareLinkFields(line, index)
  } catch (error) {
    if (error instanceof URIError) return null
    throw error
  }
}

function parseShareLinkFields(line, index) {
  const scheme = /^([a-z0-9]+):\/\//i.exec(line)?.[1]?.toLowerCase()
  if (!scheme) return null
  const fallback = `${scheme}-${index + 1}`

  if (scheme === 'ss') {
    const raw = line.slice(5)
    const [main, hash = ''] = raw.split('#')
    const name = decodeURIComponent(hash) || fallback
    const [beforeQuery] = main.split('?')
    if (beforeQuery.includes('@')) {
      const at = beforeQuery.lastIndexOf('@')
      const userinfo = decodeBase64(beforeQuery.slice(0, at))
      const [cipher, password] = userinfo.split(':')
      const [server, port] = beforeQuery.slice(at + 1).split(':')
      if (!cipher || !password || !asPort(port)) return null
      return buildProxy(name, { type: 'ss', server, port: asPort(port), cipher, password, udp: true })
    }
    const decoded = decodeBase64(beforeQuery)
    const at = decoded.lastIndexOf('@')
    if (at < 0) return null
    const [cipher, password] = decoded.slice(0, at).split(':')
    const [server, port] = decoded.slice(at + 1).split(':')
    if (!cipher || !password || !asPort(port)) return null
    return buildProxy(name, { type: 'ss', server, port: asPort(port), cipher, password, udp: true })
  }

  if (scheme === 'vmess') {
    const decoded = decodeBase64(line.slice(8))
    if (!decoded) return null
    let json
    try { json = JSON.parse(decoded) } catch { return null }
    if (!isRecord(json)) return null
    const port = asPort(json.port)
    if (!json.add || !port || !json.id) return null
    const network = String(json.net || 'tcp')
    const proxy = {
      type: 'vmess', server: String(json.add), port, uuid: String(json.id),
      alterId: Number(json.aid ?? 0) || 0, cipher: String(json.scy || 'auto'), udp: true,
    }
    if (String(json.tls ?? '') === 'tls') proxy.tls = true
    if (json.sni) proxy.servername = String(json.sni)
    if (network === 'ws') {
      proxy.network = 'ws'
      proxy['ws-opts'] = { path: String(json.path || '/'), headers: json.host ? { Host: String(json.host) } : {} }
    }
    return buildProxy(String(json.ps || fallback), proxy)
  }

  const url = (() => { try { return new URL(line) } catch { return null } })()
  if (!url) return null
  const port = asPort(url.port)
  const server = url.hostname
  if (!server || !port) return null
  const name = decodeURIComponent(url.hash.replace(/^#/, '')) || fallback
  const query = url.searchParams

  if (scheme === 'trojan') {
    const password = decodeURIComponent(url.username)
    if (!password) return null
    const proxy = { type: 'trojan', server, port, password, udp: true }
    if (query.get('sni') || query.get('peer')) proxy.sni = query.get('sni') || query.get('peer')
    if (truthy(query.get('allowInsecure')) || truthy(query.get('insecure'))) proxy['skip-cert-verify'] = true
    if (query.get('type') === 'ws' || query.get('network') === 'ws') {
      proxy.network = 'ws'
      proxy['ws-opts'] = { path: query.get('path') || '/', headers: query.get('host') ? { Host: query.get('host') } : {} }
    }
    return buildProxy(name, proxy)
  }

  if (scheme === 'vless') {
    const uuid = decodeURIComponent(url.username)
    if (!uuid) return null
    const security = String(query.get('security') || '').toLowerCase()
    const proxy = { type: 'vless', server, port, uuid, udp: true }
    if (security === 'tls' || security === 'reality') {
      proxy.tls = true
      if (query.get('sni')) proxy.servername = query.get('sni')
      if (query.get('fp')) proxy['client-fingerprint'] = query.get('fp')
    }
    if (security === 'reality') {
      proxy['reality-opts'] = {}
      if (query.get('pbk')) proxy['reality-opts']['public-key'] = query.get('pbk')
      if (query.get('sid')) proxy['reality-opts']['short-id'] = query.get('sid')
    }
    if (query.get('flow')) proxy.flow = query.get('flow')
    if (query.get('type') === 'ws' || query.get('network') === 'ws') {
      proxy.network = 'ws'
      proxy['ws-opts'] = { path: query.get('path') || '/', headers: query.get('host') ? { Host: query.get('host') } : {} }
    }
    return buildProxy(name, proxy)
  }

  if (scheme === 'hysteria2' || scheme === 'hy2') {
    const password = decodeURIComponent(url.username || url.password)
    if (!password) return null
    const proxy = { type: 'hysteria2', server, port, password, udp: true }
    if (query.get('sni')) proxy.sni = query.get('sni')
    if (query.get('obfs')) { proxy.obfs = query.get('obfs'); if (query.get('obfs-password')) proxy['obfs-password'] = query.get('obfs-password') }
    if (truthy(query.get('insecure')) || truthy(query.get('allowInsecure'))) proxy['skip-cert-verify'] = true
    return buildProxy(name, proxy)
  }

  return null
}

/** 补上分母组与兜底规则，让「只有 proxies」的配置也能直接跑。 */
function complete(config) {
  const groups = Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : []
  const names = (Array.isArray(config.proxies) ? config.proxies : []).map((proxy) => proxy?.name).filter(Boolean)
  if (names.length && !groups.some((group) => isRecord(group) && group.name === SELECTOR)) {
    groups.push({ name: SELECTOR, type: 'select', proxies: names })
  }
  const rules = Array.isArray(config.rules) && config.rules.length ? config.rules : [`MATCH,${groups[0]?.name ?? 'DIRECT'}`]
  return { ...config, 'proxy-groups': groups, rules }
}

/**
 * @returns {{ config: object, format: string }}
 */
export function normalizeSubscription(text) {
  const raw = String(text ?? '').trim()
  if (!raw) throw new Error('订阅内容为空。')

  if (raw.startsWith('{')) {
    throw new Error('这是 JSON 订阅（多为 sing-box / v2ray 格式）。当前只支持 Clash/mihomo 配置，请换成 Clash 订阅链接。')
  }

  let body = raw
  let format = 'clash'
  const looksYaml = /^\s*(proxies|proxy-providers|mixed-port|port|rules)\s*:/m.test(body)
  const compact = raw.replace(/\s+/g, '')
  if (!looksYaml && /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) {
    body = decodeBase64(compact).trim()
    format = 'clash-base64'
  }

  if (/^\s*(proxies|proxy-providers|mixed-port|port|rules)\s*:/m.test(body)) {
    let config
    try {
      // parse() 会把残缺 YAML「修复」成空数组，必须用 parseDocument 检查真实错误，
      // 否则损坏的订阅会被当成「空节点」放行。
      const { parseDocument } = yamlLib()
      const document = parseDocument(body, { merge: true, logLevel: 'silent' })
      if (document.errors.length) throw new Error(document.errors[0].message)
      config = document.toJS({ maxAliasCount: 100 })
    } catch (error) {
      // 依赖缺失是可操作的配置问题，不能伪装成「订阅损坏」。
      if (String(error?.message ?? '').includes('npm install')) throw error
      throw new Error('无法解析这份 YAML 订阅，内容可能已损坏。')
    }
    if (!isRecord(config)) throw new Error('无法识别这份订阅的配置结构。')
    if (!Array.isArray(config.proxies) && !isRecord(config['proxy-providers'])) {
      throw new Error('订阅里没有 proxies 或 proxy-providers，请确认是 Clash 格式。')
    }
    return { config: complete(config), format }
  }

  // 分享链接列表
  const proxies = []
  const lines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (const [index, line] of lines.entries()) {
    if (!/^[a-z0-9]+:\/\//i.test(line)) continue
    const proxy = parseShareLink(line, index)
    if (proxy) proxies.push(proxy)
  }
  if (proxies.length) {
    return { config: complete({ proxies, 'proxy-groups': [], rules: [] }),
      format: format === 'clash-base64' ? 'share-links-base64' : 'share-links' }
  }
  throw new Error('无法识别这份订阅。支持 Clash/mihomo YAML、base64 包裹的 YAML，以及 ss/vmess/vless/trojan/hysteria2 分享链接。')
}

export { parseShareLink }
