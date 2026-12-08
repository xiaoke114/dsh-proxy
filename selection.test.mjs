import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { apply, CoreManager } from './index.js'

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
  }, { dataDir, autoStart: false, controllerPort: 65535 })

  async function request(path, body) {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method: body ? 'POST' : 'GET',
      headers: { host: '127.0.0.1:51936', ...(body ? { 'content-type': 'application/json' } : {}) },
      socket: { remoteAddress: '127.0.0.1' },
    })
    let response
    await routes.get('/api/dsh-proxy/' + path)(req, {
      writeHead(status) { assert.equal(status, 200) },
      end(text) { response = JSON.parse(text) },
    })
    assert.equal(response.ok, true, response.message)
    return response.value
  }

  await request('strategy', { action: 'mode', mode: 'manual' })
  await request('strategy', { action: 'api', api: 'example-api', strategy: 'proxy' })
  const { routing } = await request('state')
  assert.equal(routing.strategyMode, 'manual')
  assert.deepEqual(routing.apiPolicies, { 'example-api': 'proxy' })
  const saved = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'))
  assert.equal(saved.strategyMode, routing.strategyMode)
  assert.deepEqual(saved.apiPolicies, routing.apiPolicies)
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
  }, useEffect() {}, useCallback: (f) => f }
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
