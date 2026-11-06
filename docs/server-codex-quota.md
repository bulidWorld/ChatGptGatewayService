# 在网关容器中登录 Codex 并查询额度

网关在 Docker 容器内运行。宿主机已安装的 Codex CLI 无法直接供容器调用，因此网关镜像也安装了 Codex CLI，并将登录状态保存在独立的宿主机目录 `/var/service/chatgpt-gateway/share/codex-home`，挂载为容器的 `/home/node/.codex`。默认额度来源是官方 App Server 的 `account/rateLimits/read`。网关的 SIWC 模型转发授权仍独立保存。

## 登录

部署包含此功能的新版本后，在服务器执行：

```bash
cd /opt/chatgpt-gateway/current
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml exec gateway codex --version
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml exec gateway codex login --device-auth
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml exec gateway codex login status
```

按设备码登录提示，在浏览器中打开链接并输入一次性代码。请使用与网关模型授权相同的 ChatGPT 账号。若设备码登录不可用，按[官方认证文档](https://learn.chatgpt.com/docs/auth)启用该方式，或使用文档中的浏览器登录及凭证复制方案。容器登录目录必须允许容器 UID/GID `1000:1000` 访问；不要将登录文件加入镜像或发布包。

### `Error sending request` 或设备码申请失败

例如 `error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)` 表示 CLI 没有成功完成设备码请求；`codex login status` 随后显示 `Not logged in` 是因为登录没有完成。先在**同一个 gateway 容器**中分别检查 HTTPS 连通性和设备码端点：

在宿主机确认容器能解析并访问认证域名：

```bash
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml exec gateway node -e "fetch('https://auth.openai.com').then(r => console.log('HTTP', r.status)).catch(e => { console.error(e.cause || e); process.exit(1) })"
```

根路径返回 HTTP `403` 可能只是站点对浏览器首页请求的正常拒绝，不能据此判断设备码接口是否可用。要验证设备码接口，可在容器内发送与 CLI 相同的 POST（响应含短期设备码信息，不要公开或粘贴响应正文）：

```bash
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml exec gateway node -e '
const https = require("node:https");
const body = JSON.stringify({client_id:"app_EMoamEEZ73f0CkXaXp7hrann"});
const req = https.request("https://auth.openai.com/api/accounts/deviceauth/usercode", {
  method:"POST", headers:{"Content-Type":"application/json","Content-Length":Buffer.byteLength(body)}, timeout:15000
}, res => { console.log("HTTP:", res.statusCode); res.resume(); });
req.on("timeout", () => req.destroy(new Error("timeout")));
req.on("error", e => { console.error(e.code, e.message); process.exitCode=1; });
req.end(body);
'
```

如果该 POST 成功（HTTP `200`），但 `codex login --device-auth` 仍报 `error sending request`，说明一般 HTTPS 连通性和端点访问已验证，问题更可能是 CLI 进程使用的代理或 TLS 环境配置与 Node 检查不同。检查 CLI 进程可见的代理变量及证书变量：

```bash
sudo docker compose -p chatgpt-gateway --env-file /opt/chatgpt-gateway/.env \
  -f compose.yaml -f compose.release.yaml exec gateway sh -lc 'env | grep -iE "^(http_proxy|https_proxy|all_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|NODE_EXTRA_CA_CERTS)=" | sed -E "s#(://)[^/@]+:[^/@]+@#\\1[redacted]@#"'
```

检查代理是否可从容器访问、代理 CA 是否有效，以及是否有过期/错误的自定义证书变量；修正 Compose 的 `gateway.environment` 后重建容器。若没有配置代理或自定义 CA，收集 `codex --version`、容器内上述检查结果及 CLI 的完整错误，再进一步判断 CLI 版本问题。POST 返回 HTTP `403` 时，再检查 ChatGPT 账号或工作区是否允许设备码登录。

如果网络请求成功但设备码端点返回 HTTP `403`，再检查 ChatGPT 个人账号安全设置或工作区管理员权限中是否启用了设备码登录；官方认证文档要求先启用该功能。若账号不能启用，按下方“浏览器登录”方案操作。

### 浏览器登录

若设备码登录不可用，使用浏览器登录和 SSH 端口转发：

1. 在有浏览器的本机终端，用已有的服务器登录账号建立端口转发：`ssh -L 1455:127.0.0.1:1455 zhiwenxia@192.168.100.133`。无需给 `codex-quota` 设置密码。
2. 在这个 SSH 会话中运行 `sudo -iu codex-quota`，然后运行 `codex login`。用本机浏览器打开它给出的链接完成 ChatGPT 登录，再运行 `codex login status`。
3. 在服务器上将登录凭证复制到网关独立的持久目录：

```bash
sudo install -d -o 1000 -g 1000 -m 700 /var/service/chatgpt-gateway/share/codex-home
sudo install -o 1000 -g 1000 -m 600 \
  /home/codex-quota/.codex/auth.json \
  /var/service/chatgpt-gateway/share/codex-home/auth.json
```

然后执行上面的容器 `codex login status`，确认容器能识别登录。`auth.json` 是完整登录凭证；复制后应以容器目录作为额度查询的登录状态，避免宿主机和容器分别刷新同一份凭证。若宿主机登录使用系统凭证库而没有 `auth.json`，可在登录前为该用户配置 `cli_auth_credentials_store = "file"`。

## 查询与查看

登录后，下一次通过网关的模型请求结束时会自动排入一条额度查询。后台“账号额度”显示 5 小时和 7 天窗口、采样时间、最近错误及历史记录。此查询不会阻塞模型响应。如果尚无模型请求，先发起一条正常请求。`QUOTA_TIMEOUT_MS` 默认 15000 毫秒，`QUOTA_SOURCE` 默认 `app_server`，`QUOTA_HOOK_ENABLED` 默认 `true`。

额度诊断日志以 JSON Lines 格式追加写入 `/var/service/<服务名>/log/codex-quota.jsonl`，容器内路径为 `/app/log/codex-quota.jsonl`。日志包含查询阶段、App Server 错误码和有限长度错误说明，不包含访问令牌或认证文件内容。确保宿主机日志目录允许容器 UID 1000 写入。

查看当前额度状态：

```bash
curl -sS http://192.168.100.133:8787/admin/quota \
  -H 'Authorization: Bearer <管理员密钥>'
```

官方 [Codex App Server 文档](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)定义了 `account/rateLimits/read` 的额度字段。`codex_quota_unavailable` 表示 App Server 返回了额度读取错误；查看上述 `codex-quota.jsonl` 中的 `rpc_error` 事件以诊断具体原因。`codex_not_installed` 表示运行的仍是旧镜像；`query_timeout` 可通过 `.env` 中的 `QUOTA_TIMEOUT_MS` 调整。修改后重新构建并部署镜像。

宿主机 Codex 登录不会自动传入容器；网关使用独立登录目录。`QUOTA_SOURCE=backend` 保留旧的直接查询方式；它使用 SIWC token，可能返回 `quota_http_401`。
