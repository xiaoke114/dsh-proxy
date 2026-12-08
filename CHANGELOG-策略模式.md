# DSH Proxy 策略模式更新说明

## 更新概览

本次更新修复了新增 API 没有代理策略的问题，并在 DSH 设置页增加自动选择策略和手动选择策略两种模式。

## 内嵌代理故障排查

本机排查发现，内嵌 mihomo 正常监听时，已选节点仍可能连接超时。同一订阅的「故障转移」组通过内核健康检查选择可用节点。本机切换该组后，通过内嵌端口访问测速服务得到 HTTP 204，访问模型接口也收到了服务端的 HTTP 401 鉴权响应。故障转移需要订阅提供该组。参考 [mihomo 的故障转移实现](https://github.com/MetaCubeX/mihomo/blob/Meta/adapter/outboundgroup/fallback.go)。

设置页新增「测试当前代理」，使用当前配置的内嵌或外部代理端口执行 HTTPS 连通性检查，并显示耗时或失败提示。此次也修复了状态接口遗漏策略模式与 API 列表的问题，页面刷新后可以读取已保存的策略。

如果模型地址是本机网关，插件只负责 DSH 到网关这一段，网关需要自行设置上游代理。本机的模型网关原先仍指向 Clash Verge，改用 DSH 内嵌端口后，网关日志记录到模型请求返回 HTTP 200。该本机配置调整独立于插件发布。

## 修复内容

### 修复新增 API 没有代理策略

此前插件只读取配置中的静态 `modelRoutes`。当 DSH 增加新的 API provider 时，新 API 不会进入代理策略记录，也无法在设置页中管理。

现在插件会在 `llm/stream` 首次收到新的 API provider 时自动登记该 API，并保存为 `auto` 策略。新 API 会立即拥有可执行的默认策略，也会显示在手动策略列表中。

### 修复策略配置无法持久化

API 策略现在保存到插件的 `state.json` 中。重启 DSH 后，已保存的策略仍然有效，不需要重新设置。

旧版 `state.json` 没有策略字段时，插件会自动补充默认值，不影响已有订阅、节点和代理设置。

### 修复手动策略修改不能实时生效

代理路由不再使用初始化时的策略快照。用户在设置页修改 API 策略后，下一次模型请求会直接使用最新配置。

### 保留旧配置兼容性

原有的 `modelRoutes` 配置继续有效。旧版 `createModelPolicy(rules)` 调用方式也保持兼容，升级后不需要立刻重写已有配置。

## 新增功能

### 自动选择策略模式

自动模式沿用插件原有的模型分流规则。

- DeepSeek、Qwen、GLM 等国内模型默认直连
- GPT、Claude、Gemini 等国外模型默认使用代理
- 已知国外 provider 的未知模型默认使用代理
- 未识别的 provider 和模型默认直连
- 回环地址始终直连
- `modelRoutes` 中的显式规则优先于自动判断

### 手动选择策略模式

手动模式允许为每个已发现的 API provider 单独选择线路。

每个 API 可以设置为以下三种策略。

- `自动` 继续使用模型和 provider 判断规则
- `直连` 强制使用直连
- `代理` 强制使用代理

策略按 API provider 保存。例如可以让 `openai` 始终走代理，让某个本地网关始终直连。

### 设置页策略管理

「设置 → 代理」中新增「策略选择」区域，提供以下功能。

- 切换自动选择策略和手动选择策略
- 查看已经发现的 API
- 为每个 API 选择自动、直连或代理
- 修改后立即刷新状态并保存
- 新 API 自动出现在策略列表中

### API 策略 HTTP 接口

新增设置接口用于保存策略。

```text
POST /api/dsh-proxy/strategy
```

切换整体模式。

```json
{
  "action": "mode",
  "mode": "auto"
}
```

设置单个 API 的策略。

```json
{
  "action": "api",
  "api": "openai",
  "strategy": "proxy"
}
```

状态接口中的 `routing` 现在包含策略信息。

```json
{
  "strategyMode": "manual",
  "apiPolicies": {
    "openai": "proxy",
    "local-gateway": "direct"
  }
}
```

## 数据结构

插件会在 `state.json` 中保存以下字段。

```json
{
  "strategyMode": "auto",
  "apiPolicies": {
    "openai": "auto",
    "anthropic": "proxy",
    "local-gateway": "direct"
  }
}
```

`strategyMode` 支持 `auto` 和 `manual`。

`apiPolicies` 的策略值支持 `auto`、`direct` 和 `proxy`。

## 使用方式

1. 重启 DSH，使插件宿主代码重新加载。
2. 对 DSH 设置页面执行一次 `Ctrl+Shift+R` 硬刷新。
3. 打开「设置 → 代理」。
4. 在「策略选择」中选择自动模式或手动模式。
5. 使用新的 API 发起一次模型请求，让插件自动登记该 API。
6. 切换到手动模式，为对应 API 选择自动、直连或代理。

## 兼容性说明

- 已有订阅、节点选择和内嵌 mihomo 配置不会被清除。
- 已有 `modelRoutes` 配置继续生效。
- 已有 `state.json` 会自动迁移到包含策略字段的格式。
- 回环网关仍然始终直连。
- 代理不可用时，原有的代理失败行为保持不变，不会静默回退到直连。

## 验证记录

已完成以下检查。

- 活跃源码和发行副本的 JavaScript 语法检查
- 自动模式下国内模型和国外模型的路由检查
- 新 API 自动发现检查
- 手动策略覆盖自动策略检查
- 修改策略后实时读取最新策略检查
- 旧版静态规则调用方式兼容性检查

完整 Node 回归测试在本机通过，共 8 项。覆盖新 API 自动发现、手动策略覆盖、设置接口保存与读回、并发分流、回环直连、节点选择恢复和外部代理识别。关闭 Clash Verge 后，确认其进程和 `7897` 监听均已退出。内嵌 `7891` 的 HTTPS 检测通过，网关仍通过该端口访问上游，实际模型对话返回 HTTP 200。

## 涉及文件

- `index.js`：状态迁移、策略保存、策略 HTTP 接口和动态路由配置
- `model-routing.js`：自动发现 API、自动/手动策略判断和实时策略读取
- `client.js`：设置页策略模式和 API 策略选择界面
- `model-routing.test.mjs`：新增 API 与手动策略回归测试
- `README.md`：补充策略模式使用说明
