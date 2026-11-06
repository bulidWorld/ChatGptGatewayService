# Anthropic API 兼容适配器

此适配器在独立端口上接收 Anthropic Messages API 请求，将其转换为网关现有的 OpenAI Responses API 请求，再将响应转换回 Anthropic 消息格式。它面向 Claude Code 和使用 Anthropic Messages API 的客户端；不是 Anthropic 官方服务，也不提供 Anthropic 模型或凭证。

## 端点和认证

- 默认地址：`http://<网关主机>:8788`
- 支持端点：`POST /v1/messages`
- 默认端口：`8788`，可通过 `ANTHROPIC_PORT` 修改；必须与 `GATEWAY_PORT` 不同。
- Docker Compose 默认发布 TCP 8788。
- 使用管理后台创建的**客户端密钥**认证。支持 `Authorization: Bearer <客户端密钥>` 和 `x-api-key: <客户端密钥>`。管理员密钥和 OpenAI OAuth 凭证不能用作客户端密钥。
- 请求最终由现有 `/v1/responses` 路径转发，因此使用相同的上游 OAuth、并发限制和请求审计。审计记录按 Responses 请求保存。

## 支持的请求内容

| Anthropic 字段或功能 | 适配行为 |
| --- | --- |
| `model`、`messages` | 必需。消息角色映射到 Responses 的 `user` / `assistant`。 |
| 文本消息块 | 用户消息转换为 `input_text`；历史助手消息转换为 Responses 要求的 `output_text`。 |
| `system` 字符串或文本块 | 文本拼接后作为 Responses `instructions`。 |
| 普通消息中的图片 | 支持 Anthropic `image` 块的 base64 source 和 URL source，转换为 Responses `input_image`。 |
| `max_tokens` | 映射为 `max_output_tokens`。省略或值无效时默认 `4096`。 |
| `tools` / `input_schema` | 转换为 Responses function tools；缺少描述时使用空字符串，缺少或无效 schema 时使用空 object schema。无有效名称的工具会被忽略。 |
| `tool_choice` | `auto` 映射为 `auto`，`any` 映射为 `required`，`none` 映射为 `none`，有效的指定工具映射为对应 function。无效或未知选择回退到 `auto`。 |
| `disable_parallel_tool_use` | 为 `true` 时映射为 `parallel_tool_calls: false`；其他情况使用上游默认值。 |
| 助手 `tool_use` | 转为 Responses `function_call`；上游函数调用转回 Anthropic `tool_use`。 |
| Claude Code `Read` 工具 | 对空 `pages` 参数进行省略处理；该参数若存在必须为非空页码范围。 |
| 用户 `tool_result` | 转为对应 `function_call_output`；后续消息可继续提交工具结果，形成标准工具往返。 |
| `thinking` | `enabled` / `adaptive` 的预算近似映射为 Responses reasoning effort：预算大于 8000 映射 `high`，大于 0 映射 `medium`，否则映射 `low`。也接受 `output_config.effort` 的 `low`、`medium`、`high`。 |
| `output_config.format` JSON Schema | 当格式为 `json_schema` 且提供 schema 时，映射为 Responses JSON Schema 输出格式，并启用 strict。 |
| `metadata` | 接受但忽略；不会传给上游 Responses API，避免上游不支持该参数时拒绝整个请求。 |
| `stream: true` | 返回 Anthropic SSE 事件；内容及工具参数会在上游响应完整结束后一次性输出。 |
| `stream: false` 或省略 | 返回 Anthropic 消息 JSON。内部仍以流式方式请求上游，但在适配器内收集完整响应。 |

工具结果中的文本会被保留。工具结果中的图片不会传给上游图片模型，而会替换为 `[image tool result omitted]`。空工具结果会使用 `[empty tool result]`。

## 忽略、降级或不支持的字段

适配器会忽略无法映射的可选字段或内容块，以尽量避免因 Claude Code 发送额外字段而直接拒绝请求。忽略字段可能导致相应功能或优化失效。

- `cache_control`：忽略，不启用 Anthropic 提示缓存。
- `top_k`、`stop_sequences`、`temperature`、`top_p`：忽略；不映射到 Responses 参数。
- `context_management`、`service_tier`、Anthropic beta 专属字段：忽略。
- 工具扩展元数据，如 `input_examples`、`defer_loading`：不传给上游。
- `tool_choice` 中无法映射的扩展选项：忽略；未知选择按 `auto` 处理。
- 消息中的 `thinking`、`redacted_thinking`、引用、音频、视频、文档等非文本/图片/工具块：当前不转换。未识别块会被跳过；若整条输入没有可用内容，则以一个空格文本作为兜底输入。
- 工具结果图片：用占位文本替代，工具结果的 `is_error` 标记不映射。
- 上游输出只提取文本和 function call。上游拒绝内容、图片、reasoning 内容块等不会转换成 Anthropic 对应内容块。
- SSE 按上游事件实时转发文本和工具参数，并生成 Anthropic `message_start`、内容块、`message_delta`、`message_stop` 事件。非终态或失败的上游流会返回 Anthropic `error` 事件。
- 不支持 Anthropic 专用模型能力、官方 Anthropic API 的完整行为、批处理、Files、WebSocket 或其他 Anthropic API 端点。

未知的可选字段通常不会单独导致适配器报错，但这不保证整个请求一定成功。无效的必需字段会返回请求错误；认证失败会返回 401；上游不支持所选模型、reasoning effort、工具或 JSON Schema 时，仍可能返回上游错误。客户端应对 HTTP 错误响应进行处理。

## 客户端接入

### Claude Code

先在管理后台创建客户端密钥。在 Claude Code 实际运行的主机、容器、WSL 或 Remote SSH 环境配置变量；将 IP、密钥和模型名替换为实际值：

```bash
export ANTHROPIC_BASE_URL=http://192.168.100.133:8788
export ANTHROPIC_AUTH_TOKEN='gw_EEpBV421ENsCyMog3yud0IUg1hTqPnL5wCC80-aIBMk'
export ANTHROPIC_MODEL='gpt-6-luna'
claude
```

客户端运行环境须能访问网关的 8788/TCP 端口。若设置了自定义 `ANTHROPIC_PORT`，URL 使用自定义端口。HTTP 适用于可信局域网；公网使用时应通过 HTTPS 反向代理保护连接。

### Anthropic SDK（TypeScript）

将客户端指向兼容端点，并提供网关客户端密钥：

```ts
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_AUTH_TOKEN,
  baseURL: 'http://192.168.100.133:8788',
});

const result = await client.messages.create({
  model: process.env.ANTHROPIC_MODEL ?? '上游支持的模型名',
  max_tokens: 512,
  messages: [{ role: 'user', content: '你好' }],
});

console.log(result.content);
```

如果所用 SDK 版本只支持 `ANTHROPIC_API_KEY` 环境变量，也可把网关客户端密钥设为该变量；密钥仍是网关客户端密钥，而不是 Anthropic 官方 API key。

### curl

```bash
curl --fail-with-body http://192.168.100.133:8788/v1/messages \
  -H "x-api-key: $ANTHROPIC_AUTH_TOKEN" \
  -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{
    "model": "上游支持的模型名",
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

`anthropic-version` 请求头可以随客户端发送；适配器目前不根据该值切换协议版本。

## 配置参考

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `ANTHROPIC_PORT` | `8788` | Anthropic 兼容监听端口，须不同于 `GATEWAY_PORT`。 |
| `GATEWAY_HOST` | `127.0.0.1` | 两个网关监听器使用的绑定地址。Docker Compose 中设置为 `0.0.0.0`。 |
| `GATEWAY_PORT` | `8787` | Responses API 和管理 API 监听端口。 |

