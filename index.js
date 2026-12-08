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
import { createRelay } from './relay.js'
import { normalizeSubscription } from './formats.js'
import { basename, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { createWriteStream } from 'node:fs'
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'

let yaml
try { yaml = createRequire(import.meta.url)('yaml') } catch { /* Keep the settings page available. */ }
const yamlHint = 'YAML 依赖不可用。请在插件目录运行 npm install --omit=dev，再重启 DSH。'
function requireYaml() {
  if (!yaml) throw new SettingsError(yamlHint, 503)
  return yaml
}

const TAG = '[dsh-proxy]'
const CORE_MODES = ['rule', 'global', 'direct']
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class SettingsError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

/** Clash Verge 的已知安装/数据位置：只用于"首次拷贝内核 + 一键导入订阅"。 */
const CV_DATA = join(process.env.APPDATA ?? '', 'io.github.clash-verge-rev.clash-verge-rev')
const CV_INSTALL = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Clash Verge')

/** 内嵌拷贝后的固定文件名。 */
const CORE_NAME = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo'

/** Clash 系内核（mihomo / Clash.Meta / Clash Premium / Verge 自带）共用同一套
 *  YAML 配置与 external-controller 接口，可以直接内嵌复用。 */
const CLASH_CORE_NAMES = [
  'verge-mihomo.exe', 'verge-mihomo-alpha.exe',
  'mihomo.exe', 'mihomo-windows-amd64.exe', 'mihomo-alpha.exe',
  'clash-meta.exe', 'clash-meta-alpha.exe',
  'clash-win64.exe', 'clash.exe',
]
const CLASH_CORE_DIRS = [
  CV_INSTALL,
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Clash for Windows'),
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Clash Nyanpasu'),
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Clash Verge'),
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'mihomo'),
  join(process.env.USERPROFILE ?? '', '.config', 'clash'),
]
const CORE_CANDIDATES = CLASH_CORE_DIRS.flatMap((dir) => CLASH_CORE_NAMES.map((name) => join(dir, name)))

/** Sing-box / v2ray 这类内核的配置格式与 Clash 不同，识别出来后给出准确提示，
 *  而不是让内核抛一句看不懂的解析错误。 */
const FOREIGN_CORE_NAMES = ['sing-box.exe', 'v2ray.exe', 'xray.exe']

/** 我们自己管理的 mihomo 顶层配置项：导入 profile 时先剥掉，再写我们的值。 */
const OWNED_KEYS = new Set([
  'port', 'socks-port', 'mixed-port', 'redir-port', 'tproxy-port',
  'external-controller', 'external-controller-pipe', 'external-controller-tls',
  'external-controller-cors', 'external-ui', 'external-ui-name', 'external-ui-url',
  'secret', 'allow-lan', 'bind-address', 'mode', 'log-level', 'tun', 'interface-name',
  'listeners', 'inbounds', 'iptables', 'ebpf', 'profile', 'external-controller-unix',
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
/* YAML 配置处理                                      */
/* ------------------------------------------------------------------ */

function parseConfig(text) {
  const { parseDocument } = requireYaml()
  try {
    const document = parseDocument(text, { merge: true, logLevel: 'silent' })
    if (!document.errors.length) {
      const config = document.toJS({ maxAliasCount: 100 })
      if (isRecord(config)) return config
    }
  } catch { /* YAML diagnostics can include subscription credentials. */ }
  throw new SettingsError('无法读取 YAML，请检查配置格式。')
}

function subscriptionConfig(text) {
  return normalizeSubscription(text).config
}

function stripOwnedKeys(config) {
  for (const key of OWNED_KEYS) delete config[key]
  // Keep resolver settings, but never import a standalone DNS listener.
  if (isRecord(config.dns)) delete config.dns.listen
  return config
}

// Some subscriptions define the information rows as actual proxies. Filter only
// recognizable status labels. A group with no usable entries must fail closed.
const INFO_NODE_RE = /^(?:(?:剩余流量|距离下次重置(?:剩余)?|(?:套餐|订阅)到期(?:时间)?)\s*[:：]|(?:剩余流量|距离下次重置(?:剩余)?|(?:套餐|订阅)到期(?:时间)?)\s+\d|官网(?:\s*[:：]\s*|\s+)(?:https?:\/\/|[\w-]+\.))/u
function dropInfoNodesFromGroups(config) {
  for (const group of Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : []) {
    if (!isRecord(group)) continue
    for (const key of ['proxies', 'all']) {
      if (!Array.isArray(group[key])) continue
      const kept = group[key].filter((name) => !INFO_NODE_RE.test(String(name).trim()))
      if (kept.length === group[key].length) continue
      group[key] = kept.length || group.use?.length ? kept : ['REJECT']
    }
  }
  return config
}

/* ------------------------------------------------------------------ */
/* 内核管理                                                            */
/* ------------------------------------------------------------------ */

export class CoreManager {
  constructor(cfg, logger) {
    this.cfg = cfg
    this.logger = logger
    this.child = null
    this.lifecycle = Promise.resolve()
    const stored = readJson(cfg.stateFile, null)
    this.state = {
      mode: '',
      selections: {},
      profileSource: '',
      profileName: '',
      profileUpdatedAt: 0,
      routingEnabled: cfg.routingEnabled,
      strategyMode: 'auto',
      apiPolicies: {},
      ...(isRecord(stored) ? stored : {}),
    }
    if (!CORE_MODES.includes(this.state.mode)) this.state.mode = ''
    this.state.selections = isRecord(this.state.selections)
      ? Object.fromEntries(Object.entries(this.state.selections).filter(([, name]) => typeof name === 'string' && name))
      : {}
    if (typeof this.state.routingEnabled !== 'boolean') this.state.routingEnabled = cfg.routingEnabled
    if (!['auto', 'manual'].includes(this.state.strategyMode)) this.state.strategyMode = 'auto'
    if (!this.state.apiPolicies || typeof this.state.apiPolicies !== 'object' || Array.isArray(this.state.apiPolicies)) this.state.apiPolicies = {}
    this.secret = typeof this.state.secret === 'string' && /^[a-f0-9]{24}$/.test(this.state.secret)
      ? this.state.secret : randomBytes(12).toString('hex')
    this.state.secret = this.secret
  }

  save() {
    writeJsonAtomic(this.cfg.stateFile, this.state)
  }

  /* ---- 首次准备：内核 + geo 数据 ---- */

  coreBinary() {
    const embedded = join(this.cfg.coreDir, CORE_NAME)
    if (this.cfg.corePath) return resolve(this.cfg.corePath)
    if (existsSync(embedded)) return embedded
    return CORE_CANDIDATES.find((file) => existsSync(file)) ?? ''
  }

  prepareFiles() {
    ensureDir(this.cfg.dataDir)
    ensureDir(this.cfg.coreDir)
    const embedded = join(this.cfg.coreDir, CORE_NAME)
    if (this.cfg.corePath) {
      const path = this.coreBinary()
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
        throw new SettingsError('corePath 未指向可用的内核文件，请检查插件配置。', 503)
      }
      this.logger(`使用 corePath 指定的内核：${path}`)
    } else if (!existsSync(embedded)) {
      const source = this.coreBinary()
      if (!source) {
        const foreign = FOREIGN_CORE_NAMES
          .flatMap((name) => CLASH_CORE_DIRS.map((dir) => join(dir, name)))
          .find((file) => existsSync(file))
        if (foreign) {
          throw new SettingsError(
            `只找到 ${basename(foreign)}，它的配置格式不是 Clash YAML，本插件暂不支持。`
            + '请安装 mihomo / Clash.Meta / Clash Verge，或用 corePath 指定一个 Clash 系内核。', 503)
        }
        throw new SettingsError('找不到可用的 Clash 系内核（mihomo / Clash.Meta / Clash Verge），'
          + '请在插件配置里填 corePath。', 503)
      }
      copyFileSync(source, embedded)
      this.logger(`已把内核 ${basename(source)} 拷贝到 ${embedded}（${Math.round(fileSize(embedded) / 1048576)} MB），之后不再依赖外部安装`)
    }
    for (const name of ['geoip.dat', 'geosite.dat', 'Country.mmdb', 'ASN.mmdb']) {
      const target = join(this.cfg.dataDir, name)
      if (existsSync(target)) continue
      const source = [join(CV_DATA, name), join(CV_INSTALL, 'resources', name)].find((p) => existsSync(p))
      if (source) copyFileSync(source, target)
    }
    return this.cfg.corePath ? this.coreBinary() : embedded
  }

  /* ---- 订阅（profile） ---- */

  profilePath() {
    return join(this.cfg.dataDir, 'profile.yaml')
  }

  applyProfile(text, meta) {
    this.saveProfile(subscriptionConfig(text), meta)
  }

  saveProfile(config, meta) {
    stripOwnedKeys(config)
    ensureDir(this.cfg.dataDir)
    writeTextAtomic(this.profilePath(), requireYaml().stringify(config))
    this.state.profileSource = meta.source
    delete this.state.profileUrl
    this.state.profileName = meta.name ?? ''
    this.state.profileUpdatedAt = Date.now()
    this.save()
    this.renderConfig()
  }

  /** 一键导入：直接读本机 Clash Verge 当前 profile 文件（不需要联网）。 */
  importFromClashVerge(dataDir = CV_DATA) {
    const profilesFile = join(dataDir, 'profiles.yaml')
    if (!existsSync(profilesFile)) throw new SettingsError('本机没有找到 Clash Verge 的数据目录，可以填订阅链接。')
    const profiles = parseConfig(readFileSync(profilesFile, 'utf8'))
    const items = Array.isArray(profiles.items) ? profiles.items.filter(isRecord) : []
    const valid = items.filter(({ type, file }) => ['remote', 'local'].includes(type) &&
      typeof file === 'string' && file && file === basename(file) && !/[\\/:]/.test(file) &&
      !['.', '..'].includes(file) && existsSync(join(dataDir, 'profiles', file)))
    const item = valid.find(({ uid }) => uid === profiles.current) ?? valid.findLast(({ type }) => type === 'remote')
    if (!item) throw new SettingsError('Clash Verge 没有可导入的订阅。请选中完整的远程或本地订阅。')
    const text = readFileSync(join(dataDir, 'profiles', item.file), 'utf8')
    this.applyProfile(text, { source: 'clash-verge', name: item.name || item.file })
    return { name: item.name || item.file }
  }

  async importFromUrl(url) {
    requireYaml()
    const clean = typeof url === 'string' ? url.trim() : ''
    if (!URL.canParse(clean) || !/^https?:\/\//i.test(clean)) throw new SettingsError('订阅地址必须是有效的 HTTP 或 HTTPS 链接。')
    const name = new URL(clean).hostname
    for (const ua of ['clash-verge/v2.5.8', 'ClashXPro/1.118.0']) {
      const response = await fetch(clean, { signal: AbortSignal.timeout(30000), headers: { 'user-agent': ua, accept: '*/*' } })
      if (!response.ok) {
        await response.body?.cancel()
        if (response.status === 429) throw new SettingsError('订阅站点限流（HTTP 429），稍后再导入。')
        throw new SettingsError(`订阅请求失败（HTTP ${response.status}）。`)
      }
      const limit = 8 * 1024 * 1024
      const chunks = []
      let bytes = 0
      for await (const chunk of response.body ?? []) {
        bytes += chunk.byteLength
        if (bytes > limit) throw new SettingsError('订阅文件超过 8 MiB。', 413)
        chunks.push(chunk)
      }
      const text = Buffer.concat(chunks).toString('utf8')
      let profile
      try { profile = normalizeSubscription(text) } catch { continue }
      this.saveProfile(profile.config, { source: 'url', name })
      return { name, bytes, ua, ...(profile.format.endsWith('-base64') ? { decodedBase64: true } : {}) }
    }
    throw new SettingsError('订阅未返回有效的 Clash 配置，请检查订阅格式。')
  }

  renderConfig() {
    const { stringify } = requireYaml()
    ensureDir(this.cfg.dataDir)
    let body = { proxies: [], 'proxy-groups': [], rules: ['MATCH,DIRECT'] }
    if (existsSync(this.profilePath())) {
      try {
        body = dropInfoNodesFromGroups(stripOwnedKeys(subscriptionConfig(readFileSync(this.profilePath(), 'utf8'))))
      } catch {
        throw new SettingsError('已保存的订阅无法读取，请在「订阅」重新导入。', 409)
      }
    }
    const configPath = join(this.cfg.dataDir, 'config.yaml')
    writeTextAtomic(configPath, stringify({
      ...body,
      'mixed-port': this.cfg.mixedPort,
      'allow-lan': false,
      'bind-address': '127.0.0.1',
      ipv6: false,
      'log-level': 'info',
      'unified-delay': true,
      mode: this.state.mode || this.cfg.defaultMode,
      'external-controller': `127.0.0.1:${this.cfg.controllerPort}`,
      secret: this.secret,
      tun: { enable: false },
    }))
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
    const { ProxyAgent, fetch: undiciFetch } = loadUndici()
    const dispatcher = new ProxyAgent(`http://127.0.0.1:${port}`)
    const targets = ['https://www.gstatic.com/generate_204', 'https://cp.cloudflare.com/generate_204']
    let failure = ''
    try {
      for (const url of targets) {
        const started = Date.now()
        try {
          const response = await undiciFetch(url, { dispatcher, redirect: 'manual', signal: AbortSignal.timeout(4000) })
          await response.body?.cancel()
          if (response.status === 204) return { elapsedMs: Date.now() - started }
          failure = `测速服务返回 HTTP ${response.status}`
        } catch (error) {
          const code = error.cause?.code
          if (code === 'ECONNREFUSED') throw new Error(`无法连接本机代理端口 ${port}，请先启动代理。`)
          failure = error.name === 'TimeoutError' ? '测速请求超时' : '代理隧道或 HTTPS 连接失败'
        }
      }
      throw new Error(`${failure}。内嵌模式可切换节点或故障转移组后重试。`)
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

  portListening(port) {
    return new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1')
      const finish = (ok) => { socket.destroy(); resolve(ok) }
      socket.setTimeout(750, () => finish(false))
      socket.once('error', () => finish(false))
      socket.once('connect', () => finish(true))
    })
  }

  /* ---- 起停 ---- */

  queueLifecycle(operation) {
    const task = this.lifecycle.then(operation)
    this.lifecycle = task.catch(() => {})
    return task
  }

  start(beforeStart = () => true) {
    return this.queueLifecycle(async () => {
      if (!beforeStart()) return
      try {
        const result = await this.startCore()
        this.startupIssue = ''
        return result
      } catch (error) {
        this.startupIssue = error instanceof SettingsError ? error.message : '内核启动失败，请查看本机内核日志。'
        throw error
      }
    })
  }

  stop() {
    return this.queueLifecycle(() => this.stopCore())
  }

  async startCore() {
    if (this.cfg.embeddedIssue) throw new SettingsError(this.cfg.embeddedIssue, 503)
    if (this.child) {
      const version = await this.ready()
      if (version && this.child && await this.portListening(this.cfg.mixedPort)) return { version }
      await this.stopCore()
    }
    for (const port of [this.cfg.mixedPort, this.cfg.controllerPort]) {
      if (await this.portListening(port)) throw new SettingsError(`本机端口 ${port} 已被占用。`, 409)
    }
    const binary = this.prepareFiles()
    const configPath = this.renderConfig()
    const config = parseConfig(readFileSync(configPath, 'utf8'))
    const rules = [...(Array.isArray(config.rules) ? config.rules : []),
      ...Object.values(isRecord(config['sub-rules']) ? config['sub-rules'] : {}).flat()]
    const geoFiles = [
      [/\bGEOSITE,/i, 'geosite.dat'],
      [/\bGEOIP,/i, config['geodata-mode'] ? 'geoip.dat' : 'Country.mmdb'],
      [/\bIP-ASN,/i, 'ASN.mmdb'],
    ].filter(([rule, file]) => rules.some((value) => rule.test(value)) && !fileSize(join(this.cfg.dataDir, file)))
    const geoHint = geoFiles.length ? ` 缺少 ${geoFiles.map(([, file]) => file).join('、')}，内核可能需要联网下载。` : ''
    if (geoHint) this.logger(geoHint.trim())
    const log = createWriteStream(join(this.cfg.dataDir, 'mihomo.log'), { flags: 'a' })
    log.on('error', (error) => this.logger(`内核日志写入失败（${error.code ?? 'IO'}）`))
    log.write(`\n=== ${new Date().toISOString()} start ${binary} ===\n`)
    const child = spawn(binary, ['-d', this.cfg.dataDir, '-f', configPath], {
      cwd: this.cfg.dataDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child
    child.stdout?.pipe(log, { end: false })
    child.stderr?.pipe(log, { end: false })
    let spawnError
    child.on('error', (error) => { if (!child.pid) spawnError = error })
    child.once('close', () => log.end())
    child.once('exit', (code) => {
      this.logger(`内核退出（code=${code}）`)
      if (this.child === child) this.child = null
    })
    try {
      const deadline = Date.now() + 10000
      while (Date.now() < deadline && this.child === child) {
        await delay(250)
        if (spawnError) throw spawnError
        if (this.child !== child) break
        const version = await this.ready()
        if (version && this.child === child && await this.portListening(this.cfg.mixedPort)) {
          await this.restoreSelections()
          if (this.child === child) return { version }
        }
      }
      throw new Error(`内核启动失败，请查看 mihomo.log 并确认代理端口未被占用。${geoHint}`)
    } catch (error) {
      await this.stopCore()
      throw error
    }
  }

  async stopCore() {
    const child = this.child
    if (!child) return
    const exited = () => child.exitCode !== null || child.signalCode !== null || !child.pid
    if (!exited()) {
      const waitForExit = (signal, timeout) => new Promise((resolve, reject) => {
        const finish = () => {
          clearTimeout(timer)
          child.off('exit', finish)
          resolve()
        }
        const timer = setTimeout(finish, timeout)
        child.once('exit', finish)
        try { child.kill(signal) } catch (error) {
          reject(error)
          finish()
        }
      })
      await waitForExit('SIGTERM', 2000)
      if (!exited()) await waitForExit('SIGKILL', 2000)
      if (!exited()) throw new Error('未能停止内核，请检查本机进程状态。')
    }
    if (this.child === child) this.child = null
    this.logger('内核已停止')
  }

  /* ---- 状态 ---- */

  async snapshot() {
    const version = this.cfg.embeddedIssue ? null : await this.ready()
    const running = version !== null
    let mode = this.state.mode || this.cfg.defaultMode
    let groups = []
    if (running) {
      const [configs, proxies] = await Promise.all([
        this.api('/configs').catch(() => null),
        this.api('/proxies').catch(() => null),
      ])
      if (CORE_MODES.includes(configs?.mode)) mode = configs.mode
      try {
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
      embeddedCore: fileSize(join(this.cfg.coreDir, CORE_NAME)) > 0,
      coreFile: this.coreBinary() ? basename(this.coreBinary()) : '',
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
    if (!CORE_MODES.includes(mode)) throw new SettingsError('模式只能是 rule / global / direct')
    this.state.mode = mode
    this.save()
    if (this.child && await this.ready()) await this.api('/configs', { method: 'PATCH', body: JSON.stringify({ mode }) })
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
    if (typeof group !== 'string' || !group || typeof name !== 'string' || !name) throw new SettingsError('需要 group 与 name')
    await this.applyNode(group, name)
    this.state.selections = { ...this.state.selections, [group]: name }
    this.state.selectedGroup = group
    this.save()
  }

  setRouting(enabled) {
    this.state.routingEnabled = enabled === true
    this.save()
  }

  setStrategyMode(mode) {
    if (!['auto', 'manual'].includes(mode)) throw new SettingsError('策略模式只能是 auto / manual')
    this.saveStrategySetting('strategyMode', mode)
  }

  setApiPolicy(api, strategy) {
    if (!api || !['auto', 'direct', 'proxy'].includes(strategy)) throw new SettingsError('无效的 API 策略')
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
  const raw = isRecord(config) ? config : {}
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
    defaultMode: CORE_MODES.includes(raw.defaultMode) ? raw.defaultMode : 'rule',
    routingEnabled: raw.routingEnabled !== false,
    autoStart: raw.autoStart !== false,
    modelRoutes: raw.modelRoutes,
    relayEnabled: raw.relayEnabled !== false,
    relayPort: clampInt(raw.relayPort, 7867, 1024, 65535),
    relayUpstream: typeof raw.relayUpstream === 'string' && /^https?:\/\//i.test(raw.relayUpstream.trim())
      ? raw.relayUpstream.trim().replace(/\/+$/, '')
      : 'https://api.aizzz.xyz',
  }

  const embeddedIssue = cfg.mixedPort === cfg.controllerPort
    ? '代理端口和控制端口相同，请在插件配置中设置不同端口并重启 DSH。'
    : !yaml ? yamlHint : ''
  cfg.embeddedIssue = embeddedIssue

  const info = (message) => console.log(TAG, message)
  const core = new CoreManager(cfg, info)
  const reservedPorts = new Set([cfg.mixedPort, cfg.controllerPort])
  if (cfg.relayEnabled) reservedPorts.add(cfg.relayPort)
  const externalPort = () => {
    const port = core.state.externalPort
    return validPort(port) && !reservedPorts.has(port) ? port : null
  }
  const failedDiscoveries = new Set()
  const routingConfigured = () => !embeddedIssue || externalPort() !== null
  let routingAvailable = false
  try {
    ctx.effect(() => installModelRouting(ctx, {
      undici: loadUndici(),
      proxyUrl: () => `http://127.0.0.1:${externalPort() ?? cfg.mixedPort}`,
      enabled: () => routingConfigured() && core.state.routingEnabled === true,
      policy: createModelPolicy(cfg.modelRoutes, {
        mode: () => core.state.strategyMode,
        apiPolicies: () => core.state.apiPolicies,
        onDiscover(api) {
          if (failedDiscoveries.has(api)) return
          try { core.setApiPolicy(api, 'auto') } catch {
            failedDiscoveries.add(api)
            pluginLog('无法保存新 API 策略')
          }
        },
      }),
    }), 'dsh-proxy: model routing')
    routingAvailable = true
    pluginLog('apply: 已启用模型分流接口 llm/stream')
  } catch (error) {
    pluginLog(`apply: 模型分流不可用：${error?.message ?? error}`)
    info('模型分流未启用，模型请求使用宿主原有网络设置')
  }

  let startupTimer
  ctx.effect(() => () => {
    clearTimeout(startupTimer)
    return core.stop().catch((error) => pluginLog(`停止内核失败：${error.message}`))
  }, 'dsh-proxy: 停内核')

  /* 内置中继：取代外部的本机网关脚本。
   * provider 的 baseURL 可以是 http://127.0.0.1:<relayPort>/v1，请求由插件转成
   * HTTPS 并经内嵌代理出海 —— 不需要额外进程，也不需要 Clash Verge。 */
  const relayState = { enabled: Boolean(cfg.relayEnabled), port: cfg.relayPort,
    upstream: cfg.relayUpstream, listening: false, error: '' }
  let relay
  if (cfg.relayEnabled) {
    try {
      if (cfg.relayPort === cfg.mixedPort || cfg.relayPort === cfg.controllerPort) {
        throw new SettingsError('中继端口与内嵌代理或控制端口相同，请在插件配置中设置不同端口。')
      }
      relay = createRelay({
        port: cfg.relayPort,
        upstream: cfg.relayUpstream,
        proxyUrl: () => {
          if (core.state.routingEnabled !== true) return null
          if (!routingConfigured()) throw new Error('代理不可用，请检查内嵌配置或选择外部代理。')
          return `http://127.0.0.1:${externalPort() ?? cfg.mixedPort}`
        },
        undici: loadUndici(),
        log: (message) => { pluginLog(`relay: ${message}`); info(message) },
      })
      relayState.upstream = relay.upstream
    } catch (error) {
      relayState.upstream = ''
      relayState.error = error instanceof SettingsError ? error.message : '无法初始化中继，请检查上游地址和宿主 HTTP 传输。'
      pluginLog(`中继未初始化：${relayState.error}`)
    }
  }

  if (relay) {
    ctx.effect(() => {
      let stopped = false
      relay.start()
        .then(() => { if (!stopped) { relayState.listening = true; relayState.error = '' } })
        .catch((error) => {
          relayState.listening = false
          relayState.error = error.message
          pluginLog(`中继未启动：${error.message}`)
        })
      return () => {
        stopped = true
        relayState.listening = false
        return relay.stop().catch((error) => pluginLog(`停止中继失败：${error.message}`))
      }
    }, 'dsh-proxy: 内置中继')
  }

  /* 自动启动（内嵌代理：DSH 起来就把内核拉起来） */
  if (cfg.autoStart && !embeddedIssue && externalPort() === null) {
    startupTimer = setTimeout(() => {
      void (async () => {
        try {
          if (await core.start(() => externalPort() === null)) pluginLog('autoStart: 内核已就绪')
        } catch (error) {
          pluginLog(`autoStart 失败：${error?.message ?? error}`)
          info(`自动启动失败：${error?.message ?? error}`)
        }
      })()
    }, 1500)
  }

  /* ---- HTTP 桥：给设置页用 ---- */
  const routes = []
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > 256 * 1024) {
        tooLarge = true
        chunks.length = 0
        reject(new SettingsError('设置请求体超过 256 KiB。', 413))
      } else chunks.push(buffer)
    })
    req.once('end', () => {
      if (tooLarge) return
      try {
        const body = bytes === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!isRecord(body)) throw new Error('Invalid settings object')
        resolve(body)
      } catch { reject(new SettingsError('设置请求必须是有效的 JSON 对象。')) }
    })
    const abort = () => reject(new SettingsError('设置请求已中断。'))
    req.once('error', abort)
    req.once('close', abort)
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
        if (!guard(req, res, path.endsWith('/state') ? 'GET' : 'POST')) return
        try {
          const value = await handler(req, res)
          if (value !== undefined) sendJson(res, 200, { ok: true, value })
        } catch (error) {
          if (res.destroyed) return
          const code = error?.code ?? error?.cause?.code
          const safeCode = typeof code === 'string' && /^[A-Z][A-Z_0-9]{1,32}$/.test(code) ? code : ''
          const message = error instanceof SettingsError ? error.message
            : path.endsWith('/subscribe') ? '导入失败，请检查订阅链接、文件或网络。'
            : safeCode ? `操作失败（${safeCode}），请查看本机日志。` : error?.message
          if (path.endsWith('/subscribe') && safeCode) pluginLog(`导入订阅失败（${safeCode}）`)
          sendJson(res, error instanceof SettingsError ? error.status : 500, { ok: false, message: message || '操作失败' })
        }
      },
    })
  }

  route('/api/dsh-proxy/state', async () => {
    const snapshot = await core.snapshot()
    const { corePath, ...publicState } = snapshot
    const { proxyUrl, ...routing } = snapshot.routing
    return {
      ...publicState,
      embeddedIssue: embeddedIssue || core.startupIssue || '',
      embeddedBlocked: Boolean(embeddedIssue),
      relay: { ...relayState },
      routing: { ...routing, available: routingAvailable && routingConfigured(), externalPort: externalPort() },
    }
  })

  route('/api/dsh-proxy/core', async (req) => {
    const body = await readBody(req)
    if (body.action !== 'start' && body.action !== 'stop') throw new SettingsError('无效的内核操作')
    if (body.action === 'stop') {
      clearTimeout(startupTimer)
      await core.stop()
      return { running: false }
    }
    clearTimeout(startupTimer)
    const started = await core.start(() => {
      if (externalPort() !== null) throw new SettingsError('当前正在使用外部代理，请先切回内嵌代理。', 409)
      return true
    })
    return { running: true, ...started }
  })

  route('/api/dsh-proxy/subscribe', async (req) => {
    const body = await readBody(req)
    return core.queueLifecycle(async () => {
      const wasRunning = core.child !== null
      const result = body.importLocal === true ? core.importFromClashVerge() : await core.importFromUrl(body.url)
      if (wasRunning) {
        await core.stopCore()
        await core.startCore()
      }
      return result
    })
  })

  route('/api/dsh-proxy/mode', async (req) => {
    const body = await readBody(req)
    await core.queueLifecycle(() => core.setMode(body.mode))
    return { mode: body.mode }
  })

  route('/api/dsh-proxy/select', async (req) => {
    const body = await readBody(req)
    await core.queueLifecycle(() => core.selectNode(body.group, body.name))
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
    throw new SettingsError('无效的策略设置')
  })

  route('/api/dsh-proxy/routing', async (req) => {
    const body = await readBody(req)
    if (body.action === 'detect') return { candidates: detectLocalProxies().filter(({ port }) => !reservedPorts.has(port)) }
    if (body.action === 'test') return core.testProxy(externalPort() ?? cfg.mixedPort)
    if (body.action === 'external') {
      const port = body.port
      if (port !== null && (!validPort(port) || reservedPorts.has(port))) {
        throw new SettingsError('请选择外部代理的 HTTP / Mixed 端口，不能与插件自身端口相同')
      }
      await core.queueLifecycle(async () => {
        if (port === null && cfg.autoStart) await core.startCore()
        core.saveStrategySetting('externalPort', port)
        if (port !== null) await core.stopCore()
        clearTimeout(startupTimer)
      })
      return { externalPort: externalPort() }
    }
    if (typeof body.enabled !== 'boolean') throw new SettingsError('无效的分流设置')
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
