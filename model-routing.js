import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const domesticModel = /^(?:deepseek|qwen|qwq|qvq|tongyi|glm|chatglm|ernie|wenxin|kimi|moonshot|minimax|abab|doubao|seed|hunyuan|yi|step|baichuan|spark|internlm|ling|ring)(?:$|[-_.0-9])/
const foreignModel = /^(?:gpt|chatgpt|codex|o[1-9]|claude|gemini|gemma|grok|llama|mistral|mixtral|codestral|ministral|devstral|command|jamba|nemotron|nova|phi|sonar)(?:$|[-_.0-9])/
const foreignProviders = new Set([
  'openai', 'openai-codex', 'anthropic', 'google', 'google-vertex', 'google-gemini-cli',
  'xai', 'mistral', 'cohere', 'perplexity',
])

const normalize = (value) => typeof value === 'string' ? value.trim().toLowerCase() : ''

export function createModelPolicy(rules = {}, { mode = 'auto', apiPolicies = {}, onDiscover } = {}) {
  const overrides = new Map()
  for (const [key, value] of Object.entries(rules ?? {})) {
    if (['direct', 'proxy'].includes(value)) overrides.set(normalize(key), value)
  }
  return ({ provider, model }) => {
    const providerId = normalize(provider)
    const modelId = normalize(model)
    const currentPolicies = typeof apiPolicies === 'function' ? apiPolicies() : apiPolicies
    const strategy = currentPolicies?.[providerId]
    const knownStrategy = ['auto', 'direct', 'proxy'].includes(strategy) ? strategy : undefined
    if (providerId && !knownStrategy) onDiscover?.(providerId)
    const currentMode = typeof mode === 'function' ? mode() : mode
    if (currentMode === 'manual' && knownStrategy && knownStrategy !== 'auto') return knownStrategy
    const override = overrides.get(`${providerId}/${modelId}`) ?? overrides.get(modelId)
    if (override) return override
    // Gateways commonly add vendor/ and region: prefixes to the upstream model ID.
    const family = modelId.split(/[/:]/).at(-1)
    if (domesticModel.test(family)) return 'direct'
    if (foreignModel.test(family)) return 'proxy'
    return modelId && foreignProviders.has(providerId) ? 'proxy' : 'direct'
  }
}

function isLoopback(origin) {
  const { hostname } = new URL(origin)
  const host = hostname.replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host)
    || host === '[::1]' || /^\[::ffff:7f[\da-f]{2}:/.test(host)
}

export function loadUndici() {
  const roots = [dirname(fileURLToPath(import.meta.url))]
  if (process.env.DSH_PROFILE_DIR) roots.push(process.env.DSH_PROFILE_DIR)
  if (process.resourcesPath) {
    roots.unshift(join(process.resourcesPath, 'app.asar', 'dsh'), join(process.resourcesPath, 'app', 'dsh'))
  }
  for (const root of roots) {
    const require = createRequire(join(root, 'package.json'))
    try {
      return require('undici')
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
  throw new Error('Unable to load the DSH host Undici transport')
}

export function installModelRouting(ctx, { undici, proxyUrl, enabled, policy }) {
  const { Agent, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } = undici
  const previous = getGlobalDispatcher()
  const direct = new Agent()
  let proxy, currentUrl
  function proxyTransport() {
    const url = typeof proxyUrl === 'function' ? proxyUrl() : proxyUrl
    if (currentUrl !== url) {
      const old = proxy
      proxy = new ProxyAgent({ uri: url, proxyTunnel: true })
      currentUrl = url
      if (old) void old.close().catch(() => {})
    }
    return proxy
  }
  const scope = new AsyncLocalStorage()
  let active = true

  // Keep a single dispatcher installed. Model streams can overlap without changing global proxy settings.
  function dispatch(options, handler) {
    const route = active && scope.getStore()
    if (!route) return previous.dispatch(options, handler)
    const transport = route === 'proxy' && !isLoopback(options.origin) ? proxyTransport() : direct
    return transport.dispatch(options, handler)
  }
  const dispatcher = new Proxy(previous, {
    get(target, key, receiver) {
      if (key === 'dispatch') return dispatch
      const member = Reflect.get(target, key, target)
      if (typeof member !== 'function') return member
      return member.bind(key === 'compose' ? receiver : target)
    },
  })
  const removeListener = ctx.on('llm/stream', (options, next) => {
    // Always establish a scope, so a nested call recalculates its own decision.
    const route = enabled() ? policy(options) : undefined
    const iterator = scope.run(route, () => next()[Symbol.asyncIterator]())
    return {
      [Symbol.asyncIterator]() { return this },
      next(value) { return scope.run(route, () => iterator.next(value)) },
      return(value) { return scope.run(route, () => iterator.return?.(value) ?? Promise.resolve({ done: true, value })) },
      throw(error) {
        return scope.run(route, async () => {
          if (iterator.throw) return iterator.throw(error)
          await iterator.return?.()
          throw error
        })
      },
    }
  })
  try {
    setGlobalDispatcher(dispatcher)
  } catch (error) {
    removeListener()
    void Promise.allSettled([direct.close(), proxy?.close()])
    throw error
  }
  return () => {
    active = false
    removeListener()
    if (getGlobalDispatcher() === dispatcher) setGlobalDispatcher(previous)
    void Promise.allSettled([direct.close(), proxy?.close()])
  }
}
