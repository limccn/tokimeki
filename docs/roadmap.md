# 路线图

> **当前基线（2026-12-26 Track 0/1 全部完成后同步）**：最近已发布 npm 包为 `0.1.14`（`main == 48d08c3`，PR #1）；本地 `develop` 已合入 **Pre-Track 0** + **Track 0 全部 4 项** + **Track 1 全部 3 项**（含生产 `TOKIMEKI_MASTER_TOKEN` 移除与仓库清理），**Go v2.0 前置的 3 项合同阻塞已全部清除**（待统一发版 `0.1.x`；未执行 push/publish）。
>
> **版本约定**：本路线图中的里程碑版本（`v1`、`v1.1`–`v1.9`、`v2.0`）代表功能演进阶段，**与 npm 包发布版本（`0.1.x`）相互独立**。下表分别列出“里程碑”与对应的“npm 版本”。
>
> 本文件区分 **已交付基线（v1–v1.8.4，npm `0.1.0`–`0.1.14`）**、**2026-12-22 深度审查（2026-12-26 复核 `0.1.14` 后仍存在）的差距与回归**，以及调整后的 **分阶段实现路径（Track 0 → Track 3）**。所有待执行规划任务均已同步至 `.trellis/tasks/`。

---

## 一、已交付基线总览（v1 → v1.8.4，npm `0.1.0`–`0.1.14`）

| 里程碑 | npm 版本 | 交付日期 | 核心交付 | 归档任务 |
| --- | --- | --- | --- | --- |
| **v1 基线** | `0.1.0` | 2026-11-15 | Worker + 每会话 `SessionDO` WS 中继（Hibernation、TTL alarm、心跳、ACK/背压、快照重连）、WebRTC P2P → 自建 coturn → Cloudflare TURN → Relay 回退、`tokimeki claude`/`pi`/`run`/`attach`、协议预留 `TUNNEL 0x06`/`TUNNEL_TO 0x07`/`peerRelay`/`agent.*` 骨架与 SQLite schema | `.trellis/tasks/archive/2026-11/11-12-tokimeki-relay` 等 |
| **v1.1 传输增强** | `0.1.1`–`0.1.2` | 2026-11-16 | F0（`FRAGMENT` 0x08、P2P 直发快照、ICE 自动刷新与 provider 重试）、F1（P2P-only TUN AEAD + SR-ARQ 窗口 64）、F1.1（XOR FEC 8:1）、F2（只读 `listener` snapshot-only 与 `TOKIMEKI_MAX_LISTENERS`）、F3（`lan=yes\|no` 诊断提示；fan-out 仅设计）、TUI 固定窗口 | `.trellis/tasks/archive/2026-11/11-15-tokimeki-v1-1` 等 |
| **v1.2 多租户 / JWT / Web / 配额** | `0.1.3`–`0.1.4` | 2026-11-20/22 | 静态 multi-namespace（`TOKIMEKI_NAMESPACE_TOKENS`、`<namespace>.<slug>`、`X-Tokimeki-Token`、`TOKIMEKI_MASTER_TOKEN` 仅单人回退）、Host JWT（ES256/JWKS 离线验签、503 无缓存 fail-closed）、Session JWT（`attach`/`listen` scope）、可选 session passcode（PBKDF2）、最小 `/healthz` + `/auth/whoami`、单会话硬配额与 TTL（`MAX_TTL`/`IDLE_TTL`/`MAX_BYTES`/`MAX_MESSAGES_PER_SECOND`）、TokiAPI Web viewer | `.trellis/tasks/archive/2026-12/11-18-v1-2-multi-namespace-web`（及 A–E 子任务）、`archive/2026-11/11-19-relay-quotas-ttl` |
| **v1.4 用户接入** | `0.1.5` | 2026-11-23 | interactive/daemon 模式与 `tokimeki-event:` JSON v1、doctor-first 向导、匿名 host 申请（TokiAPI `anon-host`）、attach 向导与 share URL（`#t-`）、F12 连接菜单、config/history 持久化（0600/原子写/锁）、9 种 ACP 目录与只读 PATH 探测、no-JWT 静态接入站（与 relay 同部署）；进程接管（F）仅规划 | `.trellis/tasks/archive/2026-11/11-20-v1-4-user-onboarding`（A–J） |
| **v1.5 Agent 生态 & 安全加固** | `0.1.6`–`0.1.7` | 2026-11-23/24 | 通用 `skills/tokimeki/`（`npx skills add limccn/tokimeki --skill tokimeki`）、独立 `tokimeki-dsh` 插件仓库（`@limccn/tokimeki-dsh` 0.1.0/0.1.1）、`0.1.7` 安全加固（注：`0.1.7` 同步引入 `peer-joined` capability 剥离回归，见第二节） | `.trellis/tasks/archive/2026-11/11-20-v1-5-agent-onboarding`、`11-24-v1-4-v1-5-review-security` |
| **v1.7 限速与慢路径** | `0.1.8` | 2026-11-26 | Relay `/ws` per-IP 限速（`TOKIMEKI_WS_IP_LIMIT` 30/60s）、opaque session-token 锁限（10/60s→60s）+ 统一 `unauthorized`/4001、`session_auth_failures` 有界表、passcode per-IP 5/60s + per-session 50/60s 兜底、TokiAPI `/api/tokimeki/ws` 限速、CLI 429 重试上限（6 次→`session_full` exit 1）、慢 P2P 退回（`TOKIMEKI_P2P_DRAIN_BYTES_PER_SEC`）与发送节奏（`TOKIMEKI_SEND_PACE_BYTES_PER_SEC`，默认关闭） | `.trellis/tasks/archive/2026-11/11-22-v1-7-relay-rate-limit-hardening`、`11-26-v1-7-path-pacing` |
| **v1.8 实时 Resize & F12 交互** | `0.1.9`–`0.1.10` | 2026-11-26/30 | `display-size` 控制消息与 `display.resize = 1`、`session_meta` 持久化最近生效 grid、未声明客户端 `4000`/`display_size` 驱逐（TokiAPI Web viewer 已于 2026-11-30 `bef84690` 上线 `display.resize = 1` 支持）；主屏去角标与 L 形布局、F12 banner 日志页（`d`）、F11 透传、尺寸预设 `a`/`b`/`c`/`m`(60×48)/`l`(120×18) | `.trellis/tasks/archive/2026-11/11-26-v1-8-fixed-grid-live-resize`、`11-27-f12-menu-ux` |
| **v1.8.1 零配置入口** | `0.1.11` | 2026-12-02 | 匿名优先交互式 host（默认 Yes）、`tokimeki login`、`tokimeki host` 别名分发、`--passcode <value>`、agent/harness `--help` 契约、v1.8 凭证生命周期 R4（`expiresAt`/`credentialKind`/`savedAt`、过期不加载含禁止回退 master、`config/history purge --yes`） | `.trellis/tasks/archive/2026-12/12-02-cli-zero-config-login-host-alias` |
| **v1.8.2 Config v1 与默认分享** | `0.1.12` | 2026-12-03 | `~/.tokimeki/credentials`（tab 分隔、0600）+ `~/.tokimeki/relay.json`（可恢复非机密索引）、`TOKIMEKI_CREDENTIAL`、`tokimeki relay list\|current\|use\|refresh\|remove\|import\|purge`、移除 `--qr`/`--show-qr`/`TOKIMEKI_QR`、交互 TTY 启动前默认输出分享 URL + 终端 QR（TokiAPI `POST /api/tokimeki/host/invite` 或自建接入站 URL）、便携配置信封冻结为 `version: 1`、`doctor` 应用凭证层 | `.trellis/tasks/archive/2026-12/12-03-config-v1-relay-sharing` |
| **v1.8.3 ACP 扩展与 F12 分享页** | `0.1.13` | 2026-12-07/08 | ACP 目录扩至 **14 种应用 + 4 别名**（新增 `kimi`/`qoder`/`codebuddy`/`zcode`/`omp` 及 `cursor-agent`/`qodercn`/`qoderclicn`/`cbc`，同步 onboarding-site 与 TokiAPI 生产 `622f1838`）、F12 主菜单展示真实 share URL、`q` 打开 banner 内非折行 QR 分享页 | `.trellis/tasks/archive/2026-12/12-07-cli-expansion-share-banner` |
| **v1.8.4 远端 spawn-shell v1.2** | `0.1.14` | 2026-12-25 | 协议/Relay/CLI 增量 `spawn-shell`/`spawn-shell-result` 与 `capabilities.spawn`（`--allow-spawn` / `TOKIMEKI_ALLOW_SPAWN=1` / `TOKIMEKI_MAX_SPAWN_CHILDREN` 1..8，默认关闭，防伪造 `from`、2s 限频、仅单播给已验证 viewer）、`TOKIMEKI_TOKIAPI_ORIGIN` 与 `TOKIMEKI_CONFIG.tokiapiOrigin`、`https://stg.tokiapi.app` ↔ `wss://relay.tokiapi.app` 配对信任（PR #1 `48d08c3`；注：未修复 `peer-joined` P0 回归） | PR #1 (`9b85a5e` → `48d08c3`) |

### Relay 身份 / Namespace 架构基线
1. **静态 multi-namespace**（OSS 主方案）：`TOKIMEKI_NAMESPACE_TOKENS`，wire 统一 `<namespace>.<slug>`（点号）。
2. **Host / Session JWT**（Hosted / TokiAPI）：ES256 + JWKS 离线验签；CLI 仅发 `X-Tokimeki-Token`，`Authorization: Bearer` 仅限 web/代理；JWT `features`/`limits` claims 仍为未来项。
3. **master token 单人回退**：`TOKIMEKI_MASTER_TOKEN` 在有效 `TOKIMEKI_NAMESPACE_TOKENS` 启用后失效（生产 `tokimeki-relay` 残留的 `TOKIMEKI_MASTER_TOKEN` 已于 2026-12-26 移除）。

---

## 二、2026-12-22 深度代码审查发现的关键差距

对 `packages/{protocol,relay,cli,onboarding-site}`、`skills/tokimeki/`、`D:/Workspace/Tokimeki/tokimeki-dsh`、`D:/Workspace/cf-ai-gateway` 与 CI/文档全量比对后，确认以下高价值问题并纳入下方路线图：

1. **P0 静默回归（自 `0.1.7` 起，`0.1.14` 仍存在）**：`packages/relay/src/session-do.ts:307-311,1301`（`boundedCapabilities`）在 `0.1.14` 中新增保留了 `capabilities.spawn`，但仍仅保留 `display` + `spawn`，剥离了 `transports.fragmentation` 与 `tunnel`，导致 **v1.1 F0（`FRAGMENT` / P2P 直发快照）与 F1/F1.1（P2P TUN AEAD/ARQ/XOR FEC）在 `>= 0.1.7` relay 上完全无法协商**。
2. **P1 Config v1（`0.1.12`）契约偏差（5 处）**：
   - `config.json` 未拒绝 `version: 2` / `v`，`relay.json` 未拒绝 `v`；
   - `history.json` 实际读写顶层数组，与 `docs/config-v1.md` 及 fixture `history-v1-valid.json`（`{ version: 1, entries }`）矛盾；
   - `config-v1/fixtures.test.ts` 未真正调用解析器校验 `manifest.json` 预期；
   - `tokimeki config purge --yes` 遗留 `TOKIMEKI_SESSION` / `TOKIMEKI_NAMESPACE`；
   - `tokimeki relay use` 未更新 `lastUsedAt`，且跨文件锁生成 `~/.tokimeki/.lock.lock`。
3. **P1 遗留可靠性缺陷（原 `2026-11-24-focused-review.md` 未建任务）**：
   - Relay DO：`G-01` ACK ring 可超 2 KiB WS attachment 限制、`G-02` 同 token 并发首 host 竞态、`G-03` passcode 写入早于 ownership 落定、`G-04` `last_activity_at` 写放大、`TOKIMEKI_LOG_LEVEL=silent` 未静默错误、`alarm()` 1ms 空转风险；
   - CLI：`B1` host 重连未清理离线 viewer、`B2` host 重启 viewer 未重置 `seq-reducer`、`B3` `?2026h` 同步输出卡死阻塞快照、`B4` 重连未清 `relay:*` pause、`B6/B7` listener F12 吞键与菜单第 4 项空操作、`B11` Windows `.cmd` 转义与 `renameSync` 无重试。
4. **P1 生态与文档脱节**：
   - `D:/Workspace/Tokimeki/tokimeki-dsh` 停留在已发布 `0.1.1`（对齐 CLI 0.1.7），本地 8 个 0.1.12 修改未提交且缺整个 0.1.13（5 新 ACP + F12 `q` 分享页）；
   - `docs/deployment.md`、`docs/protocol.md`、`docs/cli.md`、`docs/config-v1.md`、`docs/web-viewer.md`、`docs/relay-exposure-policy.md`、`README*.md`、`CLAUDE.md`、`packages/cli/README.md` 与 `.trellis/spec/backend/*` 存在多处过期声明。
5. **P2 工程与测试基础设施债**：
   - `ci.yml` 未监听 `develop` push、无 Windows/macOS 矩阵、无 `npm audit --omit=dev` / skill 检查 / `e2e:v1.4`；
   - `@cloudflare/vitest-pool-workers@0.12.0` 已弃用并在 Windows 上触发 `.sqlite-journal` 隔离存储失败；
   - `session-do.ts`（2,942 行）、`storage.ts`（4 层级联回退）、`host-session.ts`（2,269 行、0 独立单测）、`p2p-peer.ts`（0 独立单测）与死代码（`invite.ts`、`"corner"` 布局）；
   - Protocol Goldens 缺 F1.1 XOR `fec` / `hello.passcode` / `display.resize` / 11 个常量与 2 个 TS 类型导出。

---

## 三、调整后的整体规划与实现路径

### Track 0：`v1.8` 稳定化与契约修复（npm `0.1.x` 交付，✅ 已在本地 `develop` 完成并归档）

0. **【P0 · 已完成】全仓深度代码审查、Bug 修复与功能设计对齐**（`bbca851`、`3ac2cf7`，已归档 `.trellis/tasks/archive/2026-12/12-26-pre-track0-code-review-bugfix-alignment`）
1. **【P0 · 已完成】Relay capability 回归修复与 DO 可靠性加固**（`bbca851`、`a48e19b`，已归档 `.trellis/tasks/archive/2026-12/12-22-relay-capability-regression-reliability`）
2. **【P1 · 已完成】CLI Config v1 契约一致性与 Host/Viewer 可靠性修复**（`de45add`、`ff75c5d`，已归档 `.trellis/tasks/archive/2026-12/12-22-cli-config-v1-conformance-reliability`）
3. **【P1 · 已完成】`tokimeki-dsh` 同步至 CLI `0.1.12`–`0.1.14`**（伴生仓 `51faf94`，14/14 单测通过，已归档 `.trellis/tasks/archive/2026-12/12-22-dsh-0-1-13-sync-release`；`0.1.2` 发布待维护者单独执行）
4. **【P1 · 已完成】全仓文档、Skill 细节与 Trellis Spec 对齐 `0.1.14`**（`d271641`，已归档 `.trellis/tasks/archive/2026-12/12-22-docs-skill-spec-sync-0-1-13`）

---

### Track 1：`v1.8` 工程加固与运维收口（npm `0.1.x` 交付，✅ 已全部完成并归档）

5. **【P2 · 已完成】CI 加固与跨平台测试矩阵**（`69b4309`，已归档 `.trellis/tasks/archive/2026-12/12-22-ci-vitest-plugin-cross-platform`：`develop` 触发、Win/macOS 矩阵、`check:skills`、`npm audit --omit=dev`、`e2e:v1.4`）
6. **【P2 · 已完成】v2 Protocol Goldens 补齐、TS 类型导出、死代码清理与单测**（`523ca15`，已归档 `.trellis/tasks/archive/2026-12/12-22-monolith-refactor-goldens-tests`：XOR `fec`/`ping`/`hello.passcode`/`display.resize` 向量、`PasscodeVerifier`/`SessionSecurityCapability` 类型导出、移除死代码 `invite.ts`/`buildInviteOverlayLines`、补 `credential-lifecycle.test.ts`）
7. **【P2 · 已完成】生产密钥、Cloudflare 边缘与仓库运维清理**（已归档 `.trellis/tasks/archive/2026-12/12-22-prod-ops-secret-edge-hygiene`：2026-12-26 已删除生产 `tokimeki-relay` 的 `TOKIMEKI_MASTER_TOKEN` 并通过 `/healthz` 200 与 `/auth/whoami` 401 探活；记录 `lmlh.net` 遗留 HSTS 与 `/ws/*` WAF 兜底为 owner 可选观察项；明确将 Exposure Policy 延后项划归未来 `v1.9`；清理 4 个过期本地分支）

---

### Track 2：`v1.8` 剩余安全深化与 `v1.9` 延后项（跨仓联合规划，受 TokiAPI 决策门禁控制）

8. **【P2 / 阻塞中】凭证与会话生命周期加固（R1–R3 + S-02）**
   - 任务：`.trellis/tasks/11-23-v1-8-credential-lifecycle-hardening`（R4 已于 `0.1.11` 落地并经 `0.1.12` Config v1 调整）
   - 阻塞状态：与 `D:/Workspace/cf-ai-gateway/.trellis/tasks/12-02-tokiapi-v1-8-credential-lifecycle` 强绑定；TokiAPI 侧已于 **2026-12-03** 由维护者决定**延后**（产品决策 D1：匿名 invite 撤销句柄 vs 仅 TTL 尚未冻结）。
   - 重启后范围：联合冻结 D1、Session JWT `epoch` + relay `session_meta.viewer_epoch` 驱逐、R3 opaque host/session token 显式轮换、S-02 静态 namespace 与 TokiAPI `namespaceShort` 跨 realm 隔离策略，以及 S-03 `ice-refresh` TURN 节流 / S-04 pending passcode 内存形态评估。
- **【延后至未来 `v1.9`】Relay Exposure Policy 高级配额与开关**：JWT `features`/`limits` payload 读取、per-session `turn_enabled` 显式开关、以及 per-namespace 日流量/TURN 签发次数聚合配额（见 `docs/relay-exposure-policy.md`），明确不纳入 `v1.8` 稳定化或 `v2.0` Go 基线门禁，待 TokiAPI 契约冻结后再建任务。

---

### Track 3：`v2.0` 与长期演进（均已押后，P3）

9. **【P3 / 押后】弱网注入可靠传输 A/B 验证（v2.0 传输选型前置）**
   - 任务：`.trellis/tasks/11-18-v2-0-weaknet-ab-validation`
   - 范围：Linux VM / network namespace + `tc netem` 对比 reliable/ordered SCTP、reliable/unordered SCTP、TUN SR-ARQ、TUN SR-ARQ + XOR FEC、Relay 回退。**新增前置**：必须先完成 Track 0 `12-22-relay-capability-regression-reliability`，确保 `peer-joined` 恢复 TUN/FRAGMENT 协商后数据才有效。结论出来前不把应用层 ARQ/FEC 当作 v2.0 既定方案。
10. **【P3 / 暂缓】P2 Relay 承载 E2E AEAD**
    - 任务：`.trellis/tasks/11-18-v1-1-censorship-resistance-p0-p2`（P0/P1 调研已交付 `docs/censorship-resistance.md`，仅余 P2 暂缓 + P0/P1 文档审阅）
    - 架构前提：见 `docs/multi-namespace-design.md`（已归档）。hosted relay-blind 需 TokiAPI 新增 `S_s` 分发契约；重启前先确认 §14 开放决策与 §15 门禁。
11. **【P3 / 延后】v2.0 Go/Rust 原生客户端基线与 P1 TCP/TLS 443 传输**
    - 任务：`.trellis/tasks/11-18-v2-0-p1-tcp-tls-443-transport`
    - 范围：复用 v1 wire protocol、补齐后的 golden vectors 与 Worker relay；Node ↔ Go/Rust 双向 attach 字节级一致；P1 TCP/TLS 443 在 Go/Rust 基线后实施。

### 生产/环境依赖待复测清单（持续跟踪，不阻塞代码开发）
- Cloudflare 边缘 hibernation / TTL alarm 长时间压测、跨公网 3-viewer、跨机器 host `1006` 复测、同 LAN host candidate、稳定链路生产流控、跨公网 TUN 强制丢包/XOR FEC 恢复/secret 不匹配回退、真机移动浏览器（Android Chrome / iOS Safari）终端手势验收、新 5 种 ACP 真机 TUI 与真实 TTY F12 QR 扫码验收（详见 `docs/deployment.md` §7.5）。

---

## 四、明确不实现（边界不变）

- 独立内置 Web 浏览器终端 UI（由 companion 仓库 TokiAPI 承载，本仓仅保留 no-JWT 静态接入站）、文件传输、端口转发、完整 VPN。
- 内建 daemon / 服务托管（由 pm2 / systemd / 任务计划托管）。
- OS 级 TUN 网卡、任意 IP 流量转发、DNS/路由接管。
- 完整云端 Agent runtime、R2 大结果存储、容器/沙箱 runner；v1.4-F 进程接管仅保留规划（禁止 ptrace / 跨用户 / 提权）。
