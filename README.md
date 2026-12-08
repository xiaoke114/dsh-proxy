# DSH 模型代理 · `@local/dsh-proxy`

DSH 的「设置 → 代理」插件。按每次实际调用的模型分流：例如 GPT、Claude、Gemini 交给 mihomo，DeepSeek、Qwen、GLM 直接连接。并发会话互不影响，切换模型后下一笔调用重新判断。网页访问、命令、其他非模型流量保留原有网络设置。

## 安装与使用

1. 下载源码到独立目录，在目录内执行 `npm install --omit=dev` 安装 YAML 解析依赖。然后在 DSH 的插件管理器用 `install_bundle` 安装本地目录（例如 `D:\code\dsh-proxy`）。已有本地链接时，安装依赖后重启 DSH 并硬刷新浏览器。
2. 打开「设置 → 代理」，从本机 Clash Verge 导入订阅，或输入一条可信的 Clash 格式订阅 URL。插件默认在 Windows 从 Clash Verge 拷一份 mihomo 到自己的数据目录；也可以用 `corePath` 指定现成的 Windows mihomo 可执行文件。插件不需要运行 Clash Verge，也不更改系统代理。
3. 启动内核，选择节点，打开「按模型分流」。规则模式仍由 mihomo 的订阅规则决定最终出口；要确保进入 mihomo 的模型流量使用节点，选「全局」并在 `GLOBAL` 组内选真实代理节点（不是 `DIRECT`）。「直连」模式不会通过节点。

导入时保留订阅的 DNS 解析设置，关闭订阅自带的 DNS 监听。之前版本已剥离的 DNS 设置需重新导入订阅才能恢复。若启动提示缺少 Geo 数据，可把提示中的文件放到插件运行数据目录后重试。

节点下拉框选择后立即保存，无需另点保存。规则模式下，各规则引用自己的组；全局模式单独使用 `GLOBAL` 选中的节点。节点卡片显示的是内核当前实际选择，重启内核后会恢复仍可用的已保存选项。

针对 DSH 桌面安装包中的 `llm/stream` 与宿主 Undici 实现（已核对运行时 `0.2.2-rc.1`），不是系统代理。其他宿主版本、独立后端、WebSocket、worker 和不经过宿主 Undici 的网络传输未验证。

## 快捷导入外部代理（Windows）

在「设置 → 代理 → 快捷导入」点击「识别本机代理 App」。选择检测到的端口并点「使用外部代理」，或手动输入 App 的 HTTP / Mixed 端口。保持 App 已运行，在「按模型分流」开启时，国外模型才会使用所选端口。若端口或 App 不可用，需要代理的请求会失败。切换到外部代理会停止内嵌内核，依赖内嵌端口的本机网关也需切换自己的上游代理；切回内嵌时按 `autoStart` 启动。

| 软件 | 自动识别范围 |
|---|---|
| Clash Verge Rev、Clash for Windows、Clash Nyanpasu | 识别常见目录中的顶层 `mixed-port` / `port` |
| v2rayN | 识别常见目录里的显式 HTTP/Mixed 入站；便携版或其他目录可手填 |
| sing-box、Xray | 识别常见目录中的 JSON HTTP/Mixed 入站；自定义目录和其他客户端可手填 |

只识别有限大小的已知配置文件，浏览器只收到软件名称和端口，不返回配置文件、订阅 URL、API 密钥、内核路径或原始日志。不扫描端口，不启动或停止外部 App，不修改它的配置，也不提供远程管理。没有 HTTP/Mixed 入站、仅有 SOCKS/TUN 或需要代理用户名密码的客户端不能用这个入口。App 的监听地址需能通过 IPv4 回环访问。

插件不创建额外 Web 监听。设置调用沿用 DSH 的本机接口，拒绝远程地址、非回环 Host 和跨站访问；内嵌模式的 mihomo 自带代理和控制器同样只绑定回环，控制器使用本地随机密钥。不要把 DSH 设置接口通过反向代理暴露到公网。

## API 策略模式

设置页的「策略选择」提供两种模式。自动模式沿用模型家族和 provider 判断规则。手动模式允许为每个已使用过的 API 选择自动、直连或代理。插件在 `llm/stream` 首次看到新 API 时会立即把它写入 `state.json`，默认策略为自动，因此新增 API 会自动出现在列表里并具备可执行策略。策略选择按 provider 保存，DSH 重启后仍然保留。

## 内置中继（不再需要外部网关）

有些模型服务对直连地区封锁，而 provider 的 `baseURL` 只能写本机地址。以前这需要一个额外的本机网关脚本常驻；现在这个职责内置在插件里：

- 插件在 `127.0.0.1:7867` 启动中继，**只**转发到一个上游（默认 `https://api.aizzz.xyz`）。启用「按模型分流」时，中继走当前配置的内嵌或外部代理。关闭分流后，中继直连上游。
- 启用内嵌代理时，provider 可直接填写 `http://127.0.0.1:7867/v1`，无需另开 Clash Verge 或外部网关。
- 随插件启停；设置页「内置中继」显示监听状态、上游与错误原因。
- 只接受本机回环连接，不按路径开放代理，不能当作通用 HTTP 代理使用。

配置项：

```yaml
relayEnabled: true
relayPort: 7867
relayUpstream: 'https://api.aizzz.xyz'
```

## 订阅格式兼容

插件把订阅统一归一化成 Clash 配置再交给内核，支持：

| 输入 | 处理 |
|---|---|
| Clash / mihomo YAML | 直接使用，保留 `proxy-providers`、DNS 等设置 |
| base64 包裹的 Clash YAML | 自动解码 |
| 只有 `proxies:` 的片段 | 自动补 `PROXY` 分组与 `MATCH` 兜底规则 |
| `ss://` `vmess://` `vless://` `trojan://` `hysteria2://` 分享链接列表 | 转成等价 Clash 节点并生成分组 |
| sing-box / v2ray JSON | 明确报错说明不支持，而不是抛内核解析错误 |

内核（`内核`）这边支持 Clash 系多种实现：官方 `mihomo`、`Clash.Meta`、Clash for Windows、Clash Verge 自带的 `verge-mihomo`，按常见安装目录自动发现，也可用 `corePath` 指定。检测到 `sing-box` / `v2ray` / `xray` 时会说明配置格式不兼容。

## 分流优先级

| 条件 | 处理 |
|---|---|
| `localhost`、`127.0.0.0/8`、`::1` | 始终直连，包括由它们提供的 GPT/Claude 等模型 |
| `modelRoutes` 的 `provider/model`，或仅 `model` | 按显式覆盖；带 provider 的优先 |
| 已知模型家族 | 国内直连，国外走 mihomo；支持如 `qwen/Qwen3`、`us:gpt-5.4` 的模型 ID |
| 未识别模型，但 provider 是 OpenAI、Anthropic、Google 等已知国外 provider | 走 mihomo |
| 其余未知 ID | 直连；别名可用 `modelRoutes` 显式声明 |

**本机网关**：若模型地址指向回环网关，DSH 到网关这段始终直连。使用插件内置中继时，上游连接按上述中继规则转发。使用独立网关时，上游连接由网关自己的网络设置决定。

**失败策略：** 分流启用时，如果代理不可用，原本该走代理的请求失败，不会自动直连。关闭分流后使用宿主原有网络策略。插件停用时卸载监听和 dispatcher；不修改代理环境变量。

## 配置

在 DSH patch 中覆盖 `dsh-proxy` 的相关 `config`，例如：

```yaml
autoStart: true
routingEnabled: true
mixedPort: 7891
controllerPort: 9091
defaultMode: rule
# corePath: 'D:\tools\mihomo.exe'
# dataDir: 'D:\dsh-data\proxy-center'
modelRoutes:
  'my-gateway/custom-foreign-alias': proxy
  'my-domestic-alias': direct
```

分流开关和 mihomo 模式一旦由设置页写入，会优先使用现有 `state.json`。内核端口仅在回环监听，控制端口随机密钥鉴权。运行数据默认位于 `%USERPROFILE%\.dsh\proxy-center\`；**不要提交或分享订阅、运行配置、状态、日志或内核文件**。源码不附带 mihomo、订阅或凭据。

## 开发和测试

使用 Node.js 22.19 或更新版本。先安装依赖，再运行测试。

```sh
npm install
npm test
```

测试通过本机模拟上游和 HTTP CONNECT 代理验证同域名的双流并发、回环豁免、非模型流量、关闭开关、卸载与代理故障。无需接触外网模型或订阅。

## 回退

在插件管理器禁用 `@local/dsh-proxy`，重启 DSH 后刷新网页。保留数据目录可在重新启用时恢复订阅和节点设置。
