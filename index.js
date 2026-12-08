/**
 * @local/dsh-proxy — 把本机代理（mihomo / Clash 内核）内嵌进 DSH。
 *
 * 结构照抄 Clash Verge 那套：一个 mihomo 内核 + 由内核渲染的运行配置 + 订阅（profile）
 * + external-controller HTTP API。区别是这里没有 GUI 宿主，宿主换成了 DSH：
 *
 *   · 内核二进制、geo 数据、运行配置都放在 <dataDir> 里（首次启动从本机 Clash Verge 拷一份，
 *     此后不再依赖 Clash Verge）；
 *   · 订阅可以填 URL，也可以一键从本机 Clash Verge 当前 profile 导入；
 *   · 起停、模式、节点选择都走内核自己的 external-controller；
 *   · 按每次 DSH LLM 调用的模型选择代理或直连，回环网关始终直连。
 *
 * 设置页在 Web GUI「设置 → 代理」里（settings.section + settings.section.icon）。
 */

import { createModelPolicy, installModelRouting, loadUndici } from './model-routing.js'
import { detectLocalProxies, isLocalSettingsRequest, validPort } from './external-proxy.js'
import { basename, join } from 'node:path'
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

const TAG = '[dsh-proxy]'

/** Clash Verge 的已知安装/数据位置：只用于"首次拷贝内核 + 一键导入订阅"。 */
const CV_DATA = join(process.env.APPDATA ?? '', 'io.github.clash-verge-rev.clash-verge-rev')
const CV_INSTALL = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Clash Verge')

/** 我们自己管理的 mihomo 顶层配置项：导入 profile 时先剥掉，再写我们的值。 */
const OWNED_KEYS = new Set([
  'port', 'socks-port', 'mixed-port', 'redir-port', 'tproxy-port',
  'external-controller', 'external-controller-pipe', 'external-controller-tls',
  'external-controller-cors', 'external-ui', 'external-ui-name', 'external-ui-url',
  'secret', 'allow-lan', 'bind-address', 'mode', 'log-level', 'tun', 'interface-name',
  'listeners', 'inbounds', 'iptables', 'ebpf', 'profile', 'dns', 'external-controller-unix',
  'routing-mark', 'authentication', 'ipv6', 'unified-delay',
])

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const clampInt = (value, fallback, min, max) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** 原子写：先写 .tmp 再 rename，避免内核读到半个文件。 */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

function writeTextAtomic(file, text) {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

function fileSize(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/* ------------------------------------------------------------------ */
/* YAML 轻量处理（不引第三方依赖）                                      */
/* ------------------------------------------------------------------ */

/** 顶层 key 名（第 0 列、形如 `key:`）。 */
const topLevelKey = (line) => {
  const m = /^([A-Za-z0-9_-]+):/.exec(line)
  return m ? m[1] : null
}

/** 从 profile 文本里剥掉我们接管的顶层配置项（含它的缩进子块）。 */
function stripOwnedKeys(text) {
  const lines = text.split(/\r?\n/)
  const out = []
  let skipping = false
  for (const line of lines) {
    const key = topLevelKey(line)
    if (key !== null) {
      skipping = OWNED_KEYS.has(key)
      if (skipping) continue
      out.push(line)
      continue
    }
    if (skipping) continue
    out.push(line)
  }
  return out.join('\n')
}

/** 宽松读 `key: value`（只用于 profiles.yaml 这种邻接结构）。 */
function scanProfilesYaml(text) {
  const result = { current: '', items: [] }
  let item = null
  for (const rawLine of text.split(/\r?\n/)) {
    if (/^\s*#/.test(rawLine) || rawLine.trim() === '') continue
    const atRoot = /^[^\s-]/.test(rawLine)
    const m = /^\s*-?\s*([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine)
    if (!m) continue
    const [, key, value] = m
    const trimmed = value.trim()
    if (atRoot) {
      if (key === 'current') result.current = trimmed
      continue
    }
    if (key === 'uid' && /^\s*-/.test(rawLine)) {
      item = { uid: trimmed, url: '', file: '', name: '', type: '' }
      result.items.push(item)
      continue
    }
    if (item && !/^\s{4,}/.test(rawLine)) {
      if (key === 'url' || key === 'file' || key === 'name' || key === 'type') item[key] = trimmed
    }
  }
  return result
}

/** 机场订阅常在 proxy-groups 的 all: 里塞"剩余流量 / 到期时间 / 官网"这类信息条，
 *  它们不是真节点，被 URLTest/Fallback 选中就会让那条链路直接不通。导入和渲染时都剔掉。 */
const INFO_NODE_RE = /(剩余|到期|重置|套餐|官网|流量|距离|客服|公告|购买|续费|订阅|群组)/

/** 从流式列表 `[a, b, 'c']` 里剔掉命中 drop() 的项，按引号感知切分，保留原有顺序。
 *  机场订阅常把组写成一行 `- { name: X, proxies: [自动选择, '剩余流量：1 GB', …] }`。 */
function filterFlowList(listText, drop) {
  const items = []
  let current = ''
  let quote = null
  for (const ch of listText) {
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ',') {
      items.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '') items.push(current)
  const kept = items
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .filter((item) => !drop(item.replace(/^['"]|['"]$/g, '')))
  return kept.join(', ')
}

/** 在一行里把 `proxies: [...]` / `all: [...]` 的流式列表过滤掉信息条（引号、方括号感知）。 */
function replaceFlowLists(line, drop) {
  const re = /\b(?:proxies|all):\s*\[/g
  let result = ''
  let last = 0
  let match
  while ((match = re.exec(line)) !== null) {
    const open = match.index + match[0].length - 1
    let depth = 0
    let quote = null
    let index = open
    for (; index < line.length; index += 1) {
      const ch = line[index]
      if (quote !== null) {
        if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        continue
      }
      if (ch === '[') depth += 1
      else if (ch === ']') {
        depth -= 1
        if (depth === 0) break
      }
    }
    if (depth !== 0) break
    result += `${line.slice(last, match.index)}${match[0]}${filterFlowList(line.slice(open + 1, index), drop)}]`
    last = index + 1
    re.lastIndex = last
  }
  return result + line.slice(last)
}

function dropInfoNodesFromGroups(text) {
  const lines = text.split(/\r?\n/)
  const out = []
  let inGroups = false
  let inAll = false
  let allIndent = 0
  for (const line of lines) {
    const key = topLevelKey(line)
    if (key !== null) {
      inGroups = key === 'proxy-groups'
      inAll = false
      out.push(line)
      continue
    }
    if (!inGroups) {
      out.push(line)
      continue
    }
    // 一行式（flow）写法：把 proxies: [...] / all: [...] 里的信息条剔掉
    if (/\b(?:proxies|all):\s*\[/.test(line)) {
      out.push(replaceFlowLists(line, (name) => INFO_NODE_RE.test(name)))
      continue
    }
    const allMatch = /^(\s*)all:\s*$/.exec(line)
    if (allMatch) {
      inAll = true
      allIndent = allMatch[1].length
      out.push(line)
      continue
    }
    if (inAll) {
      const item = /^(\s*)-\s*(.+?)\s*$/.exec(line)
      if (item) {
        if (item[1].length > allIndent && INFO_NODE_RE.test(item[2])) continue
        out.push(line)
        continue
      }
      if (line.trim() === '') {
        out.push(line)
        continue
      }
      inAll = false
      out.push(line)
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 有些站点把 Clash YAML 做了 base64，这一手兜住。 */
function decodeBase64Yaml(text) {
  const compact = text.replace(/\s+/g, '')
  if (compact === '' || !/^[A-Za-z0-9+/=]+$/.test(compact)) return null
  try {
    const decoded = Buffer.from(compact, 'base64').toString('utf8')
    return /^\s*proxies\s*:/m.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* 内核管理                                                            */
/* ------------------------------------------------------------------ */

export class CoreManager {
  constructor(cfg, logger) {
    this.cfg = cfg
    this.logger = logger
    this.child = null
    this.starting = false
    this.logStream = null
    this.state = readJson(cfg.stateFile, {
      mode: '',
      selections: {},
      profileSource: '',
      profileName: '',
      profileUpdatedAt: 0,
      routingEnabled: cfg.routingEnabled,
      strategyMode: 'auto',
      apiPolicies: {},
    })
    if (typeof this.state.routingEnabled !== 'boolean') this.state.routingEnabled = cfg.routingEnabled
    if (!['auto', 'manual'].includes(this.state.strategyMode)) this.state.strategyMode = 'auto'
    if (!this.state.apiPolicies || typeof this.state.apiPolicies !== 'object' || Array.isArray(this.state.apiPolicies)) this.state.apiPolicies = {}
    this.secret = this.state.secret || randomBytes(12).toString('hex')
    this.state.secret = this.secret
  }

  save() {
    writeJsonAtomic(this.cfg.stateFile, this.state)
  }

  /* ---- 首次准备：内核 + geo 数据 ---- */

  coreBinary() {
    if (this.cfg.corePath && existsSync(this.cfg.corePath)) return this.cfg.corePath
    const embedded = join(this.cfg.coreDir, 'mihomo.exe')
    if (existsSync(embedded)) return embedded
    const candidates = [
      join(CV_INSTALL, 'verge-mihomo.exe'),
      join(CV_INSTALL, 'verge-mihomo-alpha.exe'),
    ]
    return candidates.find((p) => existsSync(p)) ?? ''
  }

  prepareFiles() {
    ensureDir(this.cfg.dataDir)
    ensureDir(this.cfg.coreDir)
    const embedded = join(this.cfg.coreDir, 'mihomo.exe')
    if (!existsSync(embedded)) {
      const source = this.cfg.corePath && existsSync(this.cfg.corePath)
        ? this.cfg.corePath
        : [join(CV_INSTALL, 'verge-mihomo.exe'), join(CV_INSTALL, 'verge-mihomo-alpha.exe')].find((p) => existsSync(p))
      if (!source) throw new Error('找不到 mihomo 内核：在插件配置里填 corePath，或先安装 Clash Verge 供首次拷贝')
      copyFileSync(source, embedded)
      this.logger(`已把内核拷贝到 ${embedded}（${Math.round(fileSize(embedded) / 1048576)} MB），之后不再依赖 Clash Verge`)
    }
    for (const name of ['geoip.dat', 'geosite.dat', 'Country.mmdb', 'ASN.mmdb']) {
      const target = join(this.cfg.dataDir, name)
      if (existsSync(target)) continue
      const source = [join(CV_DATA, name), join(CV_INSTALL, 'resources', name)].find((p) => existsSync(p))
      if (source) copyFileSync(source, target)
    }
    return embedded
  }

  /* ---- 订阅（profile） ---- */

  profilePath() {
    return join(this.cfg.dataDir, 'profile.yaml')
  }

  applyProfile(text, meta) {
    ensureDir(this.cfg.dataDir)
    if (!/^\s*proxies\s*:/m.test(text)) {
      throw new Error('这份订阅里没有 proxies 段——像是 v2ray/ss 订阅或 base64 编码，请换成 Clash 格式的订阅链接')
    }
    writeTextAtomic(this.profilePath(), stripOwnedKeys(text))
    this.state.profileSource = meta.source
    delete this.state.profileUrl
    this.state.profileName = meta.name ?? ''
    this.state.profileUpdatedAt = Date.now()
    this.save()
    this.renderConfig()
  }

  /** 一键导入：直接读本机 Clash Verge 当前 profile 文件（不需要联网）。 */
  importFromClashVerge() {
    const profilesFile = join(CV_DATA, 'profiles.yaml')
    if (!existsSync(profilesFile)) throw new Error('本机没有找到 Clash Verge 的数据目录，直接填订阅链接即可')
    const parsed = scanProfilesYaml(readFileSync(profilesFile, 'utf8'))
    const item = parsed.items.find((i) => i.uid === parsed.current)
      ?? parsed.items.filter((i) => i.type === 'remote').pop()
    if (!item || !item.file || item.file !== basename(item.file) || /[\\/:]/.test(item.file) || ['.', '..'].includes(item.file)) {
      throw new Error('Clash Verge 里没有可用的本地订阅文件')
    }
    const profileFile = join(CV_DATA, 'profiles', item.file)
    if (!existsSync(profileFile)) throw new Error(`Clash Verge 的订阅文件不存在：${item.file}`)
    const text = readFileSync(profileFile, 'utf8')
    this.applyProfile(text, { source: 'clash-verge', name: item.name || item.file })
    return { name: item.name || item.file }
  }

  async importFromUrl(url) {
    const clean = String(url ?? '').trim()
    if (!/^https?:\/\//i.test(clean)) throw new Error('订阅地址必须是 http:// 或 https:// 开头')
    const attempt = async (ua) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30000)
      try {
        const response = await fetch(clean, { signal: controller.signal, headers: { 'user-agent': ua, accept: '*/*' } })
        const text = await response.text()
        return { status: response.status, ok: response.ok, text }
      } finally {
        clearTimeout(timer)
      }
    }
    const name = new URL(clean).hostname
    // 多数机场只对 Clash 系 UA 返回 YAML，其它 UA 会给 base64 节点列表，所以按 Clash UA 逐个试。
    for (const ua of ['clash-verge/v2.5.8', 'ClashXPro/1.118.0']) {
      const result = await attempt(ua)
      if (result.status === 429) throw new Error('订阅站点限流（HTTP 429），过一两分钟再导入')
      if (!result.ok) throw new Error(`订阅请求失败：HTTP ${result.status}`)
      if (/^\s*proxies\s*:/m.test(result.text)) {
        this.applyProfile(result.text, { source: 'url', name })
        return { name, bytes: result.text.length, ua }
      }
      const decoded = decodeBase64Yaml(result.text)
      if (decoded !== null) {
        this.applyProfile(decoded, { source: 'url', name })
        return { name, bytes: decoded.length, ua, decodedBase64: true }
      }
    }
    throw new Error('这份订阅返回的不是 Clash 配置（可能是不带 Clash UA 的 base64 节点列表或网页）。已用 Clash 内核 UA 重试过，换一个 Clash 格式订阅链接试试')
  }

  /* ---- 运行配置 ---- */

  renderConfig() {
    ensureDir(this.cfg.dataDir)
    const profileText = existsSync(this.profilePath()) ? readFileSync(this.profilePath(), 'utf8') : ''
    const body = profileText.trim() === ''
      ? 'proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n'
      : dropInfoNodesFromGroups(stripOwnedKeys(profileText))
    const header = [
      '# 由 DSH 代理插件生成，内核启动时读取；改这里会被覆盖，改订阅请用设置页。',
      `mixed-port: ${this.cfg.mixedPort}`,
      'allow-lan: false',
      'bind-address: 127.0.0.1',
      'ipv6: false',
      'log-level: info',
      'unified-delay: true',
      `mode: ${this.state.mode || this.cfg.defaultMode}`,
      `external-controller: 127.0.0.1:${this.cfg.controllerPort}`,
      `secret: ${this.secret}`,
      'tun:',
      '  enable: false',
      '',
    ].join('\n')
    const configPath = join(this.cfg.dataDir, 'config.yaml')
    writeTextAtomic(configPath, `${header}${body}\n`)
    return configPath
  }

  /* ---- 控制器 ---- */

  async api(path, init = {}) {
    const url = `http://127.0.0.1:${this.cfg.controllerPort}${path}`
    const response = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${this.secret}`,
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: init.signal ?? AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error(`内核接口 ${path} 返回 HTTP ${response.status}`)
    const text = await response.text()
    return text === '' ? null : JSON.parse(text)
  }

  async testProxy(port) {
    const { ProxyAgent } = loadUndici()
    const dispatcher = new ProxyAgent(`http://127.0.0.1:${port}`)
    const started = Date.now()
    try {
      const response = await fetch('https://www.gstatic.com/generate_204', {
        dispatcher,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
      if (response.status !== 204) throw new Error('Unexpected response')
      return { elapsedMs: Date.now() - started }
    } catch {
      throw new Error('代理出口不可用。内嵌模式可切换到订阅中的「故障转移」组或其他节点后重试。')
    } finally {
      await dispatcher.destroy()
    }
  }

  async ready() {
    try {
      const version = await this.api('/version')
      return version && typeof version.version === 'string' ? version.version : 'unknown'
    } catch {
      return null
    }
  }

  /* ---- 起停 ---- */

  async start() {
    if (this.child && (await this.ready())) return { version: await this.ready() }
    if (this.starting) throw new Error('内核正在启动中，稍等一秒')
    this.starting = true
    try {
      const binary = this.prepareFiles()
      const configPath = this.renderConfig()
      const logFile = join(this.cfg.dataDir, 'mihomo.log')
      this.logStream = createWriteStream(logFile, { flags: 'a' })
      this.logStream.write(`\n=== ${new Date().toISOString()} start ${binary} ===\n`)
      this.child = spawn(binary, ['-d', this.cfg.dataDir, '-f', configPath], {
        cwd: this.cfg.dataDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.child.stdout?.pipe(this.logStream)
      this.child.stderr?.pipe(this.logStream)
      this.child.once('exit', (code) => {
        this.logger(`内核退出（code=${code}）`)
        this.child = null
      })
      for (let i = 0; i < 40; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        const version = await this.ready()
        if (version) {
          await this.restoreSelections()
          this.logger(`内核已就绪 v${version}（mixed-port ${this.cfg.mixedPort}，controller ${this.cfg.controllerPort}）`)
          return { version }
        }
        if (!this.child) break
      }
      throw new Error('内核启动失败，请查看本机内核日志')
    } finally {
      this.starting = false
    }
  }

  async stop() {
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.kill()
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        if (child.exitCode !== null || child.killed) break
      }
      if (child.exitCode === null) child.kill('SIGKILL')
    } catch { /* 已经没了 */ }
    this.logger('内核已停止')
  }

  /* ---- 状态 ---- */

  async snapshot() {
    const version = await this.ready()
    const running = version !== null
    let mode = this.state.mode || this.cfg.defaultMode
    let groups = []
    if (running) {
      try {
        const configs = await this.api('/configs')
        if (configs && typeof configs.mode === 'string' && configs.mode !== '') mode = configs.mode
      } catch { /* 忽略 */ }
      try {
        const proxies = await this.api('/proxies')
        const all = proxies && typeof proxies.proxies === 'object' ? proxies.proxies : {}
        groups = Object.entries(all)
          .filter(([, value]) => value && Array.isArray(value.all) && value.all.length > 0)
          .map(([name, value]) => ({
            name,
            type: String(value.type ?? ''),
            now: String(value.now ?? ''),
            nodes: value.all.map(String),
          }))
      } catch { /* 忽略 */ }
    }
    return {
      running,
      version: version ?? '',
      pid: this.child?.pid ?? 0,
      mixedPort: this.cfg.mixedPort,
      controllerPort: this.cfg.controllerPort,
      corePath: this.coreBinary(),
      embeddedCore: fileSize(join(this.cfg.coreDir, 'mihomo.exe')) > 0,
      mode,
      groups,
      selections: this.state.selections,
      selectedGroup: this.state.selectedGroup ?? '',
      profile: {
        source: this.state.profileSource,
        name: this.state.profileName,
        updatedAt: this.state.profileUpdatedAt,
        bytes: fileSize(this.profilePath()),
        present: existsSync(this.profilePath()),
      },
      routing: {
        enabled: this.state.routingEnabled === true,
        proxyUrl: `http://127.0.0.1:${this.cfg.mixedPort}`,
        strategyMode: this.state.strategyMode,
        apiPolicies: this.state.apiPolicies,
      },
      clashVerge: { data: existsSync(CV_DATA), profiles: existsSync(join(CV_DATA, 'profiles.yaml')) },
    }
  }

  async setMode(mode) {
    if (!['rule', 'global', 'direct'].includes(mode)) throw new Error('模式只能是 rule / global / direct')
    this.state.mode = mode
    this.save()
    if (await this.ready()) await this.api('/configs', { method: 'PATCH', body: JSON.stringify({ mode }) })
    this.renderConfig()
  }

  async applyNode(group, name) {
    await this.api(`/proxies/${encodeURIComponent(group)}`, { method: 'PUT', body: JSON.stringify({ name }) })
  }

  async restoreSelections() {
    const entries = Object.entries(this.state.selections ?? {})
    if (!entries.length) return
    try {
      const { proxies } = await this.api('/proxies')
      for (const [group, name] of entries) {
        const live = Object.hasOwn(proxies ?? {}, group) ? proxies[group] : null
        if (live?.type !== 'Selector' || !live.all?.includes(name) || live.now === name) continue
        try { await this.applyNode(group, name) } catch (error) {
          this.logger(`恢复节点失败：${error.message}`)
        }
      }
    } catch (error) {
      this.logger(`读取节点组失败：${error.message}`)
    }
  }

  async selectNode(group, name) {
    if (typeof group !== 'string' || !group || typeof name !== 'string' || !name) throw new Error('需要 group 与 name')
    await this.applyNode(group, name)
    this.state.selections = { ...this.state.selections, [group]: name }
    this.state.selectedGroup = group
    this.save()
  }

  recentLog(lines = 40) {
    const logFile = join(this.cfg.dataDir, 'mihomo.log')
    if (!existsSync(logFile)) return []
    try {
      const text = readFileSync(logFile, 'utf8')
      return text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(-lines)
    } catch {
      return []
    }
  }

  setRouting(enabled) {
    this.state.routingEnabled = enabled === true
    this.save()
  }

  setStrategyMode(mode) {
    if (!['auto', 'manual'].includes(mode)) throw new Error('策略模式只能是 auto / manual')
    this.saveStrategySetting('strategyMode', mode)
  }

  setApiPolicy(api, strategy) {
    if (!api || !['auto', 'direct', 'proxy'].includes(strategy)) throw new Error('无效的 API 策略')
    this.saveStrategySetting('apiPolicies', { ...this.state.apiPolicies, [api]: strategy })
  }

  saveStrategySetting(key, value) {
    const previous = this.state[key]
    this.state[key] = value
    try { this.save() } catch (error) { this.state[key] = previous; throw error }
  }
}

/* ------------------------------------------------------------------ */
/* 插件本体                                                            */
/* ------------------------------------------------------------------ */

/* 硬依赖 webServer：设置页的数据全走它注册的 HTTP 路由。以前用 ctx.get('webServer')
 * 在 apply 里碰运气，冷启动时服务还没挂上就会静默跳过注册，页面就报 "not found"。 */
export const inject = ['webServer']

export function apply(ctx, config) {
  const raw = config && typeof config === 'object' ? config : {}
  const dataDir = typeof raw.dataDir === 'string' && raw.dataDir.trim() !== ''
    ? raw.dataDir.trim()
    : join(homedir(), '.dsh', 'proxy-center')

  /** 插件自己的诊断日志（宿主 console 在桌面版看不见，落文件最省事）。 */
  const pluginLog = (message) => {
    try {
      ensureDir(dataDir)
      appendFileSync(join(dataDir, 'plugin.log'), `${new Date().toISOString()} ${message}\n`, 'utf8')
    } catch { /* 落盘失败就算了 */ }
  }

  const cfg = {
    dataDir,
    coreDir: join(dataDir, 'core'),
    stateFile: join(dataDir, 'state.json'),
    mixedPort: clampInt(raw.mixedPort, 7891, 1024, 65535),
    controllerPort: clampInt(raw.controllerPort, 9091, 1024, 65535),
    corePath: typeof raw.corePath === 'string' ? raw.corePath.trim() : '',
    defaultMode: ['rule', 'global', 'direct'].includes(raw.defaultMode) ? raw.defaultMode : 'rule',
    routingEnabled: raw.routingEnabled !== false,
    autoStart: raw.autoStart !== false,
    modelRoutes: raw.modelRoutes,
  }

  const info = (message) => console.log(TAG, message)
  const core = new CoreManager(cfg, info)
  const externalPort = () => {
    const port = core.state.externalPort
    return validPort(port) && port !== cfg.mixedPort && port !== cfg.controllerPort ? port : null
  }
  let routingAvailable = false
  try {
    ctx.effect(() => installModelRouting(ctx, {
      undici: loadUndici(),
      proxyUrl: () => `http://127.0.0.1:${externalPort() ?? cfg.mixedPort}`,
      enabled: () => core.state.routingEnabled === true,
      policy: createModelPolicy(cfg.modelRoutes, {
        mode: () => core.state.strategyMode,
        apiPolicies: () => core.state.apiPolicies,
        onDiscover(api) {
          try { core.setApiPolicy(api, 'auto') }
          catch { pluginLog('无法保存新 API 策略') }
        },
      }),
    }), 'dsh-proxy: model routing')
    routingAvailable = true
    pluginLog('apply: 已启用模型分流接口 llm/stream')
  } catch (error) {
    pluginLog(`apply: 模型分流不可用：${error?.message ?? error}`)
  }

  let startupTimer
  ctx.effect(() => () => {
    clearTimeout(startupTimer)
    void core.stop()
  }, 'dsh-proxy: 停内核')

  /* 自动启动（内嵌代理：DSH 起来就把内核拉起来） */
  if (cfg.autoStart && externalPort() === null) {
    startupTimer = setTimeout(() => {
      void (async () => {
        try {
          await core.start()
          pluginLog('autoStart: 内核已就绪')
        } catch (error) {
          pluginLog(`autoStart 失败：${error?.message ?? error}`)
          info(`自动启动失败：${error?.message ?? error}`)
        }
      })()
    }, 1500)
  }

  /* ---- HTTP 桥：给设置页用 ---- */
  const routes = []
  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 262144) req.destroy() })
    req.on('end', () => {
      try { resolve(raw === '' ? {} : JSON.parse(raw)) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
  const sendJson = (res, status, value) => {
    const body = JSON.stringify(value)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }
  const guard = (req, res, safeMethod) => {
    if (!isLocalSettingsRequest(req, safeMethod)) {
      sendJson(res, 403, { ok: false, message: 'loopback only' })
      return false
    }
    return true
  }
  const route = (path, handler) => {
    routes.push({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        if (!guard(req, res, path.endsWith('/state') || path.endsWith('/log') ? 'GET' : 'POST')) return
        try {
          const value = await handler(req, res)
          if (value !== undefined) sendJson(res, 200, { ok: true, value })
        } catch (error) {
          const message = path.endsWith('/subscribe') ? '导入失败：请检查订阅格式、本机配置或网络。' : error?.code ? '操作失败，请检查本机状态。' : error?.message
          sendJson(res, 200, { ok: false, message: message || '操作失败' })
        }
      },
    })
  }

  route('/api/dsh-proxy/state', async () => {
    const snapshot = await core.snapshot()
    const { corePath, ...publicState } = snapshot
    const { proxyUrl, ...routing } = snapshot.routing
    return { ...publicState, routing: { ...routing, available: routingAvailable, externalPort: externalPort() } }
  })

  route('/api/dsh-proxy/core', async (req) => {
    const body = await readBody(req)
    if (body.action !== 'start' && body.action !== 'stop') throw new Error('无效的内核操作')
    if (body.action === 'stop') {
      await core.stop()
      return { running: false }
    }
    const started = await core.start()
    return { running: true, ...started }
  })

  route('/api/dsh-proxy/subscribe', async (req) => {
    const body = await readBody(req)
    const wasRunning = (await core.ready()) !== null
    let result
    if (body.importLocal === true) result = core.importFromClashVerge()
    else result = await core.importFromUrl(body.url)
    // 换了订阅要重启内核才会加载新配置（热重载配置项不包含 proxies 列表）
    if (wasRunning) {
      await core.stop()
      await core.start()
    }
    return result
  })

  route('/api/dsh-proxy/mode', async (req) => {
    const body = await readBody(req)
    await core.setMode(body.mode)
    return { mode: body.mode }
  })

  route('/api/dsh-proxy/select', async (req) => {
    const body = await readBody(req)
    await core.selectNode(body.group, body.name)
    return { group: body.group, name: body.name }
  })

  route('/api/dsh-proxy/strategy', async (req) => {
    const body = await readBody(req)
    if (body.action === 'mode') {
      core.setStrategyMode(body.mode)
      return { mode: core.state.strategyMode, apiPolicies: core.state.apiPolicies }
    }
    if (body.action === 'api') {
      core.setApiPolicy(String(body.api || '').trim().toLowerCase(), body.strategy)
      return { mode: core.state.strategyMode, apiPolicies: core.state.apiPolicies }
    }
    throw new Error('无效的策略设置')
  })

  route('/api/dsh-proxy/routing', async (req) => {
    const body = await readBody(req)
    if (body.action === 'detect') return { candidates: detectLocalProxies().filter(({ port }) => port !== cfg.mixedPort && port !== cfg.controllerPort) }
    if (body.action === 'test') return core.testProxy(externalPort() ?? cfg.mixedPort)
    if (body.action === 'external') {
      const port = body.port
      if (port !== null && (!validPort(port) || port === cfg.mixedPort || port === cfg.controllerPort)) {
        throw new Error('请选择外部代理的 HTTP / Mixed 端口，不能与内嵌端口相同')
      }
      const previous = core.state.externalPort
      core.state.externalPort = port
      try { core.save() } catch (error) { core.state.externalPort = previous; throw error }
      return { externalPort: externalPort() }
    }
    if (typeof body.enabled !== 'boolean') throw new Error('无效的分流设置')
    core.setRouting(body.enabled)
    return { enabled: core.state.routingEnabled }
  })

  const webServer = ctx.get('webServer') ?? ctx.webServer
  if (!webServer || typeof webServer.register !== 'function') {
    pluginLog('apply: 拿不到 webServer，设置页接口没注册')
    info('没有 webServer 服务，设置页不可用（宿主少挂载了 web 层）')
  } else {
    let registered = 0
    for (const r of routes) {
      try {
        ctx.effect(() => webServer.register(r), `dsh-proxy route ${r.path}`)
        registered += 1
      } catch (error) {
        pluginLog(`apply: 注册 ${r.path} 失败：${error?.message ?? error}`)
      }
    }
    pluginLog(`apply: 已注册 ${registered}/${routes.length} 条路由（autoStart=${cfg.autoStart}）`)
    info(`设置页接口已注册：${registered}/${routes.length} 条路由，数据目录 ${cfg.dataDir}`)
  }
}
