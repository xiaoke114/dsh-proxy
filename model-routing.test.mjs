import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createModelPolicy, installModelRouting, loadUndici } from './model-routing.js'

const policy = createModelPolicy({ 'gateway/internal': 'proxy', 'claude-local': 'direct' })

test('new APIs are discoverable and manual strategies override automatic routing', () => {
  const discovered = []
  const policies = { 'new-api': 'auto' }
  const manual = createModelPolicy({}, { mode: () => 'manual', apiPolicies: () => policies, onDiscover: (api) => discovered.push(api) })
  assert.equal(manual({ provider: 'new-api', model: 'gpt-5' }), 'proxy')
  assert.equal(manual({ provider: 'new-api', model: 'deepseek-v4' }), 'direct')
  policies['new-api'] = 'direct'
  assert.equal(manual({ provider: 'new-api', model: 'gpt-5' }), 'direct')
  assert.equal(manual({ provider: 'another-api', model: 'gpt-5' }), 'proxy')
  assert.deepEqual(discovered, ['another-api'])
})

test('model families, provider fallback, and exact overrides', () => {
  for (const [provider, model, expected] of [
    ['gateway', 'region:openai/GPT-5.4', 'proxy'],
    ['gateway', 'cn:deepseek-v4.1-flash', 'direct'],
    ['openrouter', 'anthropic/claude-sonnet-4-6', 'proxy'],
    ['openrouter', 'Qwen/Qwen3.5-Plus', 'direct'],
    ['openai', 'qwen3-max', 'direct'],
    ['openai', 'future-model', 'proxy'],
    ['gateway', 'future-model', 'direct'],
    ['gateway', 'internal', 'proxy'],
    ['other', 'internal', 'direct'],
    ['other', 'CLAUDE-LOCAL', 'direct'],
  ]) assert.equal(policy({ provider, model }), expected, `${provider}/${model}`)
})

function listen(t, server) {
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close(); server.closeAllConnections() })
  return once(server, 'listening').then(() => server.address().port)
}

test('concurrent streams isolate proxy, direct, loopback, and unrelated traffic', async (t) => {
  const undici = loadUndici()
  const { Agent, getGlobalDispatcher, setGlobalDispatcher } = undici
  const original = getGlobalDispatcher()
  class LocalAgent extends Agent {
    constructor() {
      super({ connect: { lookup: (_name, options, callback) => {
        callback(null, options.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4)
      } } })
    }
  }
  const previous = new LocalAgent()
  setGlobalDispatcher(previous)
  t.after(async () => { setGlobalDispatcher(original); await previous.close() })

  const received = []
  const upstream = createServer((req, res) => {
    received.push([req.url, tunneledPorts.has(req.socket.remotePort)])
    res.end(req.url)
  })
  const tunneledPorts = new Set()
  const port = await listen(t, upstream)
  const proxySockets = new Set()
  const proxyServer = createServer()
  proxyServer.on('connect', (req, socket, head) => {
    if (req.url !== `unified.test:${port}` && req.url !== `http://unified.test:${port}`) return socket.destroy()
    proxySockets.add(socket)
    const target = connect(port, '127.0.0.1')
    target.once('connect', () => {
      tunneledPorts.add(target.localPort)
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      target.pipe(socket).pipe(target)
    })
    socket.once('error', () => target.destroy())
    target.once('error', () => socket.destroy())
    socket.once('close', () => { proxySockets.delete(socket); target.destroy() })
  })
  const proxyPort = await listen(t, proxyServer)
  t.after(() => { for (const socket of proxySockets) socket.destroy() })

  let hook, enabled = true
  const ctx = { on(event, listener) {
    assert.equal(event, 'llm/stream')
    hook = listener
    return () => { hook = undefined }
  } }
  let selectedPort = proxyPort
  const dispose = installModelRouting(ctx, {
    undici: { ...undici, Agent: LocalAgent },
    proxyUrl: () => `http://127.0.0.1:${selectedPort}`,
    enabled: () => enabled,
    policy,
  })
  const runningDispatcher = getGlobalDispatcher()
  t.after(() => { if (getGlobalDispatcher() === runningDispatcher) dispose() })

  const gateway = `http://unified.test:${port}`
  const request = (url) => fetch(url, { signal: AbortSignal.timeout(5000) }).then((response) => response.text())
  const run = (model, path, { origin = gateway, wait = 0 } = {}) => hook({ provider: 'gateway', model }, async function* () {
    await delay(wait)
    yield await request(origin + path)
  }).next().then((result) => result.value)

  assert.deepEqual(await Promise.all([
    run('gpt-5.4', '/gpt', { wait: 30 }),
    run('deepseek-v4', '/deepseek'),
    run('gpt-5.4', '/local', { origin: `http://127.0.0.1:${port}` }),
    request(`${gateway}/unrelated`),
  ]), ['/gpt', '/deepseek', '/local', '/unrelated'])
  enabled = false
  await run('gpt-5.4', '/disabled')
  enabled = true
  const dead = createServer()
  const closedPort = await listen(t, dead)
  await new Promise((resolve) => dead.close(resolve))
  selectedPort = closedPort
  await assert.rejects(run('gpt-5.4', '/proxy-down'))
  selectedPort = proxyPort
  await run('gpt-5.4', '/proxy-restored')
  dispose()
  assert.equal(getGlobalDispatcher(), previous)
  await request(`${gateway}/unloaded`)
  assert.deepEqual(Object.fromEntries(received), {
    '/gpt': true, '/deepseek': false, '/local': false, '/unrelated': false, '/disabled': false, '/proxy-restored': true, '/unloaded': false,
  })
})
