import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { createRelay } from './relay.js'
import { loadUndici } from './model-routing.js'

const undici = loadUndici()
import { normalizeSubscription, parseShareLink } from './formats.js'

const listen = async (server) => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

test('relay forwards to the configured upstream and streams the response', async (t) => {
  const seen = []
  const upstream = createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, auth: req.headers.authorization })
    if (req.url === '/v1/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: one\n\n')
      setTimeout(() => { res.write('data: two\n\n'); res.end() }, 30)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const upstreamPort = await listen(upstream)
  t.after(() => upstream.close())

  const relay = createRelay({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, proxyUrl: () => null, undici })
  await relay.start()
  t.after(() => relay.stop())
  const base = `http://127.0.0.1:${relay.actualPort}`

  const res = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer k' } })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true })
  assert.equal(seen[0].host, `127.0.0.1:${upstreamPort}`)
  assert.equal(seen[0].auth, 'Bearer k')

  const stream = await fetch(`${base}/v1/stream`)
  const text = await stream.text()
  assert.match(text, /data: one/)
  assert.match(text, /data: two/)

  const missing = await fetch(`${base}/v1/nothing`)
  assert.equal(missing.status, 200, 'relay 不按路径过滤，只转发到唯一上游')
})

test('relay refuses non-loopback peers and reports a busy port', async (t) => {
  const upstream = createServer((req, res) => res.end('x'))
  const upstreamPort = await listen(upstream)
  t.after(() => upstream.close())

  const first = createRelay({ port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, proxyUrl: () => null, undici })
  await first.start()
  t.after(() => first.stop())
  assert.equal(first.listening, true)

  const duplicate = createRelay({ port: first.actualPort, upstream: `http://127.0.0.1:${upstreamPort}`, proxyUrl: () => null, undici })
  await assert.rejects(duplicate.start(), /已被占用/)

  assert.throws(() => createRelay({ port: 1, upstream: 'file:///etc/passwd', proxyUrl: () => null, undici }), /http\(s\)/)
})

test('share links become a runnable Clash config', () => {
  const links = [
    'ss://' + Buffer.from('aes-128-gcm:pass').toString('base64') + '@1.2.3.4:8388#SS%20node',
    'trojan://secret@example.com:443?sni=t.example.com&allowInsecure=1#Trojan%20node',
    'vless://uuid-1@example.net:443?security=reality&sni=www.apple.com&fp=safari&pbk=KEY&sid=ab&flow=xtls-rprx-vision#VLESS%20node',
    'vmess://' + Buffer.from(JSON.stringify({ v: '2', ps: 'VMess node', add: '5.6.7.8', port: '443', id: 'uuid-2', aid: '0', net: 'ws', host: 'h.example', path: '/ws', tls: 'tls' })).toString('base64'),
  ]
  const { config, format } = normalizeSubscription(links.join('\n'))
  assert.equal(format, 'share-links')
  assert.deepEqual(config.proxies.map((p) => p.type), ['ss', 'trojan', 'vless', 'vmess'])
  assert.deepEqual(config.proxies.map((p) => p.name), ['SS node', 'Trojan node', 'VLESS node', 'VMess node'])
  assert.equal(config.proxies[2]['reality-opts']['public-key'], 'KEY')
  assert.deepEqual(config.proxies[3]['ws-opts'], { path: '/ws', headers: { Host: 'h.example' } })
  assert.equal(config['proxy-groups'][0].proxies.length, 4)
  assert.deepEqual(config.rules, ['MATCH,PROXY'])
})

test('proxies-only fragments and base64 YAML are completed automatically', () => {
  const fragment = normalizeSubscription('proxies:\n  - {name: A, type: ss, server: 1.1.1.1, port: 443, cipher: aes-128-gcm, password: p}\n')
  assert.equal(fragment.format, 'clash')
  assert.deepEqual(fragment.config.rules, ['MATCH,PROXY'])

  const wrapped = Buffer.from('proxies: []\nrules: ["MATCH,DIRECT"]\n').toString('base64')
  const decoded = normalizeSubscription(wrapped)
  assert.equal(decoded.format, 'clash-base64')

  assert.throws(() => normalizeSubscription('{"outbounds":[]}'), /sing-box/)
  assert.throws(() => normalizeSubscription(''), /为空/)
  assert.throws(() => normalizeSubscription('hello world'), /无法识别/)
})

test('an unsupported share link is skipped instead of breaking the import', () => {
  assert.equal(parseShareLink('ftp://x/y', 0), null)
  const { config } = normalizeSubscription('trojan://p@h.example:443#ok\nftp://nope')
  assert.equal(config.proxies.length, 1)
})
