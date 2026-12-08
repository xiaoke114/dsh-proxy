/**
 * 内置中继：把外部「本机网关」脚本的职责收进插件。
 *
 * 用途：某些模型服务对直连地区封锁，而 provider 的 baseURL 只能写本机地址。
 * 插件在 127.0.0.1:<port> 起一个只转发到单个上游的 HTTP 中继，请求经内嵌
 * 代理（或外部代理）出海，浏览器/DSH 侧看到的仍是本机明文 HTTP。
 *
 * 与旧的独立脚本相比：随插件启停、复用同一份代理配置与节点选择、
 * 状态在设置页可见，不再有额外的进程和另一套启动方式。
 * 转发走 undici 的 ProxyAgent，与模型分流用的是同一套传输实现。
 */
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'

const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding',
  'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-authenticate',
])
const MAX_BODY = 32 * 1024 * 1024
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

const forwardable = (headers) => {
  const connectionTokens = new Set(String(headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()))
  const out = Object.create(null)
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (!HOP_BY_HOP.has(name) && !connectionTokens.has(name) && value !== undefined) out[key] = value
  }
  return out
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      if (bytes > limit) return
      bytes += chunk.length
      if (bytes > limit) {
        chunks.length = 0
        reject(Object.assign(new Error('请求体过大'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => resolve(chunks.length ? Buffer.concat(chunks) : null))
    req.once('error', reject)
    req.once('close', () => reject(new Error('客户端已断开连接')))
  })
}

/**
 * @param {object} options
 * @param {number} options.port                 监听端口（默认 7867，与旧脚本一致）
 * @param {string} options.upstream             唯一允许的上游，如 https://api.aizzz.xyz
 * @param {() => string|null} options.proxyUrl  返回代理地址；null 表示直连
 * @param {object} options.undici               { request, ProxyAgent }（与宿主同一实例）
 * @param {(msg: string) => void} [options.log]
 * @param {(req) => boolean} [options.allowed]  额外请求校验
 */
export function createRelay({ port, upstream, proxyUrl, undici, log = () => {}, allowed = () => true }) {
  const target = new URL(upstream)
  if (!/^https?:$/.test(target.protocol)) throw new Error('中继上游必须是 http(s) 地址')
  if (!undici || typeof undici.request !== 'function') throw new Error('中继需要宿主提供的 HTTP 请求实现')

  let starting
  let agent = null
  let agentKey = ''

  const dispatcherFor = (proxy) => {
    if (!proxy) return undefined
    if (agentKey !== proxy) {
      const previous = agent
      agent = new undici.ProxyAgent({ uri: proxy, proxyTunnel: true })
      agentKey = proxy
      if (previous) void previous.close().catch(() => {})
    }
    return agent
  }

  const fail = (res, status, message) => {
    if (res.destroyed) return
    if (res.headersSent) { res.destroy(); return }
    const body = JSON.stringify({ ok: false, message })
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(body)
  }

  const server = createServer(async (req, res) => {
    const abort = new AbortController()
    res.once('close', () => { if (!res.writableFinished) abort.abort() })
    try {
      if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return fail(res, 403, '只允许本机访问')
      if (!allowed(req)) return fail(res, 403, '请求被拒绝')

      const path = req.url ?? '/'
      if (!path.startsWith('/') || req.method === 'CONNECT') return fail(res, 400, '无效的请求路径')
      let url
      try { url = new URL(path, target.origin) } catch { return fail(res, 400, '无效的请求路径') }
      if (url.origin !== target.origin || url.username || url.password) return fail(res, 400, '无效的请求路径')

      const body = await readBody(req)
      if (abort.signal.aborted) return
      const headers = forwardable(req.headers)
      delete headers.host
      delete headers['content-length'] // Undici recalculates the length of the buffered body.

      const upstreamRes = await undici.request(url, {
        method: req.method,
        headers,
        body: body ?? undefined,
        dispatcher: dispatcherFor(proxyUrl()),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]),
      })

      // request() preserves compression and repeated headers. Stream the original bytes.
      res.writeHead(upstreamRes.statusCode, forwardable(upstreamRes.headers))
      res.flushHeaders()
      await pipeline(upstreamRes.body, res)
    } catch (error) {
      if (abort.signal.aborted) return
      const code = error?.cause?.code ?? error?.code
      const message = code === 'ECONNREFUSED'
        ? `无法连接代理（${code}），请先启动代理或切换线路。`
        : error?.name === 'TimeoutError' ? '中继请求超时。'
        : `中继转发失败：${code ?? error?.message ?? '未知错误'}`
      log(`中继错误：${message}`)
      fail(res, error?.status ?? 502, message)
    }
  })

  server.on('error', (error) => log(`中继异常：${error.code ?? error.message}`))

  return {
    port,
    upstream: target.origin,
    start() {
      if (starting) return starting
      if (server.listening) return Promise.resolve(this)
      starting = new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening)
          reject(new Error(error.code === 'EADDRINUSE'
            ? `中继端口 ${port} 已被占用，请在设置里换一个端口。`
            : `中继启动失败：${error.code ?? error.message}`))
        }
        const onListening = () => {
          server.off('error', onError)
          log(`中继已启动 127.0.0.1:${server.address()?.port ?? port} → ${target.origin}`)
          resolve(this)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, '127.0.0.1')
      }).finally(() => { starting = undefined })
      return starting
    },
    async stop() {
      if (starting) await starting.catch(() => {})
      const closing = agent
      agent = null
      agentKey = ''
      await new Promise((resolve) => {
        if (!server.listening) { resolve(); return }
        server.close(() => resolve())
        server.closeAllConnections()
      })
      await closing?.destroy()
    },
    get listening() { return server.listening },
    /** 实际监听端口（port 传 0 时由系统分配）。 */
    get actualPort() { return server.address()?.port ?? port },
  }
}
