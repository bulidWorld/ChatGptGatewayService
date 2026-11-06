# 授权与认证流程

这里有两段独立的信任关系：客户端用网关密钥向网关证明身份，网关用 OAuth 凭证向 OpenAI 请求模型。模型调用不要求每个客户端重复登录 OpenAI。

```mermaid
sequenceDiagram
    actor Owner as 你
    participant Admin as 网关管理后台
    participant Browser as 浏览器
    participant Gateway as 网关
    participant OpenAI
    participant Client as VS Code Codex / CLI

    participant Local as 本机授权工具
    Owner->>Local: 执行 remote_auth.sh
    Local->>Gateway: SSH 读取服务器主机标识与已注册 client ID
    Local->>Local: 监听 127.0.0.1 空闲端口，生成 state、nonce、PKCE
    Owner->>Browser: 打开本机登录页，点击 Continue with ChatGPT
    Browser->>OpenAI: 登录并同意 ChatGPT 套餐使用权限
    OpenAI-->>Browser: 重定向至本机回调，携带 code、state、client_id
    Browser->>Local: 回调
    Local->>Local: 校验 state、有效期、已注册 client_id
    Local->>OpenAI: 授权码 + PKCE verifier 换取令牌
    OpenAI-->>Local: access token、refresh token、ID token、scope
    Local->>Local: 校验签名、issuer、audience、expiry、nonce、身份、scope
    Local->>Gateway: 通过 SSH 传输权限为 0600 的凭证文件
    Gateway->>Gateway: 停止网关、导入加密凭证、保留服务器主机标识、重启
    Gateway-->>Local: 导入完成
    Local->>Local: 删除中转文件，不执行令牌刷新
    Owner->>Admin: 使用管理员密钥登录并刷新状态

    Owner->>Admin: 为每个客户端创建独立密钥
    Admin->>Gateway: 创建客户端
    Gateway-->>Admin: 返回网关密钥（仅显示一次）
    Owner->>Client: 配置网关地址、模型及网关密钥

    Client->>Gateway: 请求模型，携带网关密钥
    Gateway->>Gateway: 校验密钥哈希、撤销状态，创建审计记录
    opt access token 即将过期
        Gateway->>OpenAI: refresh token 换取新令牌（同会话串行）
        OpenAI-->>Gateway: 新的 access token / refresh token
        Gateway->>Gateway: 加密保存替换后的令牌
    end
    Gateway->>OpenAI: 请求模型，携带网关持有的 access token
    loop 每个响应数据块
        OpenAI-->>Gateway: SSE 数据块
        Gateway->>Gateway: 保存原始字节，解析可用事件
        Gateway-->>Client: 立即转发数据块
    end
    Gateway->>Gateway: 保存终态、usage、耗时
    Note over Gateway: 收到 response.completed 才标记真实推理已验证
```

## 三种凭证

| 凭证 | 持有方 | 用途 | 生命周期 |
| --- | --- | --- | --- |
| 管理员密钥 | 你；后台页面内存 | 管理授权、密钥和日志 | 在服务端配置中轮换，重启后生效 |
| 客户端网关密钥 | 每个 VS Code / CLI 客户端 | 请求网关模型端点 | 手动撤销；数据库仅存哈希 |
| OAuth access/refresh token | 网关 | 请求 OpenAI 与续期 | 自动刷新；失效时你重新授权 |

- 管理员密钥不能直接作为模型客户端密钥使用。
- 客户端不接收 OpenAI 的 access/refresh token。
- 客户端密钥被撤销后，下一次请求会被拒绝；已经开始的请求不因单个密钥撤销而中止。
- 断开 ChatGPT 授权会取消活动模型请求、尝试撤销远端会话并清除本地令牌。若远端撤销没有确认，后台会明确提示。
- refresh token 失效后，网关返回需要重新授权；重新授权后，各客户端仍可使用原来的有效网关密钥。
- 当前版本只保存一个账号注册。所有客户端共享该账号的额度和限流。

## 本机授权与服务器独占刷新

```mermaid
flowchart LR
    Browser[本机浏览器] -->|登录授权| OpenAI[OpenAI]
    OpenAI -->|重定向| Local[本机 127.0.0.1 临时回调监听器]
    Local -->|校验并换取凭证| OpenAI
    Local -->|SSH 安全传输凭证| Gateway[服务器网关]
    Gateway -->|令牌刷新及模型调用| OpenAI
    Client[Codex 客户端] -->|局域网直连 /v1| Gateway
```

在运行浏览器的电脑上执行 `./remote_auth.sh`，无需 SSH 隧道或手动更改回调 IP。服务器保留自己的主机标识；本机第一次注册使用自己的稳定标识，后续为服务器重新授权使用服务器标识及其已签发 client ID。

凭证在本机完成密码学验证后通过 SSH 传输，导入时网关短暂停止，避免重复刷新。服务器导入后加密保存凭证，本机不运行刷新任务。重复传输同一个导入文件不会覆盖已经轮换的令牌。局域网 HTTP 不接受凭证导入。

离线包支持无外网安装及启动；本机授权需要本机访问 OpenAI，服务器令牌刷新和模型推理仍需服务器访问 OpenAI。

此流程依据 [OpenAI 官方自托管 VM 指南](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)。真实账号授权及模型调用仍需要用户在浏览器完成授权后进行验证。
