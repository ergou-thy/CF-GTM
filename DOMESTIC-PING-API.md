# 国内 Ping API 独立部署说明（v1.1.0）

这是给桃花源 GTM 使用的国内 ICMP 探测接口。将 `cf-gtm-ping-api.sh` 安装到国内服务器，主控通过 HTTP(S) 请求接口，由这台国内服务器 Ping 海外节点（一般国内无法 Ping 通即说明线路阻断或疑似被墙）。脚本内嵌完整 Python 服务，不从 GTM 站点下载源码，不需要向 GTM 提供服务器 SSH 账号。

GTM 主控的安装、Cloudflare 配置与调度模式见 [README](README.md)。本脚本只管理独立 API，不改主控、Cloudflare DNS、防火墙或云安全组。

## 安装

要求 root、运行中的 systemd，支持 Debian / Ubuntu 与 RHEL 系 Linux。使用系统 Python 3.6 或更新版本、Ping 和 curl，脚本通过系统包管理器补齐依赖；服务仅用 Python 标准库，无需 pip 或数据库。

在国内服务器的 root 终端执行：

```bash
curl -fsSL --retry 2 https://raw.githubusercontent.com/ergou-thy/CF-GTM/main/cf-gtm-ping-api.sh -o /tmp/cf-gtm-ping-api.sh && bash /tmp/cf-gtm-ping-api.sh
```

无法访问 GitHub Raw 时，手动下载该 `.sh` 文件并上传后执行即可，不需要其他文件。控制台下载的 `tools/install-ping-api.sh` 与根目录脚本内容相同。

按提示填写：

1. **国内服务器公网域名或 IP**：用于生成回填地址，不包含协议、端口或路径。请填写主控实际能访问的地址；使用主机名默认值时尤其要核对可达性。
2. **允许来源 IP/CIDR**：可选，多个用逗号分隔；建议填写 GTM 主控的实际出口公网地址（如 `203.0.113.10/32`）。

默认监听 `0.0.0.0:8788`，服务名 `cf-gtm-ping-api`，由独立低权限账号运行并开机启动。**v1.1.0 起默认免 Token**，请务必在云安全组与本机防火墙中**仅允许 GTM 主控访问 TCP 8788**（也可同时配置来源白名单或启用可选 Token）。

### 可选安装变量

| 变量 | 含义 |
|---|---|
| `GTM_PUBLIC_HOST` | 公网域名或 IP，只用于生成回填 URL，不改变监听地址。 |
| `GTM_API_PORT` | 监听端口，默认 `8788`。 |
| `GTM_ALLOWED_CLIENTS` | 来源 IP/CIDR，逗号分隔；显式设为空字符串会清空白名单。 |
| `GTM_API_TOKEN` | 可选；留空或不设即为**免 Token 模式**；如需启用密钥校验请填写 32～256 位 `A-Z/a-z/0-9/_/-` 字符串。 |

例如，免交互一键安装（推荐直接传入公网 IP 与主控来源 IP）：

```bash
GTM_PUBLIC_HOST='国内服务器公网IP' \
GTM_ALLOWED_CLIENTS='主控实际出口公网IP/32' \
GTM_API_PORT=8788 \
bash /tmp/cf-gtm-ping-api.sh
```

## 回填 GTM

默认免 Token 模式下，安装完成会直接打印可直接回填的地址：

```text
http://国内服务器:8788/ping?host={target}
```

同时完全兼容原版路径与参数格式：

```text
http://国内服务器:8788/api/ping?url={target}
```

1. 复制脚本输出的完整地址，填入 GTM 控制台“调度策略 → 健康探测 → 国内探测接口”。
2. 保留 `{target}` 原样，由 GTM 替换成节点目标（`host` 和 `url` 参数二选一，不可同时传递）。
3. 如启用了 `GTM_API_TOKEN`，则在 URL 末尾附加 `&token=你的密钥`。
4. 健康判定选择 **仅国内 ICMP（`api_only`）**，单次超时建议 **至少 6 秒**。
5. 保存后点击“立即探测”，确认结果正常，再按需启用自动切换。

安全建议：免 Token 模式下请务必通过云厂商安全组或 `GTM_ALLOWED_CLIENTS` 限制仅主控服务器 IP 可访问 `8788`；若配置了 Token 密钥，跨公网传输建议套一层受信任的 HTTPS 反向代理。

## 接口行为与返回格式

- 只接受公网单播 IP，或所有 A/AAAA 解析结果都为公网 IP 的域名；拒绝内网/保留目标、完整 URL、附带端口或 shell 参数（防 SSRF）。
- 每次执行两包 ICMP 探测，总预算 5 秒，默认最多 8 个并发请求。
- **`code=200`**（连通）：
  ```json
  {
    "code": 200,
    "msg": "数据请求成功",
    "data": {
      "ip": "203.0.113.11",
      "server": "国内自建 Ping 节点",
      "time": "52.1ms",
      "url": "sg1.example.com"
    }
  }
  ```
- **`code=-2`**（国内无法 Ping 通，两包全丢）：
  ```json
  {
    "code": -2,
    "msg": "国内探测无回包（目标不可达或已被墙）",
    "data": {
      "ip": "203.0.113.14",
      "server": "国内自建 Ping 节点",
      "url": "us1.example.com"
    }
  }
  ```
- **`code=-1`** 或 HTTP 错误：DNS 解析、权限、系统、鉴权、参数或其他无法确认的结果；GTM 按未知处理，不会误判为节点全丢包。
- **`/health`**：仅返回 `{"status":"ok"}`，不执行公网 Ping。

## 维护与卸载

```bash
# 状态与最近日志
systemctl status cf-gtm-ping-api --no-pager
journalctl -u cf-gtm-ping-api -n 50 --no-pager

# 重启
systemctl restart cf-gtm-ping-api

# 本机健康检查与真实目标自检
curl --noproxy '*' -fsS http://127.0.0.1:8788/health
curl --noproxy '*' -fsS "http://127.0.0.1:8788/ping?host=1.1.1.1"

# 卸载，按提示确认；若 /tmp 脚本已清理，先重新下载
bash /tmp/cf-gtm-ping-api.sh --uninstall
```

**自定义探测节点名称**：可编辑 `/etc/cf-gtm-ping-api/config.json` 中的 `server_name`（如改为 `"中国广州BGP"`），保持文件权限为 `0600` 后执行 `systemctl restart cf-gtm-ping-api` 生效。

**更新**：重新下载新版脚本并执行同一安装命令。端口、节点名与来源白名单会保留；未传入 `GTM_API_TOKEN` 时默认切换为免 Token 模式。

固定文件位置：

```text
/opt/cf-gtm-ping-api/ping_api.py
/etc/cf-gtm-ping-api/config.json
/etc/systemd/system/cf-gtm-ping-api.service
```

## 排查顺序

1. 先在国内机运行 `systemctl status cf-gtm-ping-api` 和 `curl -sS "http://127.0.0.1:8788/ping?host=1.1.1.1"`，确认本机接口返回 `code=200`。
2. 若本机正常但主控连接超时（`ConnectTimeout`），99% 为云厂商安全组或本机防火墙（`ufw`/`firewalld`/宝塔安全）未放行 `TCP 8788`。
3. 若返回 `403`，检查 `allowed_clients` 白名单是否包含主控出口 IP，或是否设置了 `token`。
4. 若重装提示 `另一个安装/卸载可能正在运行，请检查安装锁`，确认无残留安装进程后执行 `rmdir /run/lock/cf-gtm-ping-api.install.lock` 即可。
