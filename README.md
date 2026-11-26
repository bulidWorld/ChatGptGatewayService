# Codex 个人网关

TypeScript + Fastify 网关，Next.js 管理后台，SQLite 请求审计。面向同一用户的多个 Codex 客户端：客户端持有独立网关密钥，OpenAI OAuth 凭证保存在网关。

管理控制台按「概览看板、请求记录、账号额度、ChatGPT 授权、客户端密钥」分区。看板展示累计模型请求、完成率、Token 用量、运行状态和最近 30 条请求的模型分布。请求页支持客户端与状态组合筛选；点击「输入 / 输出」在右侧打开详情，可切换可读内容、原始 JSON / SSE 报文和元数据，按 Esc 关闭。手机端使用请求卡片，详情内容上下排列。响应预览上限为 1 MiB，完整分片仍可通过管理 API 分页读取。


**当前状态：已实现本地可运行版本；模拟上游验证与真实 Plus 接入是两件事。尚未使用真实账号完成 OAuth、Plus 推理和 VS Code 插件联调。** 后台分别显示授权状态与首次成功推理时间，不将登录成功当作模型权限验证。

授权步骤和三类凭证见 [授权与认证流程图](docs/auth-flow.md)。

## 功能

- `POST /v1/responses`：HTTP/SSE 原样转发、背压、客户端取消、总超时、并发限制。
- `POST /v1/chat/completions`：OpenAI Chat Completions 兼容入口，转换为 ChatGPT Plus Responses 请求；支持流式/非流式文本、工具调用、图片输入和 JSON 输出格式。客户端 Base URL 可继续配置为网关地址并以 `/v1` 结尾。
- `GET /v1/models`：使用同一上游授权获取模型列表，保留上游格式。
- `POST http://127.0.0.1:8788/v1/messages`：Claude Code 可使用的 Anthropic Messages API 兼容入口。
- 每客户端独立密钥，数据库仅保存 SHA-256 哈希；可撤销密钥以禁止后续请求。
- OAuth 动态注册、PKCE、state、OIDC nonce/签名/issuer/audience/expiry 校验；单账号授权、自动刷新、串行刷新防止旋转令牌竞争。
- OAuth 凭证使用 AES-256-GCM 加密保存在 SQLite，浏览器不接触 access/refresh token。
- 保存授权客户端的模型/模型列表请求正文、原始响应分块、HTTP 状态、耗时、请求 ID 和可用的 session_id。未知端点/参数错误也会记录。
- 输入、输出、总量、缓存、推理 Token 从上游 usage 提取。没有 usage 时保存 NULL，不估算成 0；缓存和推理量不再次加到总量中。
- Next.js 中文后台：授权、客户端创建/撤销、统计、按客户端分页查请求、查看原始请求/响应。

## 本地启动（Node.js 24+）

在仓库根目录：

```bash
npm ci
npm run setup
npm run dev:gateway
```

另开一个终端，在仓库根目录：

```bash
npm run dev:admin
```

网关默认 `http://127.0.0.1:8787`，Anthropic 兼容端口默认 `8788`，后台默认 `http://127.0.0.1:3000`。

`npm run setup` 仅在 `.env` 不存在时生成管理员密钥和加密密钥，文件权限为 0600。用本机编辑器查看 `.env` 的 `GATEWAY_ADMIN_KEY`，输入后台登录页。不要把密钥粘贴到聊天、提交到 Git 或写到日志。浏览器只在当前页面内存保存管理员密钥，刷新后需重新输入。

数据库默认放在仓库 `data/` 中（`dev:gateway` 从 `apps/gateway` 启动）。生产启动建议显式设置 `GATEWAY_DATA_DIR`。网关是**单进程实例**；不要对同一个数据库运行多个进程，令牌刷新锁与并发限制是进程内的。

## Docker Compose

```bash
npm run setup
docker compose up -d --build
```

Compose 默认将 3000、8787、8788 绑定到 `0.0.0.0`，可通过服务器局域网 IP 访问；在 `.env` 中设置 `BIND_ADDRESS` 可限制监听网卡。SQLite 保存在 `gateway-data` 卷。容器由非 root 用户运行，管理后台不接收网关加密密钥或上游凭证。Docker 镜像构建包含两个工作区，当前优先保证可复现而非最小镜像体积。

如需公网访问，应在前面配置自己的 HTTPS 反向代理，并给后台设置 `ADMIN_PUBLIC_ORIGIN=https://你的后台域名`（不带末尾斜杠）；SSE 路由关闭缓冲，代理读超时大于 `UPSTREAM_TIMEOUT_MS`。不要把 OAuth 回调替换成公网 HTTPS 地址，此处实现的是官方 loopback OAuth 流程。

## 本机 ChatGPT 授权与服务器凭证导入

采用 [OpenAI 官方自托管 VM 流程](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)：在运行浏览器的电脑上完成 OAuth，再通过 SSH 传输本工具生成的凭证，由服务器负责后续刷新。无需 SSH 隧道，也无需手动修改回调地址。

先部署包含本机授权工具和服务器导入器的新版本：

```bash
./remote_deploy.sh 1.2.0
```

然后在**运行浏览器的电脑**上进入项目目录（Node.js 24+、Bash、SSH/SCP，密码登录还需要 sshpass）：

```bash
npm ci
./remote_auth.sh
```

脚本默认连接 `zhiwenxia@192.168.100.133:22`，使用与部署脚本相同的 `REMOTE_HOST`、`REMOTE_USER`、`REMOTE_PORT`、`REMOTE_PASSWORD`、`SUDO_PASSWORD` 和 `SERVICE_NAME` 设置。Windows 可在具备 Node.js 和 SSH 的 WSL 中运行；浏览器必须能够访问该运行环境的回环端口。`NO_BROWSER=1 ./remote_auth.sh` 仅打印本机登录页地址，不自动打开浏览器。

执行过程：

1. 通过 SSH 读取服务器已持久化的主机标识及注册信息；服务器需已部署并运行。
2. 本机在 `127.0.0.1` 的空闲端口启动临时登录页和回调监听器。
3. 在本机页面点击 **Continue with ChatGPT**，登录并同意权限。授权有效期为 10 分钟。
4. 本机校验 state、PKCE、ID token 签名、issuer、audience、nonce、身份和权限，生成权限为 `0600` 的凭证文件。
5. 通过 SSH/SCP 发送凭证，短暂停止服务器网关，导入并用服务器密钥加密保存，然后重启服务。此期间模型连接可能中断。
6. 成功后删除本机与远端中转文件。本机临时数据库始终清理；本机不会刷新该会话。
7. 打开 `http://192.168.100.133:3000` 刷新授权状态，创建客户端密钥，再验证 `/v1/models` 和真实模型请求。

默认中转文件为 `~/.config/chatgpt-gateway/pending.credentials.json`，可用 `AUTH_FILE` 修改。传输或导入失败时保留本机文件，可重试：

```bash
./remote_auth.sh "$HOME/.config/chatgpt-gateway/pending.credentials.json"
```

同一份文件重复导入不会将服务器已经轮换的刷新令牌还原。若服务器已断开该授权，重试旧文件不会重新连接，应重新运行完整本机登录流程。不要分享中转文件，或将其作为普通配置提交到仓库。脚本不导入 Codex 的 `auth.json` 或浏览器 Cookie。

初次注册使用本机工具的稳定主机标识；导入不会覆盖服务器自己的 `ext_agent_host_id`。后续重新授权从服务器读取已签发的 client ID 和服务器主机标识，在本机完成浏览器交互。当前服务只管理一个账号注册；导入不同账号或不同 client ID 会被拒绝。管理员“断开授权”保留注册信息，以便同一账号重新登录。

服务器导入器只通过 SSH 后的本地进程接收凭证，未提供浏览器上传或 HTTP 导入接口。ID token 签名验证在本机 OAuth 阶段执行；服务器导入时信任经过身份验证的 SSH 通道，并核对文件格式、令牌身份元数据、权限、目标主机及既有注册。导入失败时凭证事务回滚，脚本尝试恢复网关；重新部署与导入共用互斥锁。

底层本机登录命令为 `npm run oauth:login -- --context CONTEXT.json --output TRANSFER.credentials.json`，通常无需手动调用；`remote_auth.sh` 自动准备上下文、传输和导入。`OAUTH_REDIRECT_URI` 不控制这个临时监听器，它固定使用 `http://127.0.0.1:<空闲端口>/auth/callback`，同一次授权与换取令牌使用完全一致的地址。

### 局域网访问

后台为 `http://192.168.100.133:3000`，Codex 为 `http://192.168.100.133:8787/v1`，日常连接无需 SSH。服务器防火墙需允许客户端访问 TCP 3000 和 8787。HTTP 直连适用于可信局域网；需要加密传输时可配置 HTTPS 反向代理。

服务器不再提供 `/admin/oauth/start` 或 `/auth/callback`。本机授权、导入与服务器刷新已有模拟测试；真实账号授权和模型调用仍需你完成登录后验证。授权成功不代表模型调用已成功，后台仅在收到 `response.completed` 后标记真实推理已验证。

## 接入 VS Code Codex / CLI

将 [examples/codex.config.toml](examples/codex.config.toml) 的内容合并到运行 Codex 的用户级 `~/.codex/config.toml`。不要覆盖已有配置，也不要放到项目级配置里。替换模型占位符，保留 HTTP/SSE 设置。

通过操作系统环境配置或安全的密钥注入机制，让 **VS Code 扩展运行进程**可读取 `CODEX_GATEWAY_API_KEY`。该值使用后台创建的客户端密钥，不是管理员密钥或 OAuth token。

例如 Linux/macOS 可在专用终端中输入密钥并启动 VS Code：

```bash
read -r -s -p 'Gateway key: ' CODEX_GATEWAY_API_KEY
export CODEX_GATEWAY_API_KEY
code .
```

如果 VS Code 已运行，先退出原有进程再启动，否则可能复用不包含该变量的旧进程。Remote SSH、WSL、Dev Container 必须在**实际运行扩展的环境**中配置密钥和用户级 config；该环境必须能访问服务器的局域网 IP。

初次验证可使用下面的请求（环境变量已设置）：

```bash
curl --fail-with-body http://192.168.100.133:8787/v1/models \
  -H "Authorization: Bearer $CODEX_GATEWAY_API_KEY"
```

获取可用模型后，在本地设置 `GATEWAY_MODEL`，执行：

```bash
node scripts/probe.mjs
```

该脚本会发起一次真实、简短的模型请求，消耗账号额度；不会自动执行。网关不会修改你现有的 Codex 配置。

## 接入 Claude Code

在后台创建客户端密钥后，在运行 Claude Code 的同一环境设置以下变量。把地址替换为网关服务器地址，把模型替换为上游支持的模型名：

```bash
export ANTHROPIC_BASE_URL=http://192.168.100.133:8788
export ANTHROPIC_AUTH_TOKEN='后台创建的客户端密钥'
export ANTHROPIC_MODEL='上游支持的模型名'
claude
```

8788 端口提供 `POST /v1/messages`，沿用客户端密钥认证并转换为网关的 Responses 请求。详细字段支持、降级规则和 SDK 示例见 [Athropic_Adapter.md](Athropic_Adapter.md)。支持文本、system 文本、图片输入，以及标准工具声明、工具选择、`tool_use` / `tool_result` 往返、JSON Schema 输出格式、思考预算到 reasoning effort 的近似映射和禁止并行工具调用。缺少 `max_tokens` 时默认 4096；无法映射的缓存控制、`top_k`、停止序列等可选字段会忽略，以便请求继续。流式请求会实时转发上游文本和工具参数事件；工具结果中的图片以占位文本传递。若上游模型不支持所选模型名、reasoning effort 或输出格式，仍可能返回上游错误。Docker Compose 会发布 8788；可用 `ANTHROPIC_PORT` 更改端口，且必须与 `GATEWAY_PORT` 不同。

## 协议与数据边界

- 网关支持 `/v1/models`、`/v1/responses` 和 `/v1/chat/completions`。其他 `/v1/*` GET/POST 返回 501；不支持 WebSocket、Files 上传及其他服务代理。Chat Completions 适配会忽略 Responses 不支持或 Plus 路线不使用的采样参数（如 temperature、top_p、惩罚项）；`n` 只支持 1。Anthropic 兼容入口另见“接入 Claude Code”。
- 原生 `/v1/responses` Plus 路线在客户端省略时默认补充 `stream:true`、`store:false`；显式传入其他值仍会报错。兼容 OpenAI 的字符串 `input` 简写；由于 Plus 上游不接受 `system` 消息，网关会将其等价规范化为 `developer` 消息。不接受 `previous_response_id`。公开 Responses API 的 `temperature`、`top_p` 会被兼容接收但不传给不支持它们的 Plus 上游。`reasoning.effort` 和 `reasoning.summary`（`auto`、`concise`、`detailed`）会保留并转发给上游；是否返回非空摘要取决于上游模型。Chat Completions 入口接受 `stream:true` 或 `false`，并在网关内转换为原生 Responses 流；Chat Completions 的采样参数（如 `temperature`、`top_p`、惩罚项）也不会传给上游。`store:false` 仅控制上游存储，**网关仍按你的要求保存审计正文**。
- 除上述明确记录的兼容转换外，不静默删除或改写请求参数/工具定义。官方预览不支持的字段或工具由上游返回错误，记录在请求详情中。某些 Codex 版本的 tool_search、远端压缩等功能可能需要后续适配。
- 原样转发上游状态码、响应正文、Retry-After 与请求 ID。不自动重试推理请求，避免重复执行与重复消耗。
- 只发送网关持有的上游凭证，不转发客户端的 Authorization、Cookie 和管理员密钥。日志不记录请求头或 OAuth 回调 URL。
- 请求正文上限 16 MiB；响应按 64 KiB 上限分块落库。单个超大 SSE 事件超过解析上限时仍保留并转发原始响应，但可能无法提取其 usage；没有完整终止事件则标记 incomplete。
- 后台响应预览约 1 MiB，超出部分仍在 SQLite 中，可通过 chunks API 分页读取。chunks 返回 base64 字节，跨页解码应使用流式 UTF-8 解码器。
- 不记录未经鉴权的正文、HTTP 解析器拒绝的超大正文、管理接口、客户端本地执行的工具活动或未经过网关的流量。
- 请求和响应正文以明文保存在权限受限的 SQLite 中，可能含源码或提示词中的敏感信息；仅 OAuth 凭证加密。当前不自动清理记录，需监控磁盘并按自己的保留策略归档。备份应同时包含数据库和独立保管的加密密钥；不要在运行中只复制 WAL 模式的主文件。
- 全部客户端共享同一账号的使用限制，网关不增加套餐额度。

## 自动查询 5h / 7d 账号额度

默认开启：每个通过校验并进入上游处理的 `POST /v1/responses` 在成功、失败或取消后，触发一次独立的账号额度查询。触发单位是 HTTP 模型请求，不是流式 SSE 数据块；一次用户对话可能包含多次工具循环和模型请求，因此可能产生多条快照。未经授权、参数校验失败、网关自身并发拒绝以及 `/v1/models` 不触发。

- 查询在模型响应结束后异步执行，不等待查询才向客户端返回结果，也不会递归触发自己。
- 每个请求保存唯一查询任务，SQLite 排队、单进程串行消费；不合并相邻消息。进程重启后恢复尚未开始的任务，已经开始但未完成的任务标记为失败，避免自动重复查询。
- 默认查询超时 15 秒，失败不自动重试。旧的后端直连方式遇到 429 时遵守 `Retry-After`，后续任务留在队列中；未提供有效等待时间时等待 60 秒。断开授权会取消当前及待执行查询。
- 保存查询时间、关联请求 ID、状态、错误码以及各额度桶的窗口时长、已用百分比、剩余百分比和重置 Unix 时间。不保存上游凭证或错误页面。
- 用量是**整个账号的快照**，可能包含没有经过网关的用量；不能把多个百分比相加，也不能把两次快照的差额当成某一条请求的准确消耗。重置时间以服务端返回值为准，后台按浏览器时区显示。
- 后台仅将 18000 秒的窗口标为 5h、604800 秒的窗口标为 7d，其他窗口单独展示。缺失值显示“—”，真实的 0 保留为 0。
- 后台展示最近 20 条查询记录，完整历史通过分页 API 获取。最近查询失败时会保留上次成功快照，并标明失败原因和采样时间；旧数据不冒充实时数据。刷新后台只读取已保存的快照，不额外请求 OpenAI。

配置 `.env` 后重启网关（Compose 已透传这些变量）：

```dotenv
QUOTA_HOOK_ENABLED=true
QUOTA_TIMEOUT_MS=15000
QUOTA_SOURCE=app_server
```

默认使用容器内 Codex App Server 的 `account/rateLimits/read` 查询真实账号额度。Codex 登录状态保存在 `/var/service/<服务名>/share/codex-home`，与网关模型转发使用的 SIWC 凭证分开；部署或容器重启不会清除登录。首次启用时须按 [服务器 Codex 额度查询](docs/server-codex-quota.md) 在网关容器内完成一次 ChatGPT 登录。`QUOTA_SOURCE=backend` 可切回旧的直接查询路径，但该路径可能返回 `quota_http_401`。当前没有用 API Token 数换算套餐百分比的后备逻辑。

安装、登录和手动验证方式见 [服务器 Codex 额度查询](docs/server-codex-quota.md)。

参考：[官方 App Server 额度字段](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)、[官方 Codex 查询实现](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/rate_limit_resets.rs)、[官方窗口映射](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client.rs)、[SIWC token audience](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)。

## 管理 API

所有 `/admin/*` 路由要求 `Authorization: Bearer <GATEWAY_ADMIN_KEY>`；无跨域访问授权。Next.js `/api/control/*` 仅代理到固定网关地址，仍由网关验证管理员密钥。

| 方法和路径 | 用途 |
| --- | --- |
| GET `/health` | 进程存活，不表示上游可用 |
| GET `/admin/status` | 授权、真实推理验证及并发状态 |
| POST `/admin/oauth/start` | 生成一次性授权流程 |
| POST `/admin/oauth/disconnect` | 中止活动请求并撤销/清除凭证 |
| GET/POST `/admin/clients` | 列表/创建客户端，POST 正文 `{"name":"VS Code"}` |
| DELETE `/admin/clients/:id` | 禁止密钥发起后续请求 |
| GET `/admin/quota` | 最近查询结果、最近成功快照、队列长度及限流恢复时间 |
| GET `/admin/quota/history?limit=30&offset=0` | 当前账号注册的额度查询历史（limit 最大 100） |
| GET `/admin/stats` | 模型推理请求累计统计，未知 usage 单独计数 |
| GET `/admin/requests?limit=30&offset=0&client=...&status=...` | 元数据分页 |
| GET `/admin/requests/:id` | 元数据、请求正文和原始 usage |
| GET `/admin/requests/:id/chunks?after=-1` | 原始响应字节分页，next 为下一游标或 null |

## 验证

```bash
npm run typecheck
npm test
npm run build
node scripts/smoke.mjs
```

测试使用临时 SQLite 与模拟上游，不调用 OpenAI。传输集成测试需要允许本机监听临时回环端口。覆盖 SSE 字节分片、中文、usage 空值、凭证隔离、撤销、OAuth state/nonce/权限、刷新竞争、真实 HTTP 首块时序、断开取消、超时和并发限制。

## 参考文档

- [OpenAI 注册与登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [OpenAI 会话与刷新](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
- [Plus 接入预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Codex 网关配置](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway)
- [Fastify Reply](https://fastify.dev/docs/latest/Reference/Reply/)
- [Next.js Route Handlers](https://nextjs.org/docs/app/getting-started/route-handlers)

## 离线打包与局域网部署

```bash
# 在具备 Docker 和构建依赖下载条件的本机执行
./package.sh 1.2.0

# 自动本机构建打包，再通过 SSH/SCP 上传并在远端导入、启动
./remote_deploy.sh 1.2.0

# ARM64 远端：本机需具有相应平台构建能力
PLATFORM=linux/arm64 ./remote_deploy.sh 1.2.0
```

默认部署到 `zhiwenxia@192.168.100.133:22` 的 `/opt/chatgpt-gateway`，SSH 和 sudo 默认密码按当前部署环境设为 `123456`。可通过 `REMOTE_HOST`、`REMOTE_USER`、`REMOTE_PORT`、`REMOTE_PASSWORD`、`SUDO_PASSWORD` 覆盖；`REMOTE_PASSWORD=''` 使用 SSH 密钥/agent，`SUDO_PASSWORD=''` 使用免密 sudo。SSH 仅用于部署文件和执行安装，日常访问无需 SSH 隧道。首次连接接受新的 SSH 主机密钥，已有主机密钥变更时拒绝连接。

本机需要 Docker、Bash、tar、sha256sum、SSH/SCP，密码登录还需要 `sshpass`。构建时需要获取 Node 基础镜像及 npm 依赖，或已有完整构建缓存。`PLATFORM` 默认 `linux/amd64`，支持 `linux/arm64`，必须与远端 Docker 的架构一致；脚本在启动前校验架构。

远端需要**预装并启动 Docker，以及支持 `--wait`、`--pull never` 的 Compose v2**，同时具备 Bash、tar、sha256sum、openssl、flock。脚本不负责离线安装 Docker 本身。部署使用 `docker image load`，然后执行 `docker compose up --no-build --pull never`；不在远端运行 npm、构建镜像或拉取基础镜像。

**离线安装与离线推理不同：**目标环境没有外网也可导入镜像、启动服务和访问后台，但 ChatGPT 授权、令牌刷新和模型请求仍需要服务器访问 OpenAI。完全无外网时无法进行真实模型推理。

`SERVICE_NAME` 可修改服务名及 `/opt/{service-name}` 目录，默认 `chatgpt-gateway`。打包产物默认保存到 `dist/packages/`，可用 `OUTPUT_DIR` 修改。文件名示例：`chatgpt-gateway-1.2.0-20261102T080000Z.tar.gz`，时间为 UTC；旁边包含 `.sha256` 校验文件。包内包括：

- `images.tar`：两个服务的完整 Docker 镜像，包含操作系统层、Node 运行时、npm 依赖和编译后的服务。
- `compose.yaml` 和 `compose.release.yaml`：运行配置、带版本号及时间戳的镜像标签，以及禁止拉取镜像的策略。
- `RELEASE`、`PLATFORM`：版本、时间和目标架构信息。
- `.env.example`、`README.md`：配置示例及说明。

包不包含开发机的 `.env`、数据库或凭证。远端目录结构：

- `releases/<服务名>-<版本>-<时间戳>/`：保留每次发布包内容。
- `current`：指向最近一次启动成功的版本。
- `.env`：首次部署自动生成的管理员密钥及加密密钥，后续部署保留，权限为 0600。可以设置 `BIND_ADDRESS=192.168.100.133` 限制到指定局域网接口，默认 `0.0.0.0`。

SQLite 保存在 Compose 项目对应的持久化 Docker 卷中。部署校验包、检查架构、导入镜像，再等待服务启动成功；失败时尝试用上一版本本地镜像恢复容器，恢复时也不构建、不拉取。首次部署没有可恢复的版本，失败后需检查日志。恢复容器不回滚数据库；历史发布目录和镜像不会自动清理。同一服务名的并发部署会被拒绝。

部署成功后打开 `http://192.168.100.133:3000`。管理员密钥可在远端用 `sudo cat /opt/chatgpt-gateway/.env` 查看。Codex 配置合并到用户级 `~/.codex/config.toml`（也见 `examples/codex.config.toml`）：

```toml
model = "替换为 /v1/models 返回的模型 ID"
model_provider = "personal_gateway"

[model_providers.personal_gateway]
name = "Personal Codex Gateway"
base_url = "http://192.168.100.133:8787/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
env_key = "CODEX_GATEWAY_API_KEY"
```

`CODEX_GATEWAY_API_KEY` 使用后台创建的客户端密钥，并确保启动 Codex 的进程能读取该环境变量。

查看状态或日志：

```bash
cd /opt/chatgpt-gateway/current
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml ps
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml logs --tail=100
```


sudo -iu codex-quota

### 服务日志

网关将日志分为三个 JSON Lines 文件：`business.log`（启动、关闭、模型请求结果和配额查询等业务事件）、`error.log`（错误及原始堆栈，包含 Error cause 堆栈，同时输出到控制台 stderr）、`http.log`（HTTP 请求 ID、方法、路径、状态码、耗时、来源地址和连接中断标记）。HTTP 日志不包含请求头、请求体或 URL 查询参数。8787 和 8788 两个监听端口都记录 HTTP 请求，内部转发也各自记录。

默认目录为 `/var/service/${SERVICE_NAME}/log`，`SERVICE_NAME` 默认为 `chatgpt-gateway`。Docker Compose 已将容器内 `/app/log` 挂载到宿主机该目录。直接运行 Node.js 时可以通过 `GATEWAY_LOG_DIR` 覆盖目录，运行用户需要有目录写权限。

日志按 UTC 日期切换或单文件达到 20 MiB 时滚动（单条日志不会拆分），历史文件命名为 `<类型>.log.<最后写入时间戳>.<唯一ID>`。历史文件保留 7 天，启动时和每小时自动清理；无新请求时也会轮转旧文件。原来的 `codex-quota.jsonl` 不再写入，新配额诊断进入业务或错误日志，旧文件可按需自行归档。
