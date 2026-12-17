# 桃花源 GTM · Cloudflare DNS 调度控制台

> 桃花酱出品 · Telegram：[@taohuayuang](https://t.me/taohuayuang)

CF-GTM 是一个可自托管的 Cloudflare DNS 调度工具：定时检查节点健康，在故障时切换解析，或按权重时间片、多 A 记录策略管理解析去向。中文控制台集中查看节点、延迟趋势、实时状态灯、DNS 解析状态与操作日志，配置保存在本机 JSON 文件，无需数据库。

同一仓库提供两个可独立安装的程序：

- **GTM 主控**：部署中文控制台，执行健康探测与调度，通过 Cloudflare API 修改 DNS（内置连接池复用与瞬时抖动自动重试）。
- **国内 Ping API（v1.1.0）**：部署在国内服务器，从国内网络发起 ICMP 探测，将结果通过 HTTP API 返回主控。**默认免 Token 开箱即用**（同时支持可选密钥与来源 IP 白名单），兼容 `/ping?host={target}` 与 `/api/ping?url={target}`。根目录的 `cf-gtm-ping-api.sh` 已内嵌完整服务源码，只下载一个脚本即可安装。

**这是 DNS 层调度，不是连接级负载均衡。** DNS 缓存、TTL、递归解析器和客户端选址会影响实际流量；修改解析不会迁移已有连接，权重也不代表精确的请求或带宽比例。

## 界面预览

以下截图使用示例域名和演示数据，展示新版对称桃花 Logo、清透浅色卡片、1:1 高清延迟趋势图、多 A IPv4 胶囊与实时故障灯。

### 运行总览

![GTM 运行总览](docs/images/gtm-overview-desktop.png)

### 节点管理

![GTM 节点管理](docs/images/gtm-nodes-desktop.png)

### 手机端

![GTM 手机端运行总览](docs/images/gtm-overview-mobile.png)

## 近期更新亮点（20261217-gtm9 / Ping API 1.1.0）

- **可视化延迟与健康趋势图**：后端持久化保留每个节点最近 36 轮探测历史，总览页内置纯 SVG 高清动态趋势折线图（零第三方库），支持切换 **国内 ICMP / 本地 TCP**、悬停查看精确时刻各节点延迟，点击图例可聚焦单条线路。
- **实时三色故障灯 & 心跳条**：节点名前显示实时状态灯（绿在线 / 橙单边异常 / 红脉冲故障离线），下方配三色平滑心跳条与近期可用率；每个节点旁直接展示解析出的 IPv4 并支持一键复制，多 A 模式主卡片直接列出全部生效 IPv4 胶囊。
- **视觉全面精修**：重绘 72° 五重对称桃花矢量 Logo 与 Favicon；统一清透浅色主卡片视觉；顶栏新增 **浅色 / 暗夜桃韵深色模式** 一键切换；日志页新增关键词实时搜索。
- **稳定性增强**：Cloudflare API 请求改为 `requests.Session` 连接复用，并对读请求与瞬时连接超时增加短退避自动重试，降低网络抖动引发的状态陈旧告警。
- **国内 Ping API 升级至 v1.1.0**：默认免 Token 直接填写接口地址，兼容 `/api/ping?url={target}` 原版格式与字段（`ip` / `server` / `time` / `url`），全丢包返回直观的国内不可达/疑似被墙提示。

## 功能与边界

| 能力 | 实际行为 |
|---|---|
| 主备切换 `failover` | 首个启用节点为主节点。当前节点失败达到阈值后选择健康备用节点。主节点连续健康达到回切阈值后，在调度允许时回切。 |
| 权重轮换 `weighted` | 管理单条 CNAME 或 A 记录；按权重分配 DNS 解析时间片，故障时选取可用节点。权重只保存在主控配置中。 |
| 多 A 记录 `round_robin` | 将健康且启用节点的 IPv4 地址组成 A 记录集合；故障自动删、恢复自动加、DDNS 换 IP 自动先增后删；只删除本服务创建且仍匹配的记录，保留外部记录。需要主域名使用 A 记录。 |
| 双路健康探测 | 国内 ICMP 由配置的 API 发起；本地 TCP 由 GTM 主控连接节点指定端口。支持 `api_only`、`tcp_only`、`smart` 三种判定模式。 |
| 趋势与状态观测 | 节点最近 36 轮延迟曲线、三色心跳条、近期可用率、实时故障红灯与解析 IPv4 一键复制。 |
| 调度保护 | 自动切换总开关、连续失败阈值、跨天时间窗、切换冷却；演练模式继续探测并记录计划，但不写入 DNS。 |
| 中文控制台 | 节点增删、排序、权重、参与调度开关、立即探测、手动切换、Cloudflare 连接检查、关键词日志搜索与深浅色主题切换。 |
| 账户安全 | 密码与会话登录、写操作 CSRF 校验；修改密码后旧密码对应的其他会话失效。 |

国内 ICMP 不通不等于业务一定不可用，本地 TCP 成功也不能证明国内用户都能访问；一般国内无法 Ping 通海外节点即说明线路阻断或疑似被墙。`smart` 模式优先采纳本地 TCP 的明确结果，仅在 TCP 结果未知时参考国内 API；需要以国内网络连通性为准时请选择 **`api_only`（仅国内 ICMP）**。

多 A 模式保留外部记录，因此外部手工创建的地址可能继续参与解析；没有健康候选时，程序保留现有解析，不清空全部记录。

**升级提示**　主备模式会自动回切。手动指定备用节点不会锁定解析，主节点已经达到回切阈值时，下一轮就可能切回。要保持手动选择，请先暂停自动切换。停用或删除当前节点后，下轮允许调度时按启用顺序选择健康节点。如果备用节点故障且只有主节点健康，允许在回切阈值前恢复服务。

总览只统计参与调度的节点，停用节点仍会低频探测。节点管理可按名称、域名、IP 或状态筛选，清空筛选后可以调整全局顺序。仅 TCP 模式跳过国内 ICMP 请求。

## 工作方式

```text
国内 Ping API（国内服务器） -- ICMP --> 业务节点
          ^
          | HTTP(S)（默认免 Token，可选密钥/IP 白名单）
          |
GTM 主控 --------------------- TCP --> 业务节点
    |
    | 健康判定 + 调度策略
    v
Cloudflare API --> 更新 DNS 记录
                         ^
                         | DNS 解析
                    客户端 / 递归解析器 --> 业务节点

浏览器 -- HTTPS --> GTM 中文控制台
```

主控和国内 API 可放在不同服务器；主控只需访问接口地址，不需要业务节点或国内服务器的 SSH 账号。实际探测视角取决于 API 所在网络，建议将国内 API 部署到能代表目标用户网络的国内服务器。

## 一键安装 GTM 主控

准备一台有 root 权限的 Linux 服务器。支持 Debian / Ubuntu 和 RHEL 系发行版；普通 Linux 使用 systemd，宝塔环境使用 Supervisor。主控需要 **Python 3.9+**、可用的虚拟环境，以及到 GitHub、Python 依赖源和 Cloudflare API 的网络连接。发行版提供的 Python 过旧时，请先准备满足版本要求的环境。

在服务器的 root 终端执行，先下载脚本再运行：

```bash
curl -fsSL --retry 2 https://raw.githubusercontent.com/ergou-thy/CF-GTM/main/install.sh -o /tmp/cf-gtm-install.sh && bash /tmp/cf-gtm-install.sh
```

脚本安装依赖、下载程序、生成初始配置并配置进程守护。默认端口为 `8787`；普通 Linux 默认安装到 `/opt/cf-gtm`，检测到宝塔时默认安装到 `/www/wwwroot/cf-gtm`。**新装后自动切换暂停**，先完成配置和探测，再决定是否启用调度。安装输出会给出访问方式和面板密码，请妥善保存。

自定义安装目录和端口：

```bash
CFGTM_DIR=/opt/cf-gtm CFGTM_PORT=8787 bash /tmp/cf-gtm-install.sh
```

已有安装的升级方式见下方“维护与升级”。如果服务器无法访问 GitHub Raw，可手动下载 `install.sh` 后上传执行。

### 首次配置

1. **准备 Cloudflare 凭据**：为目标 Zone 创建具有 DNS 读取和编辑权限的 API Token，记录 Zone ID；只授予所需站点权限。
2. **域名与连接**：填写 Token、Zone ID、主域名及记录类型，保存后点击“测试已保存的配置”。单记录模式要求 Cloudflare 中已有且恰好存在一条同类型主域名记录，不要混入冲突记录；多 A 轮询模式要求主域名使用 `A` 记录且不能有同名 `CNAME`。
3. **节点管理**：添加业务节点的主机名（支持 DDNS 域名）或 IPv4 地址，不含协议、端口或路径；另填 TCP 探测端口。上下顺序决定主备候选优先顺序，权重只影响权重轮换模式。
4. **调度策略 → 健康探测**：设置探测来源、超时、间隔与失败阈值，先点击“立即探测”检查结果。国内 API 的安装和回填方法见下一节。
5. **启用调度**：检查调度模式、时间窗与冷却。需要验证计划时，先开启演练模式，再开启自动切换并观察日志；确认后关闭演练模式，开始实际 DNS 调度。

自动切换关闭只暂停自动 DNS 调度，仍可探测。手动切换会提交 DNS 变更，不受自动时间窗和冷却限制；演练模式下手动切换也只模拟。

## 一键安装国内 Ping API

在**国内服务器**的 root 终端执行，与主控安装命令分开运行：

```bash
curl -fsSL --retry 2 https://raw.githubusercontent.com/ergou-thy/CF-GTM/main/cf-gtm-ping-api.sh -o /tmp/cf-gtm-ping-api.sh && bash /tmp/cf-gtm-ping-api.sh
```

国内 API 支持运行 systemd 的 Debian / Ubuntu 和 RHEL 系 Linux，使用 Python 3 标准库与系统 Ping，无需 pip、数据库或额外源码下载。默认监听 `0.0.0.0:8788`，服务名为 `cf-gtm-ping-api`，由独立低权限账号运行。

安装时填写国内服务器公网主机名/IP 及可选的主控来源 IP/CIDR 白名单。**v1.1.0 默认免 Token**，如需开启密钥校验可通过 `GTM_API_TOKEN` 自定义。API 只允许探测公网单播 IP 或全部解析为公网 IP 的域名，拒绝内网目标、URL、端口或 shell 参数（防 SSRF）。

完成后，直接将免 Token 地址填入 GTM 的“调度策略 → 健康探测 → 国内探测接口”：

```text
http://国内服务器:8788/ping?host={target}
```

- 同时兼容原版路径与参数：`http://国内服务器:8788/api/ping?url={target}`（`host` 与 `url` 选其一）。
- 健康判定选 **仅国内 ICMP（`api_only`）**，单次超时建议 **至少 6 秒**。
- 保存后先点击“立即探测”，确认结果再启用自动调度。
- **重要**：安装脚本不会自动修改防火墙或云厂商安全组，请务必在国内服务器安全组与本机防火墙放行 `TCP 8788`（**建议仅放行 GTM 主控服务器 IP**）。

详细环境变量、更新、日志与卸载说明见 [国内 Ping API 部署说明](DOMESTIC-PING-API.md)。控制台“国内 Ping API”页也提供脚本下载；仓库 `tools/install-ping-api.sh` 与根目录 `cf-gtm-ping-api.sh` 为同一单文件脚本的下载副本。

## 关键配置

日常管理优先使用控制台。`config.json` 保存实际配置，`state.json` 保存运行状态、36 轮探测历史及多 A 记录所有权；升级和迁移时应一并备份。

| 配置键 | 说明 |
|---|---|
| `cloudflare.api_token` / `zone_id` | Cloudflare API 凭据；控制台留空 Token 会保留已保存值。 |
| `cloudflare.record_name` / `record_type` | 主域名与 `CNAME` 或 `A` 类型。多 A 模式只支持 `A`。 |
| `probe.interval_seconds` | 每轮结束后的等待间隔，最少 10 秒，通常可从 30～60 秒起步。 |
| `probe.timeout_seconds` | 单次探测超时，3～60 秒；独立国内 API 建议至少 6 秒。 |
| `probe.fail_threshold` | 连续失败阈值，1～10 次。 |
| `probe.recovery_success_threshold` | 主备模式下主节点自动回切需要的连续健康轮数，1～100，默认 20。重启或重新启用节点后重新计数。 |
| `probe.disabled_probe_interval_seconds` | 停用节点的最短探测间隔，60～86400 秒，默认 300。到期后随下一轮执行。 |
| `probe.decision_mode` | `api_only` 仅看国内 API；`tcp_only` 仅看主控 TCP；`smart` 为 TCP 优先。 |
| `probe.api_url` | HTTP/HTTPS 探测接口模板，必须保留 `{target}`。 |
| `probe.record_ttl` | DNS TTL：`1` 为自动，或 `60`～`86400` 秒；最终可用值受 Cloudflare 规则约束。 |
| `nodes[].target` / `port` | 节点主机名或 IPv4 地址、TCP 探测端口。 |
| `nodes[].weight` / `enabled` | 权重 `1`～`1000`；是否参与自动调度。 |
| `mode` | `failover` / `weighted` / `round_robin`。 |
| `scheduler.slice_seconds` | 权重轮换时间片，30～86400 秒；按探测轮次检查是否到期。 |
| `auto_switch` | 自动 DNS 调度总开关。 |
| `auto_window` | 自动调度时间窗，按服务器时区，支持跨天。 |
| `cooldown_minutes` | 自动切换最短间隔，`0` 表示不限制。 |
| `dry_run` | 演练开关；只记录计划，不写入 DNS。 |
| `web.host` / `port` / `password` | 控制台监听地址、端口、密码。 |

### 其他探测接口与旧例

默认配置仍兼容第三方接口模板：

```text
https://v2.xxapi.cn/api/ping?url={target}
```

第三方服务的可用性和限额由其提供方决定。主控将 `code=200` 视为探测成功、`code=-2` 视为探测失败（国内无回包/不可达），其他结果视为未知；“仅国内 ICMP”模式下，未知结果也不算健康。

旧版 `probe-server/` TCP 探针示例保留供已有部署参考，不作为新装推荐。新部署请使用上面的 `cf-gtm-ping-api.sh` 和 [独立部署说明](DOMESTIC-PING-API.md)。

## 维护与升级

### 主控升级

先备份安装目录中的 `config.json`、`state.json` 及自己修改的部署配置，再下载新版脚本并使用 `--update`：

```bash
curl -fsSL --retry 2 https://raw.githubusercontent.com/ergou-thy/CF-GTM/main/install.sh -o /tmp/cf-gtm-install.sh && bash /tmp/cf-gtm-install.sh --update
```

自定义安装目录时，升级应传入同一个 `CFGTM_DIR`：

```bash
CFGTM_DIR=/opt/cf-gtm bash /tmp/cf-gtm-install.sh --update
```

升级保留现有配置、节点和凭据。升级后检查服务、登录、探测结果、已保存的调度开关及 Cloudflare 连接；不要用示例配置覆盖自己的 `config.json`。迁移多 A 模式时保留 `state.json`，避免丢失已创建记录的所有权信息。

普通 Linux 的常用命令：

```bash
systemctl status cf-gtm --no-pager
journalctl -u cf-gtm -n 50 --no-pager
systemctl restart cf-gtm
curl -fsS http://127.0.0.1:8787/login -o /dev/null
```

宝塔环境在 Supervisor 管理器查看和重启 `cf-gtm`。反向代理可参考 [`deploy/nginx.conf.example`](deploy/nginx.conf.example)（建议对 `/login` 配置 `limit_req` 防爆破、`/static/` 由 Nginx 直出）；手动进程守护模板见 [`deploy/`](deploy/)。国内 API 更新时重新执行它自己的安装命令，详见 [维护说明](DOMESTIC-PING-API.md#维护与卸载)。

## 安全建议

- 安装完成后修改并妥善保管面板密码；使用 HTTPS 访问控制台，建议在 Nginx 层为 `/login` 增加频率限制。
- 主控 `8787` 建议仅监听 `127.0.0.1`，通过同机反向代理提供 HTTPS；如临时直连调试，只允许自己的管理来源访问。
- 国内 API `8788` 建议通过安全组或 `GTM_ALLOWED_CLIENTS` 仅向主控服务器 IP 开放；若开启了 Token 密钥，公网使用建议配合 HTTPS 反向代理。
- `config.json`、`state.json` 及备份文件均应按敏感信息保护；不要公开面板密码或 Cloudflare API Token。
- Cloudflare Token 只授予目标 Zone 所需权限。DNS 调度记录与面板访问域名分开规划，修改前确认记录类型与现有记录。
- 同一份配置只启动一个主控调度进程，避免多个实例同时写入 DNS。

## 目录与文件

```text
.
├── app.py                    # GTM 主控后端（含连接复用重试与探测历史）
├── install.sh                # 主控安装与升级
├── cf-gtm-ping-api.sh        # 国内 Ping API 单文件安装器（内嵌 v1.1.0 源码）
├── DOMESTIC-PING-API.md      # 国内 API 操作说明
├── docs/images/              # 控制台界面预览图
├── templates/                # 中文控制台与登录页
├── static/                   # 本地样式、脚本与五瓣桃花图标
├── tools/                    # 控制台提供的 API 脚本下载副本与源码
├── deploy/                   # systemd / Supervisor / Nginx 示例
└── probe-server/             # 旧版 TCP 探针示例（兼容参考）
```

运行时另生成 `config.json`、`state.json` 和日志文件，不应将实际运行配置提交到公开仓库。

## 常见问题

**为什么切换后还有流量到旧节点？** 解析器和终端可能仍有缓存，已有连接也不会随 DNS 修改迁移。如果业务节点端口与配置一致，推荐使用 **多 A 记录轮询（`round_robin`）**，客户端一次拿到多个健康 IP，单节点故障或 DDNS 换 IP 时的影响远小于单记录切换。

**为什么国内 Ping API 访问没反应或超时？** 先在国内服务器本机测试 `curl -sS "http://127.0.0.1:8788/ping?host=1.1.1.1"`；如果本机正常但主控超时，通常是云厂商安全组或本机防火墙尚未放行 `TCP 8788`。

**为什么多 A 模式没有删掉手工添加的地址？** 程序只删除自己创建且仍匹配的记录；外部记录需要管理员自行确认和管理。没有健康候选时也会保留现有记录，防止清空全部解析。

**Cloudflare 连接检查失败怎么办？** 核对 Token、Zone ID、主域名及记录类型，确认主控能访问 Cloudflare API；单记录模式还需排除同名冲突或重复记录。

## License

MIT
