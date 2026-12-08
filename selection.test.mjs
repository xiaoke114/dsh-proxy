import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:net'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { apply, CoreManager } from './index.js'

test('a source-only ZIP loads without YAML and reports how to enable the core', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-proxy-no-deps-'))
  t.after(() => rmSync(dir, { recursive: true }))
  for (const file of ['package.json', 'index.js', 'external-proxy.js', 'model-routing.js', 'relay.js', 'formats.js']) {
    copyFileSync(new URL(file, import.meta.url), join(dir, file))
  }
  const { CoreManager: BareManager } = await import(pathToFileURL(join(dir, 'index.js')).href)
  const manager = new BareManager({ dataDir: dir }, () => {})
  assert.throws(() => manager.renderConfig(), { status: 503, message: /npm install --omit=dev/ })
})

test('proxy probe uses the fetch implementation shipped with its proxy agent', async (t) => {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected global fetch') })
  const manager = new CoreManager({}, () => {})
  await assert.rejects(manager.testProxy(port), new RegExp(String(port)))
})

test('port conflicts keep settings available and block embedded startup', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-proxy-port-conflict-'))
  const routes = new Map()
  const effects = []
  const webServer = { register({ path, handler }) { routes.set(path, handler) } }
  t.after(() => {
    for (const dispose of effects.reverse()) dispose()
    rmSync(dataDir, { recursive: true })
  })
  apply({
    get: () => webServer,
    on: () => () => {},
    effect(fn) { const dispose = fn(); if (dispose) effects.push(dispose) },
  }, { dataDir, mixedPort: 7891, controllerPort: 7891, relayPort: 7891 })
  let state
  await routes.get('/api/dsh-proxy/state')({
    method: 'GET', headers: { host: '127.0.0.1:51936' }, socket: { remoteAddress: '127.0.0.1' },
  }, { writeHead(status) { assert.equal(status, 200) }, end(text) { state = JSON.parse(text).value } })
  assert.equal(state.running, false)
  assert.equal(state.embeddedBlocked, true)
  assert.match(state.embeddedIssue, /端口相同/)
  assert.equal(state.routing.available, false)
  assert.equal(state.relay.listening, false)
  assert.match(state.relay.error, /端口相同/)

  const req = Object.assign(Readable.from([JSON.stringify({ action: 'external', port: 64321 })]), {
    method: 'POST', headers: { host: '127.0.0.1:51936', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  })
  await routes.get('/api/dsh-proxy/routing')(req, {
    writeHead(status) { assert.equal(status, 200) }, end() {},
  })
  await routes.get('/api/dsh-proxy/state')({
    method: 'GET', headers: { host: '127.0.0.1:51936' }, socket: { remoteAddress: '127.0.0.1' },
  }, { writeHead(status) { assert.equal(status, 200) }, end(text) { state = JSON.parse(text).value } })
  assert.equal(state.routing.available, true)
  assert.equal(state.routing.externalPort, 64321)
})

test('strategy writes are persisted and exposed by the settings state route', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-proxy-settings-'))
  const routes = new Map()
  const effects = []
  const webServer = { register({ path, handler }) { routes.set(path, handler) } }
  t.after(() => {
    for (const dispose of effects.reverse()) dispose()
    rmSync(dataDir, { recursive: true })
  })
  apply({
    get: () => webServer,
    on: () => () => {},
    effect(fn) { const dispose = fn(); if (dispose) effects.push(dispose) },
  }, { dataDir, autoStart: false, controllerPort: 65535, relayEnabled: false })

  async function request(path, body, status = 200, chunks = body ? [JSON.stringify(body)] : []) {
    const req = Object.assign(Readable.from(chunks), {
      method: body ? 'POST' : 'GET',
      headers: { host: '127.0.0.1:51936', ...(body ? { 'content-type': 'application/json' } : {}) },
      socket: { remoteAddress: '127.0.0.1' },
    })
    let response
    await routes.get('/api/dsh-proxy/' + path)(req, {
      writeHead(actual) { assert.equal(actual, status) },
      end(text) { response = JSON.parse(text) },
    })
    assert.equal(response.ok, status === 200, response.message)
    return response.value
  }

  await request('strategy', { action: 'mode', mode: 'manual' })
  await request('strategy', { action: 'api', api: 'example-api', strategy: 'proxy' })
  const encoded = Buffer.from(JSON.stringify({ action: 'api', api: '\u4e2d\u6587', strategy: 'direct' }))
  const split = encoded.indexOf(Buffer.from('\u4e2d')) + 1
  await request('strategy', {}, 200, [encoded.subarray(0, split), encoded.subarray(split)])
  await request('strategy', {}, 413, [Buffer.alloc(256 * 1024 + 1)])
  await request('strategy', {}, 400, ['[]'])
  const { routing } = await request('state')
  assert.equal(routing.strategyMode, 'manual')
  assert.deepEqual(routing.apiPolicies, { 'example-api': 'proxy', '\u4e2d\u6587': 'direct' })
  const saved = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(saved.strategyMode, routing.strategyMode)
  assert.deepEqual(saved.apiPolicies, routing.apiPolicies)
})

test('imports a complete profile and preserves DNS without exposing listeners', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-proxy-profile-'))
  t.after(() => rmSync(dataDir, { recursive: true }))
  const stateFile = join(dataDir, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ mode: 'invalid\nmode', selections: 'old', secret: 'invalid\nsecret' }))
  const manager = new CoreManager({ dataDir, stateFile, mixedPort: 17891, controllerPort: 19091, defaultMode: 'rule' }, () => {})
  assert.deepEqual(manager.state.selections, {})
  mkdirSync(join(dataDir, 'profiles'))
  writeFileSync(join(dataDir, 'profiles.yaml'), `current: merge
items:
  - uid: merge
    type: merge
    file: Merge.yaml
  - uid: subscription
    type: remote
    file: profile.yaml
    name: Test subscription
`)
  writeFileSync(join(dataDir, 'profiles', 'profile.yaml'), `"port": 7000
allow-lan: true
bind-address: 0.0.0.0
proxies: []
dns:
  enable: true
  listen: 0.0.0.0:53
  nameserver: [1.1.1.1]
proxy-groups:
  - name: Test
    proxies: ["剩余流量：1 GB", "剩余流量 71 GB", "官网 example.com", "流量包-香港"]
  - name: All
    proxies: ["套餐到期：明天"]
`)
  assert.deepEqual(manager.importFromClashVerge(dataDir), { name: 'Test subscription' })
  const config = parse(readFileSync(manager.renderConfig(), 'utf8'))
  assert.equal(config.mode, 'rule')
  assert.equal(config.port, undefined)
  assert.equal(config['allow-lan'], false)
  assert.equal(config['bind-address'], '127.0.0.1')
  assert.equal(config['external-controller'], '127.0.0.1:19091')
  assert.match(config.secret, /^[a-f0-9]{24}$/)
  assert.deepEqual(config.dns, { enable: true, nameserver: ['1.1.1.1'] })
  assert.deepEqual(config['proxy-groups'].map((group) => group.proxies), [['流量包-香港'], ['REJECT']])
  const previous = readFileSync(manager.renderConfig(), 'utf8')
  writeFileSync(manager.profilePath(), 'proxies: [')
  assert.throws(() => manager.renderConfig(), /重新导入/)
  assert.equal(readFileSync(join(dataDir, 'config.yaml'), 'utf8'), previous)
})

test('explicit corePath takes precedence over the cached core', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-proxy-core-path-'))
  t.after(() => rmSync(dataDir, { recursive: true }))
  const coreDir = join(dataDir, 'core')
  mkdirSync(coreDir)
  const cached = join(coreDir, process.platform === 'win32' ? 'mihomo.exe' : 'mihomo')
  writeFileSync(cached, 'cached')
  const corePath = join(dataDir, 'custom-core')
  writeFileSync(corePath, 'custom')
  const manager = new CoreManager({ dataDir, coreDir, corePath }, () => {})
  assert.equal(manager.coreBinary(), corePath)
  assert.equal(manager.prepareFiles(), corePath)
  manager.cfg.corePath = join(dataDir, 'missing-core')
  assert.throws(() => manager.prepareFiles(), { status: 503, message: /corePath/ })
})

test('serializes core operations and waits for exit instead of the killed flag', async () => {
  const manager = new CoreManager({}, () => {})
  const calls = []
  const child = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null, killed: false,
    kill(signal) {
      this.killed = true
      calls.push(signal)
      setTimeout(() => {
        this.signalCode = signal
        this.emit('exit', null, signal)
      }, 120)
    },
  })
  manager.child = child
  manager.startCore = async () => {
    assert.equal(manager.child, null)
    calls.push('start')
  }
  await Promise.all([manager.stop(), manager.start()])
  assert.deepEqual(calls, ['SIGTERM', 'start'])
})

test('saves accepted selections, restores valid nodes only, and preserves GLOBAL', async () => {
  const state = { selections: { GLOBAL: 'DIRECT', Main: 'old', Missing: 'gone', Auto: 'a' } }
  const main = { type: 'Selector', now: 'old', all: ['old', 'new'] }
  const proxies = { GLOBAL: { type: 'Selector', now: 'DIRECT', all: ['DIRECT'] }, Main: main,
    Missing: { type: 'Selector', now: 'next', all: ['next'] }, Auto: { type: 'URLTest', all: ['a'] } }
  const writes = []
  const manager = Object.assign(Object.create(CoreManager.prototype), {
    state, logger: (msg) => assert.fail(msg), save: () => writes.push('saved'),
    async api(path, init) {
      if (path === '/proxies') return { proxies }
      assert.equal(path, '/proxies/Main')
      assert.equal(init.method, 'PUT')
      const { name } = JSON.parse(init.body)
      if (!main.all.includes(name)) throw new Error('invalid node')
      writes.push(name)
      main.now = name
    },
  })
  await assert.rejects(manager.selectNode('Main', 'invalid'))
  assert.equal(state.selections.Main, 'old')
  await manager.selectNode('Main', 'new')
  assert.equal(state.selectedGroup, 'Main')
  assert.equal(state.selections.Main, 'new')
  main.now = 'old'
  await manager.restoreSelections()
  assert.equal(main.now, 'new')
  assert.deepEqual(writes, ['new', 'saved', 'new'])
})

test('reopened settings show the saved rule group and the actual live node', () => {
  let bundle, page
  const storage = new Map()
  const groups = [
    { name: 'GLOBAL', type: 'Selector', now: 'DIRECT', nodes: ['DIRECT'] },
    { name: 'Main', type: 'Selector', now: 'live', nodes: ['saved', 'live'] },
  ]
  const state = { running: true, mode: 'rule', groups, selections: { Main: 'saved' }, routing: {}, profile: {}, clashVerge: {} }
  function h(type, props, ...children) { return { type, props, children } }
  let hook
  const React = { createElement: h, useState(value) {
    return [hook++ === 0 ? state : typeof value === 'function' ? value() : value, () => {}]
  }, useEffect() {}, useCallback: (f) => f, useRef: (current) => ({ current }) }
  const window = { __ModuleLoader__: { load: (value) => { bundle = value } }, sessionStorage: { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) } }
  runInNewContext(readFileSync(new URL('./client.js', import.meta.url), 'utf8'), { window })
  bundle.factory(() => React).apply({ effect() {}, locale: { bind: () => (k) => k }, slots: {
    inject: (name, fn) => { if (name === 'settings.section') fn() }, register: (_, component) => { page = component },
  } })
  function selects() {
    hook = 0
    const values = []
    function walk(node) {
      if (node?.type === 'select') values.push(node.props)
      node?.children?.forEach(walk)
    }
    walk(page({ t: (k) => k }))
    return values
  }
  assert.deepEqual(selects().map((el) => el.value), ['Main', 'live'])
  selects()[0].onChange({ target: { value: 'GLOBAL' } })
  assert.deepEqual(selects().map((el) => el.value), ['GLOBAL', 'DIRECT'])
  storage.clear()
  state.mode = 'global'
  assert.deepEqual(selects().map((el) => el.value), ['GLOBAL', 'DIRECT'])
})
