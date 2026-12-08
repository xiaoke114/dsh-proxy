import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { test } from 'node:test'
import { detectLocalProxies, isLocalSettingsRequest, validPort } from './external-proxy.js'

test('known config formats disclose only app and HTTP/Mixed port', (t) => {
  const dir = mkdtempSync(join(process.cwd(), '.dsh-proxy-fixture-'))
  assert.equal(dirname(dir), process.cwd())
  assert.match(basename(dir), /^\.dsh-proxy-fixture-[A-Za-z0-9]+$/)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const make = (relative, text) => {
    const path = join(dir, relative)
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text)
  }
  make('io.github.clash-verge-rev.clash-verge-rev/clash-verge.yaml', 'verge-mixed-port: 7897\nsecret: synthetic-secret\n')
  make('Clash for Windows/config.yaml', 'socks-port: 7898\n')
  make('v2rayN/guiConfigs/guiNConfig.json', JSON.stringify({ inbound: [{ protocol: 'socks', localPort: 10808 }, { protocol: 'http', localPort: 10809 }] }))
  make('sing-box/config.json', JSON.stringify({ inbounds: [{ type: 'mixed', listen: '127.0.0.1', listen_port: 2080 }] }))
  make('xray/config.json', JSON.stringify({ inbounds: [{ protocol: 'http', listen: '192.0.2.1', port: 2081 }] }))
  assert.deepEqual(detectLocalProxies({ APPDATA: dir, LOCALAPPDATA: dir }), [
    { app: 'Clash Verge Rev', port: 7897 }, { app: 'v2rayN', port: 10809 }, { app: 'sing-box', port: 2080 },
  ])
})

test('web settings refuse remote address, remote host, cross-origin, and cross-site writes', () => {
  const headers = { host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234', 'content-type': 'application/json' }
  const request = { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers }
  assert.equal(isLocalSettingsRequest(request, 'POST'), true)
  assert.equal(isLocalSettingsRequest(request, 'GET'), false)
  for (const patch of [{ host: 'example.test' }, { origin: 'https://example.test' }, { 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' }]) {
    assert.equal(isLocalSettingsRequest({ ...request, headers: { ...headers, ...patch } }, 'POST'), false)
  }
  assert.equal(isLocalSettingsRequest({ ...request, socket: { remoteAddress: '192.0.2.2' } }, 'POST'), false)
  assert.equal(isLocalSettingsRequest({ ...request, socket: {} }, 'POST'), false)
  assert.deepEqual([validPort('7897'), validPort(7897), validPort(65536)], [false, true, false])
})
