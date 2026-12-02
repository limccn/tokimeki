# 传输威胁模型与 TCP/TLS 443 路径（P0 / P1）

> 状态：调研文档（2026-12-02）。这不是实现承诺，也不改变默认传输策略。
> 基线：`develop` `b4c6b71`（已发布 `0.1.10`，外加尚未发布的手机预设提交）。
> 任务：`.trellis/tasks/11-18-v1-1-censorship-resistance-p0-p2`。
> 证据分级：**代码事实**（本仓库可核对）、**公开研究**（论文/厂商文档）、
> **待测**（P4，本文件不做测量）。
>
> P2（relay 承载的端到端 AEAD）仍暂缓，不在本文设计。P1 的 TCP/TLS 443
> **实现**在 `11-18-v2-0-p1-tcp-tls-443-transport`，延后到 v2.0 Go/Rust
> 客户端。P3（外部代理、端点轮换、DTLS 指纹、流量整形）和 P4（境内多 ISP
> 测量）不在本文启动。

本文只区分四件事，避免把它们写成同一种能力：

| 词 | 含义 | 当前产品 |
|---|---|---|
| 传输加密 | 链路上的 DTLS 或 WSS/TLS | P2P 有 DTLS；relay 有 WSS/TLS |
| 机密性边界 | 谁能读到终端字节 | relay 路径上，relay 运营者能读到它转发的字节 |
| 可靠性 | 丢包后字节是否还对 | v1 DataChannel 可靠有序；可选 TUN 用应用层 ARQ/FEC |
| 抗审查 | 流量是否不易被分类或阻断 | **当前没有这项能力**，本文也不承诺 |

产品不保证在任何网络里可用。可用性、跨境访问和服务条款由使用者自行判断。
本文不提供规避步骤、节点搭建或对抗测量方法。

## 1. 资产

| 资产 | 在哪 |
|---|---|
| 终端输出、键盘输入、快照 | relay 的 `OUTPUT` / `INPUT` / `SNAPSHOT_TO`；P2P 上是 DataChannel 或 TUN 记录 |
| session token、Host JWT、namespace token、passcode | 认证头；passcode 只在校验路径 |
| `TOKIMEKI_TUNNEL_SECRET` | 仅两端进程；relay 不持有 |
| 元数据 | session id、时间、端点、字节数、帧节奏。传输加密不隐藏这些 |

## 2. 威胁者

| 威胁者 | 能做什么 | 当前覆盖 | 缺口 |
|---|---|---|---|
| 被动网络观察者 | 看外层包长、时序、握手 | 内容在 DTLS 或 WSS/TLS 里 | 元数据仍可见；外层协议可被分类 |
| Relay / 边缘运营者 | 读自己转发的终端字节、输入和快照 | 无应用层加密盖住 relay 载荷 | TUN 不走 relay，所以不减少 relay 明文 |
| 主动篡改信令的人 | 改 SDP / 证书 / WebSocket | DTLS 与 SDP fingerprint；`shared-secret` TUN 另有 AEAD | 默认 `session-token` TUN 密钥可由 relay 推导，不能单独对抗 relay |
| 重放者 | 注入旧包 | P2P 主层是 DTLS/SCTP。TUN 数据记录有 1024 条 seq 窗口 | TUN ACK 没有独立重放窗口。把 TUN 记录搬到别的传输上时，这层不够 |
| DPI / SNI 审查 | 按握手和协议分类 | 无 | WebRTC/DTLS/UDP 与 QUIC 都是已知分类面（公开研究） |
| UDP 限速或阻断 | 让 P2P/TURN UDP 变差或不可用 | `TOKIMEKI_P2P=off` 改走 WSS relay | 受限网络下先尝试 UDP 会多一次暴露和超时 |
| 流量分析 | 包长、时序、握手 | 无 | ACK/FEC 可能增加特征。整形属于 P3 |
| 封 IP、域名或账号 | 让端点不可达 | 无 | 端点策略属于 P3/P4，本文不设计 |

## 3. 当前路径各自保护什么

### 3.1 Relay（WSS/TLS）

控制面和终端字节都走 Cloudflare Worker / SessionDO 的 WebSocket。网络观察者
看不到 HTTP 正文。**relay 按设计能看到它承载的终端字节。** P2P 或 TURN 只改变
没走 relay 的那一段，不改变 relay 的信任模型。

`TUNNEL` / `TUNNEL_TO` 在 relay 上仍返回 `not_implemented`。TUN 不承载 relay
数据，因此不能减少 relay 明文。

### 3.2 P2P（WebRTC DataChannel）

外层是 DTLS/SCTP/UDP。观察者看到的是 WebRTC，不是 TUN 记录。DTLS 已经加密
内容。TUN 的 AES-256-GCM 是第二层：

- 默认 `keyMode=session-token`：密钥从 session token 推导，relay 见过该
  token，**只能称为传输加固，不能称为 relay-blind 或端到端加密**。
- `TOKIMEKI_TUNNEL_SECRET`（`shared-secret`）且两端带外共享、secret 未泄漏时，
  才可以称这段 **P2P** 为 relay-blind。relay 不参与这条 DataChannel。
- TUN 不是抗审查机制。AEAD 不改变 DTLS ClientHello 指纹。
- 数据重放窗口在 ARQ receiver（`ARQ_REPLAY_WINDOW = 1024`）。ACK 记录没有
  独立窗口。P2P 上的主反重放仍是 DTLS/SCTP。

`TOKIMEKI_TUNNEL=off`（默认）保持可靠有序 DataChannel，应用层 ARQ 不参与。

### 3.3 TURN

CLI 依赖 `node-datachannel` 0.33.6 / libjuice，实用路径是 TURN UDP。
`packages/cli/src/transport/ice.ts` 会把 `turn:` TCP URL 标成 `TurnTcp`、把
`turns:` 标成 `TurnTls`。上游 libjuice 会忽略非 UDP TURN（libdatachannel
PR #1222）。因此 **TURN/TLS 不是当前可用回退**。

即便将来 client↔TURN 的控制连接走 TLS，TURN 与对端之间的数据面仍可能是 UDP。
保护的是客户端到 TURN 的那一段，不是整条跨境路径。Cloudflare Realtime TURN
文档写明不覆盖 Cloudflare China Network。这是厂商文档，不是本仓库的测量。

### 3.4 已有开关（代码事实）

```text
TOKIMEKI_P2P=auto（默认）
  P2P direct → TURN UDP → 失败后回退 WSS relay

TOKIMEKI_P2P=off
  不协商 P2P，只走 WSS relay

TOKIMEKI_ICE_TRANSPORT_POLICY=relay
  只收集 TURN 候选；没有可用 TURN 时超时后仍回退 relay
```

`docs/cli.md` 把 TURN 不可达时大约 12 秒的等待记为预期行为。本文不改这个超时，
也不把“受限网络默认关掉 P2P”写成产品默认值。

## 4. 声明审计

规则：

- “加密”必须说明是 DTLS/WSS，还是应用层、且密钥不经过 relay。
- “relay-blind”必须同时满足：`shared-secret`、密钥不经 relay、并且加密覆盖
  **relay 实际承载的**全部终端内容。今天只满足前半：relay-blind 只存在于
  P2P TUN，relay 路径本身仍然明文。
- 不存在“抗审查 / 穿透”声明，以后也不应在没有威胁模型和测量的情况下添加。
- 不把 TUN AEAD 写成比 DTLS 更强的端到端保证。
- 不把 P2P/TURN 写成改变了 relay 信任模型。

| 位置 | 现有结论 | 处理 |
|---|---|---|
| `README.md`、`README.zh-CN.md` Security | relay 能看终端字节；P2P/TURN 不是端到端加密；只有共享 `TOKIMEKI_TUNNEL_SECRET` 的 P2P TUN 可称 relay-blind | 准确，不改措辞。文档列表增加本文链接 |
| `docs/cli.md` TUN / Security | 同上，并写明 relay 不转发 `TUNNEL` | 准确。Security 节增加本文链接 |
| `docs/protocol.md` §7.4 | `session-token` 不得称 relay-blind；`shared-secret` 在 secret 未泄漏时可以 | 准确，不改 |
| `docs/tunnel-reliability.md` §6 | DTLS + TUN 是两层加密；只有 `shared-secret` 可称 relay-blind；TUN 不是比 DTLS 更强的端到端保证 | 准确，不改 |
| `SECURITY.md` | relay 运营者能看自己承载的字节；P2P/TURN 不是端到端加密 | 准确。未单独写 TUN keyMode，由 README / cli / protocol 覆盖 |
| `docs/deployment.md` | 无 relay-blind / 端到端声明 | 无需修改 |
| `CLAUDE.md` Security rules | relay 能看终端字节；默认 `session-token` 可被 relay 推导；只有 `TOKIMEKI_TUNNEL_SECRET` 可称 relay-blind | 准确，不改 |

没有发现把 TUN 写成抗审查或跨境穿透的句子。

## 5. P1：传输阶梯

### 5.1 候选

| 候选 | 做什么 | 证据 | 结论 |
|---|---|---|---|
| A. 受限网络使用现有 WSS relay-only | `TOKIMEKI_P2P=off`，控制面和数据面都走 TLS 443 上的 WSS | 代码事实：开关已存在。公开研究：UDP/QUIC/DTLS 可被分类。待测：具体域名和 IP 是否可达 | **研究推荐。** 不新增协议。实现任务仍延后，因为默认策略和快速失败不在本任务改 |
| B. 保持 auto：P2P → TURN UDP → relay | 一般网络的现有阶梯 | 代码事实 | **一般网络保持这个默认。** 受限网络会先暴露 UDP/ICE，并可能等到 TURN 超时 |
| C. TURN/TLS | client↔TURN 控制连接走 TLS | 代码事实：会构造 `TurnTls`，但 libjuice 0.33.6 忽略非 UDP。公开研究：Cloudflare TURN 不覆盖 China Network；数据面仍可能是 UDP | **不做短期方案。** 换 libnice/stice 的构建成本留给 v2.0，不在 Node 上做 |
| D. domain fronting / ECH / SNI 伪装 | 让 TLS 看起来像另一个站点 | 公开研究：主流 CDN 要求 SNI 与 Host 一致；ECH 依赖加密 DNS，且该依赖可被单独打断 | **不能单独依赖。** 留在 P3/P4，不作为 P1 方案 |

公开研究只说明“这类流量可被分类”，不说明 tokimeki 当前域名在任一网络里的
阻断率。后者全部是 P4。

引用（不摘录绕过方法）：

- USENIX Security 2023, *How the Great Firewall of China Detects and Blocks Fully Encrypted Traffic*
- USENIX Security 2025, *Exposing and Circumventing SNI-based QUIC Censorship of the Great Firewall of China*
- FOCI 2025, *Fingerprint-resistant DTLS for usage in Snowflake*
- FOCI 2025, *Encrypted Client Hello (ECH) in Censorship Circumvention*
- Cloudflare Realtime TURN 文档中的 China Network 覆盖说明

### 5.2 研究结论（不改变产品默认）

```text
一般网络：保持 TOKIMEKI_P2P=auto（P2P → TURN UDP → relay）
受限网络：显式 TOKIMEKI_P2P=off，只走已有的 WSS/TLS 443 relay
```

这条结论的含义：

- 受限网络下少走 UDP/ICE，是为了少暴露 WebRTC，不是为了隐藏 relay 明文。
- relay 端点、`workers.dev` 与自定义域名（生产为 `relay.tokiapi.app`）谁更
  可用，属于 P4，本文不给测量结论。
- 不把“跳过 ICE、缩短 12 秒超时”实现进 CLI。那是后续实现任务的范围。
- Node 侧不替换 TURN 后端。

### 5.3 留给以后的事项

| 项 | 去向 |
|---|---|
| TCP/TLS 443 作为一等传输、以及 TURN 后端替换 | `11-18-v2-0-p1-tcp-tls-443-transport`，v2.0 Go/Rust 之后 |
| relay 上看不见终端字节 | P2，暂缓。重启条件在 `docs/multi-namespace-design.md` §14–§15 |
| SOCKS/HTTP 代理、端点轮换、DTLS 指纹、流量整形 | P3，未启动 |
| 境内多 ISP 可用性测量 | P4，未启动。未测量前不得把社区帖写成事实 |

## 6. 本文件不做的事

- 不设计 P2 的帧、AAD、密钥或 `TOKIMEKI_E2E` 开关。
- 不改 `packages/**`、协议常量、默认环境变量或部署。
- 不做主动探测，也不做境内测量。
