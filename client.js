window.__ModuleLoader__.load({
  id: '@local/dsh-proxy',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-proxy'
    const STORAGE_KEY = 'dsh-proxy.group'
    const readGroup = () => { try { return window.sessionStorage.getItem(STORAGE_KEY) || '' } catch { return '' } }
    const rememberGroup = (group) => { try { window.sessionStorage.setItem(STORAGE_KEY, group) } catch { /* optional */ } }

    const ZH = {
      title: '代理',
      subtitle: '内嵌 mihomo 内核：导入订阅、挑节点、起停，全在这里',
      core: '内核',
      running: '运行中',
      stopped: '已停止',
      starting: '启动中…',
      start: '启动内核',
      stop: '停止内核',
      version: '版本',
      ports: '端口',
      embedded: '已内嵌',
      subscribe: '订阅',
      subscribeUrl: '订阅链接（Clash 格式）',
      subscribePlaceholder: 'https://example.com/api/v1/clash?token=…',
      importUrl: '导入订阅',
      importLocal: '从本机 Clash Verge 导入',
      importing: '导入中…',
      noProfile: '还没有订阅',
      profileFrom: '来源',
      updated: '更新于',
      mode: '代理模式',
      modeRule: '规则',
      modeGlobal: '全局',
      modeDirect: '直连',
      modeHint: '规则模式按订阅里的规则分流；全局把所有流量丢给所选节点；直连等于不用代理。',
      nodes: '节点',
      currentNode: '当前节点',
      noNodes: '内核启动并导入订阅后，这里会出现节点组',
      routing: '模型分流',
      relay: '内置中继',
      relayOn: '本机 provider 可使用 http://127.0.0.1:{port}/v1。启用按模型分流时，中继使用当前配置的代理。',
      relayOff: '已关闭：provider 需自己配置出海方式。',
      relayUnavailable: '中继未启动',
      relayUpstream: '转发目标',
      routingOn: '国外模型交给所选代理，国内模型和未知渠道的未识别模型直连。本机网关始终直连。',
      routingOff: '已关闭，模型请求使用 DSH 原有网络设置。',
      routingUnavailable: '当前 DSH 宿主的模型分流不可用。',
      routingCoreStopped: 'mihomo 已停止，使用代理的模型请求会失败。',
      routingToggle: '按模型分流',
      strategy: '策略选择',
      strategyEmpty: '还没有可设置的 API。开启模型分流后，用该 API 发起一次模型请求即可登记。',
      proxyTestScope: '仅检测当前代理端口到测速服务的连通性。要验证模型服务，请发起一次模型请求。',
      strategyAuto: '自动选择策略',
      strategyManual: '手动选择策略',
      strategyHint: '自动模式按模型和 API 类型判断线路；手动模式按每个 API 的选择执行，新 API 会自动加入列表。本机网关始终直连，上游代理请在网关配置。',
      apiStrategy: 'API 策略',
      apiAuto: '自动',
      apiDirect: '直连',
      apiProxy: '代理',
      quickImport: '快捷导入',
      detect: '识别本机代理 App',
      proxyTest: '测试当前代理',
      proxyTestOk: '代理出口可用，耗时',
      detectedNone: '未找到支持的监听配置。可手动输入 App 的 HTTP / Mixed 端口。',
      externalHint: '只识别监听端口，不导入节点、订阅或账户。外部 App 需保持运行；纯 SOCKS 端口不可用。',
      externalPort: 'HTTP / Mixed 端口',
      useExternal: '使用外部代理',
      useEmbedded: '使用内嵌 mihomo',
      embeddedActive: '当前：内嵌 mihomo',
      externalActive: '当前：外部代理端口',
      refresh: '刷新',
      done: '已完成',
      loadFailed: '读取状态失败',
      working: '处理中…',
    }
    const EN = {
      title: 'Proxy',
      subtitle: 'Embedded mihomo core: import a subscription, pick a node, start or stop it here',
      core: 'Core',
      running: 'Running',
      stopped: 'Stopped',
      starting: 'Starting…',
      start: 'Start core',
      stop: 'Stop core',
      version: 'Version',
      ports: 'Ports',
      embedded: 'Embedded',
      subscribe: 'Subscription',
      subscribeUrl: 'Subscription URL (Clash format)',
      subscribePlaceholder: 'https://example.com/api/v1/clash?token=…',
      importUrl: 'Import',
      importLocal: 'Import from local Clash Verge',
      importing: 'Importing…',
      noProfile: 'No subscription yet',
      profileFrom: 'Source',
      updated: 'Updated',
      mode: 'Mode',
      modeRule: 'Rule',
      modeGlobal: 'Global',
      modeDirect: 'Direct',
      modeHint: 'Rule follows the subscription rules, Global sends everything to the selected node, Direct disables proxying.',
      nodes: 'Nodes',
      currentNode: 'Selected',
      noNodes: 'Node groups appear once the core runs with a subscription',
      routing: 'Model routing',
      relay: 'Built-in relay',
      relayOn: 'Point a local provider at http://127.0.0.1:{port}/v1. The relay uses the configured proxy when model routing is enabled.',
      relayOff: 'Off: the provider must handle its own egress.',
      relayUnavailable: 'Relay not running',
      relayUpstream: 'Forwards to',
      routingOn: 'Foreign models use the selected proxy. Domestic models, unrecognized models on unknown providers, and loopback gateways connect directly.',
      routingOff: 'Disabled. Model requests use the original DSH network settings.',
      routingUnavailable: 'Model routing is unavailable in this DSH host.',
      routingCoreStopped: 'Mihomo is stopped. Model requests requiring the proxy will fail.',
      routingToggle: 'Route by model',
      strategy: 'Strategy selection',
      strategyEmpty: 'No APIs discovered yet. Enable model routing and make one model request using the API to register it.',
      proxyTestScope: 'Checks connectivity from the selected proxy port to a test service. Make a model request to verify your model provider.',
      strategyAuto: 'Automatic strategy',
      strategyManual: 'Manual strategy',
      strategyHint: 'Automatic mode detects the route from the model and API type. Manual mode uses each API selection. New APIs are added automatically. Loopback gateways connect directly; set their upstream proxy in the gateway.',
      apiStrategy: 'API strategy',
      apiAuto: 'Auto',
      apiDirect: 'Direct',
      apiProxy: 'Proxy',
      quickImport: 'Quick import',
      detect: 'Detect local proxy apps',
      proxyTest: 'Test current proxy',
      proxyTestOk: 'Proxy reachable in',
      detectedNone: 'No supported listener found. Enter the HTTP / Mixed port manually.',
      externalHint: 'Only listener ports are imported, never nodes, subscriptions, or accounts. Keep the external app running. SOCKS-only ports are unsupported.',
      externalPort: 'HTTP / Mixed port',
      useExternal: 'Use external proxy',
      useEmbedded: 'Use embedded mihomo',
      embeddedActive: 'Current: embedded mihomo',
      externalActive: 'Current: external proxy port',
      refresh: 'Refresh',
      done: 'Done',
      loadFailed: 'Failed to read state',
      working: 'Working…',
    }

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0 24px' },
      lead: { margin: 0, fontSize: '13px', color: 'var(--dsw-alias-label-tertiary,#6b7280)', lineHeight: 1.5 },
      card: {
        border: '1px solid var(--dsw-alias-border-l2,#d0d7de)',
        background: 'var(--dsw-alias-bg-layer-3,#fff)',
        borderRadius: '12px', overflow: 'hidden',
      },
      cardHead: {
        display: 'flex', alignItems: 'center', gap: '8px',
        padding: '10px 14px', borderBottom: '1px solid var(--dsw-alias-border-l2,#d0d7de)',
      },
      cardTitle: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary,#1f2329)' },
      cardBody: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '14px' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      kv: { display: 'flex', gap: '12px', alignItems: 'baseline', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary,#6b7280)' },
      kvValue: { fontSize: '12px', color: 'var(--dsw-alias-label-primary,#1f2329)' },
      input: {
        boxSizing: 'border-box', border: '1px solid var(--dsw-alias-border-l2,#d0d7de)',
        background: 'var(--dsw-alias-bg-layer-2,#f6f8fa)', color: 'var(--dsw-alias-label-primary,#1f2329)',
        borderRadius: '6px', padding: '6px 8px', fontSize: '13px', minWidth: 0, flex: 1,
      },
      select: {
        boxSizing: 'border-box', border: '1px solid var(--dsw-alias-border-l2,#d0d7de)',
        background: 'var(--dsw-alias-bg-layer-2,#f6f8fa)', color: 'var(--dsw-alias-label-primary,#1f2329)',
        borderRadius: '6px', padding: '6px 8px', fontSize: '13px', minWidth: '180px', maxWidth: '320px',
      },
      button: {
        flex: 'none', border: '1px solid var(--dsw-alias-border-l2,#d0d7de)',
        background: 'var(--dsw-alias-bg-layer-2,#f6f8fa)', color: 'var(--dsw-alias-label-primary,#1f2329)',
        borderRadius: '6px', padding: '5px 12px', fontSize: '12px', cursor: 'pointer',
      },
      primary: {
        flex: 'none', border: 'none', background: 'var(--dsw-alias-state-business-primary,#4f8cff)',
        color: '#fff', borderRadius: '6px', padding: '6px 14px', fontSize: '13px', cursor: 'pointer',
      },
      danger: {
        flex: 'none', border: '1px solid var(--dsw-alias-border-l2,#d0d7de)',
        background: 'transparent', color: 'var(--dsw-alias-label-danger,#cf222e)',
        borderRadius: '6px', padding: '6px 14px', fontSize: '13px', cursor: 'pointer',
      },
      badge: (on) => ({
        flex: 'none', fontSize: '11px', borderRadius: '999px', padding: '2px 9px',
        border: '1px solid ' + (on ? 'var(--dsw-alias-label-success,#1a7f37)' : 'var(--dsw-alias-border-l2,#d0d7de)'),
        color: on ? 'var(--dsw-alias-label-success,#1a7f37)' : 'var(--dsw-alias-label-tertiary,#6b7280)',
      }),
      hint: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary,#6b7280)', lineHeight: 1.45 },
      ok: { fontSize: '12px', color: 'var(--dsw-alias-label-success,#1a7f37)' },
      bad: { fontSize: '12px', color: 'var(--dsw-alias-label-danger,#cf222e)' },

    }

    async function call(path, body, signal) {
      const init = body === undefined
        ? { method: 'GET' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      try {
        const response = await fetch(path, { ...init, signal })
        const text = await response.text()
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          return { ok: false, message: '接口未就绪（HTTP ' + response.status + '）：' + String(text).slice(0, 80) }
        }
        return json && typeof json === 'object' ? json : { ok: false, message: 'bad response' }
      } catch (error) {
        return { ok: false, message: String(error && error.message ? error.message : error) }
      }
    }

    const timeText = (ms) => {
      if (!ms) return '—'
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    }

    function Card({ title, children, right }) {
      return h('div', { style: S.card },
        h('div', { style: S.cardHead }, h('span', { style: S.cardTitle }, title), right ?? null),
        h('div', { style: S.cardBody }, children),
      )
    }

    function Page(props) {
      const t = props.t
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const [note, setNote] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [url, setUrl] = React.useState('')
      const [candidates, setCandidates] = React.useState(null)
      const [portText, setPortText] = React.useState('')
      const [proxyTest, setProxyTest] = React.useState(null)
      const [groupId, setGroupId] = React.useState(readGroup)

      const pendingRefresh = React.useRef(null)
      const mounted = React.useRef(false)
      const refresh = React.useCallback(({ replace = false } = {}) => {
        if (!mounted.current) return
        if (pendingRefresh.current && !replace) return pendingRefresh.current.task
        pendingRefresh.current?.controller.abort()
        const controller = new AbortController()
        const task = (async () => {
          const out = await call('/api/dsh-proxy/state', undefined, controller.signal)
          if (controller.signal.aborted) return
          if (out.ok) {
            setState(out.value)
            setError('')
          } else setError(out.message || t('loadFailed'))
        })().finally(() => {
          if (pendingRefresh.current?.controller === controller) pendingRefresh.current = null
        })
        pendingRefresh.current = { controller, task }
        return task
      }, [t])

      React.useEffect(() => {
        mounted.current = true
        void refresh()
        const timer = setInterval(() => { void refresh() }, 3000)
        return () => {
          mounted.current = false
          clearInterval(timer)
          pendingRefresh.current?.controller.abort()
          pendingRefresh.current = null
        }
      }, [refresh])

      const groups = (state && state.groups) || []
      const hasSavedNode = (g) => g.nodes.includes(state?.selections?.[g.name])

      const run = async (key, path, body) => {
        setProxyTest(null)
        setBusy(key)
        setNote('')
        const out = await call(path, body)
        if (!out.ok) {
          setBusy('')
          setNote(out.message || 'failed')
          return
        }
        if (key.startsWith('mode:')) {
          setGroupId('')
          rememberGroup('')
        }
        setNote(t('done'))
        await refresh({ replace: true })
        setBusy('')
      }

      if (!state) {
        return h('div', { style: S.wrap },
          h('p', { style: S.lead }, t('subtitle')),
          error ? h('p', { style: S.bad }, error) : h('p', { style: S.hint }, '…'),
        )
      }

      const activeGroup = groups.find((g) => g.name === groupId)
        || (state.mode === 'global' && groups.find((g) => g.name === 'GLOBAL'))
        || groups.find((g) => g.name === state.selectedGroup && g.name !== 'GLOBAL')
        || groups.find((g) => g.name !== 'GLOBAL' && hasSavedNode(g))
        || groups.find((g) => g.name !== 'GLOBAL' && g.type === 'Selector')
        || groups[0] || null
      const selected = activeGroup?.now || ''

      const coreCard = h(Card, {
        title: t('core'),
        right: h('span', { style: S.badge(state.running) }, state.running ? t('running') : t('stopped')),
      },
        h('div', { style: S.kv },
          h('span', null, t('version')),
          h('span', { style: S.kvValue }, state.running ? 'mihomo ' + state.version : '—'),
          h('span', null, t('ports')),
          h('span', { style: S.kvValue }, String(state.mixedPort) + ' / ctl ' + String(state.controllerPort)),
          h('span', null, t('embedded')),
          h('span', { style: S.kvValue }, state.embeddedCore ? '✓' : '—'),
        ),
        h('div', { style: S.row },
          state.running
            ? h('button', { style: S.danger, disabled: busy !== '', onClick: () => run('core', '/api/dsh-proxy/core', { action: 'stop' }) },
                busy === 'core' ? t('working') : t('stop'))
            : h('button', { style: S.primary, disabled: busy !== '' || state.embeddedBlocked || Boolean(state.routing.externalPort), onClick: () => run('core', '/api/dsh-proxy/core', { action: 'start' }) },
                busy === 'core' ? t('starting') : t('start')),
          h('button', { style: S.button, onClick: () => { void refresh() } }, t('refresh')),
        ),
      )

      const subscribeCard = h(Card, { title: t('subscribe') },
        h('div', { style: S.kv },
          h('span', null, t('profileFrom')),
          h('span', { style: S.kvValue }, state.profile.present ? (state.profile.name || state.profile.source) : t('noProfile')),
          h('span', null, t('updated')),
          h('span', { style: S.kvValue }, timeText(state.profile.updatedAt)),
        ),
        h('div', { style: S.row },
          h('input', {
            style: S.input, value: url, placeholder: t('subscribePlaceholder'),
            onChange: (e) => setUrl(e.target.value),
          }),
          h('button', {
            style: S.primary, disabled: busy !== '' || url.trim() === '',
            onClick: () => run('url', '/api/dsh-proxy/subscribe', { url: url.trim() }),
          }, busy === 'url' ? t('importing') : t('importUrl')),
        ),
        h('div', { style: S.row },
          h('button', {
            style: S.button, disabled: busy !== '' || !state.clashVerge.profiles,
            onClick: () => run('local', '/api/dsh-proxy/subscribe', { importLocal: true }),
          }, busy === 'local' ? t('importing') : t('importLocal')),
          state.clashVerge.profiles ? null : h('span', { style: S.hint }, '（本机未发现 Clash Verge 订阅）'),
        ),
      )

      const modeButton = (mode, label) => h('button', {
        key: mode,
        style: state.mode === mode ? S.primary : S.button,
        disabled: busy !== '',
        onClick: () => run('mode:' + mode, '/api/dsh-proxy/mode', { mode }),
      }, label)

      const modeCard = h(Card, { title: t('mode') },
        h('div', { style: S.row },
          modeButton('rule', t('modeRule')),
          modeButton('global', t('modeGlobal')),
          modeButton('direct', t('modeDirect')),
        ),
        h('div', { style: S.hint }, t('modeHint')),
      )

      const nodeCard = h(Card, { title: t('nodes') },
        groups.length === 0
          ? h('div', { style: S.hint }, t('noNodes'))
          : h(React.Fragment, null,
              h('div', { style: S.row },
                h('select', {
                  style: S.select, value: activeGroup ? activeGroup.name : '',
                  disabled: busy !== '',
                  onChange: (e) => {
                    const group = e.target.value
                    setGroupId(group)
                    rememberGroup(group)
                  },
                }, groups.map((g) => h('option', { key: g.name, value: g.name }, g.name + ' (' + String(g.nodes.length) + ')'))),
                h('span', { style: S.hint }, t('currentNode') + ': ' + (selected || '—')),
              ),
              h('div', { style: S.row },
                h('select', {
                  style: S.select, value: selected,
                  disabled: busy !== '' || activeGroup.type !== 'Selector',
                  onChange: (e) => run('node', '/api/dsh-proxy/select', { group: activeGroup.name, name: e.target.value }),
                }, activeGroup.nodes.map((n) => h('option', { key: n, value: n }, n))),
                busy === 'node' ? h('span', { style: S.hint }, t('working')) : null,
              ),
            ),
      )

      const externalPort = state.routing.externalPort
      const portNumber = /^\d+$/.test(portText) ? Number(portText) : 0
      const detect = async () => {
        setBusy('detect')
        setNote('')
        const out = await call('/api/dsh-proxy/routing', { action: 'detect' })
        if (out.ok) setCandidates(out.value.candidates)
        else setNote(out.message || t('loadFailed'))
        setBusy('')
      }
      const chooseExternal = (port) => run('external', '/api/dsh-proxy/routing', { action: 'external', port })
      const testProxy = async () => {
        setBusy('test-proxy')
        setProxyTest(null)
        try {
          const out = await call('/api/dsh-proxy/routing', { action: 'test' })
          setProxyTest({ ok: out.ok, text: out.ok ? t('proxyTestOk') + ' ' + out.value.elapsedMs + ' ms' : out.message || t('loadFailed') })
        } finally {
          setBusy('')
        }
      }
      const importCard = h(Card, { title: t('quickImport') },
        h('div', { style: S.hint }, externalPort ? t('externalActive') + ' ' + externalPort : t('embeddedActive')),
        h('div', { style: S.hint }, t('externalHint')),
        h('div', { style: S.row },
          h('button', { style: S.button, disabled: busy !== '', onClick: detect }, busy === 'detect' ? t('working') : t('detect')),
          externalPort ? h('button', { style: S.button, disabled: busy !== '', onClick: () => chooseExternal(null) }, t('useEmbedded')) : null,
          h('button', { style: S.button, disabled: busy !== '' || (!externalPort && !state.running), onClick: testProxy }, busy === 'test-proxy' ? t('working') : t('proxyTest')),
          proxyTest ? h('span', { role: 'status', style: proxyTest.ok ? S.ok : S.bad }, proxyTest.text) : null,
        ),
        h('div', { style: S.hint }, t('proxyTestScope')),
        candidates?.length === 0 ? h('div', { style: S.hint }, t('detectedNone')) : null,
        ...((candidates || []).map(({ app, port }) => h('div', { key: app + port, style: S.row },
          h('span', { style: S.hint }, app + ' · ' + port),
          h('button', { style: S.button, disabled: busy !== '' || externalPort === port, onClick: () => chooseExternal(port) }, t('useExternal')),
        ))),
        h('div', { style: S.row },
          h('input', { style: S.input, inputMode: 'numeric', maxLength: 5, value: portText, 'aria-label': t('externalPort'), placeholder: t('externalPort'), onChange: (e) => setPortText(e.target.value) }),
          h('button', { style: S.button, disabled: busy !== '' || portNumber < 1024 || portNumber > 65535, onClick: () => chooseExternal(portNumber) }, t('useExternal')),
        ),
      )

      const strategyMode = state.routing.strategyMode === 'manual' ? 'manual' : 'auto'
      const apiPolicies = state.routing.apiPolicies || {}
      const apiEntries = Object.entries(apiPolicies).sort(([a], [b]) => a.localeCompare(b))
      const strategyButton = (mode, label) => h('button', {
        key: mode,
        style: strategyMode === mode ? S.primary : S.button,
        disabled: busy !== '',
        onClick: () => run('strategy:' + mode, '/api/dsh-proxy/strategy', { action: 'mode', mode }),
      }, label)
      const strategyCard = h(Card, { title: t('strategy') },
        h('div', { style: S.row },
          strategyButton('auto', t('strategyAuto')),
          strategyButton('manual', t('strategyManual')),
        ),
        h('div', { style: S.hint }, t('strategyHint')),
        strategyMode === 'manual' && !apiEntries.length ? h('div', { style: S.hint }, t('strategyEmpty')) : null,
        strategyMode === 'manual' && apiEntries.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              apiEntries.map(([api, strategy]) => h('div', { key: api, style: S.row },
                h('span', { style: { ...S.kvValue, minWidth: '160px' } }, api),
                h('select', {
                  style: S.select, value: strategy, disabled: busy !== '',
                  'aria-label': t('apiStrategy') + ' ' + api,
                  onChange: (e) => run('api:' + api, '/api/dsh-proxy/strategy', { action: 'api', api, strategy: e.target.value }),
                }, [
                  h('option', { key: 'auto', value: 'auto' }, t('apiAuto')),
                  h('option', { key: 'direct', value: 'direct' }, t('apiDirect')),
                  h('option', { key: 'proxy', value: 'proxy' }, t('apiProxy')),
                ]),
              )),
            )
          : null,
      )

      const relayCard = h(Card, { title: t('relay') },
        h('div', { style: S.row },
          h('span', { style: S.badge(Boolean(state.relay?.listening)) },
            state.relay?.listening ? t('running') : t('stopped')),
          h('span', { style: S.hint }, t('relayUpstream') + ': ' + (state.relay?.upstream ?? '—')),
        ),
        h('div', { style: S.hint },
          state.relay?.error ? state.relay.error
            : state.relay?.listening
              ? t('relayOn').replace('{port}', String(state.relay.port))
              : t('relayOff')),
      )

      const routingCard = h(Card, { title: t('routing') },
        h('div', { style: S.row },
          h('button', {
            style: state.routing.enabled ? S.primary : S.button,
            disabled: busy !== '' || !state.routing.available,
            onClick: () => run('routing', '/api/dsh-proxy/routing', { enabled: !state.routing.enabled }),
          }, t('routingToggle')),
          h('span', { style: S.hint }, t(!state.routing.available ? 'routingUnavailable' : state.routing.enabled ? 'routingOn' : 'routingOff')),
        ),
        state.routing.available && state.routing.enabled && !externalPort && !state.running
          ? h('div', { style: S.bad }, t('routingCoreStopped')) : null,
      )

      return h('div', { style: S.wrap },
        h('p', { style: S.lead }, t('subtitle')),
        error ? h('p', { style: S.bad }, error) : null,
        note ? h('div', { role: 'status', style: note === t('done') ? S.ok : S.bad }, note) : null,
        importCard,
        state.embeddedIssue ? h('div', { role: 'status', style: S.bad }, state.embeddedIssue) : null,
        coreCard, relayCard, subscribeCard, routingCard, strategyCard, modeCard, nodeCard,
      )
    }

    function Icon(props) {
      const size = typeof props.size === 'number' ? props.size : 18
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none', 'aria-hidden': true,
        style: { opacity: props.active ? 1 : 0.85 },
      },
        h('circle', { cx: 9, cy: 12, r: 4.2, stroke: 'currentColor', strokeWidth: 1.7 }),
        h('circle', { cx: 16, cy: 12, r: 4.2, stroke: 'currentColor', strokeWidth: 1.7 }),
        h('path', { d: 'M13.2 12h-0.4', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-proxy: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'proxy', order: 12, locale: NS,
          label: () => t('title'),
          inject: () => ({ t }),
        }, Page))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: 'proxy', order: 12, label: () => t('title'),
        }, Icon))
      },
    }
  },
})
